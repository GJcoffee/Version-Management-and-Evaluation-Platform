"""Skill 正负面案例收集与验证闭环服务。

核心版本可见性规则（已定稿）：
- 每个案例记录收集时的 Skill 修订号 ``created_at_rev`` 和测试通过时的修订号 ``resolved_at_rev``。
- 查看修订 ``rev``（默认 ``latest_rev``）时，默认可见条件为：
  ``archived == 0 AND created_at_rev <= rev AND
  (pinned == 1 OR resolved_at_rev IS NULL OR rev <= resolved_at_rev)``
  - 在通过当版 ``r4`` 可见并标注 ``passed_in_rev``（方便团队验收本次修复成果）；
  - 从后续版本 ``r5+`` 起（``rev > resolved_at_rev`` 且非 ``pinned``），默认不可见；
  - 勾选了 ``pinned=True`` 的常驻回归案例在后续版本仍持续可见。
- 评测验证（``mode='eval'``）复用现有 ``DatasetService`` + ``EvalService``：
  用例 ``metadata`` 写入 ``skill_case_id`` / ``skill_rev_id`` / ``skill_rev``，
  评测终态自动回写验证流水与 ``resolved_at_rev``。
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from evalp.context import AppContext
from evalp.errors import NotFound, ValidationFailed
from evalp.ids import new_id
from evalp.logging import get_logger
from evalp.schemas.asset import DatasetImport
from evalp.schemas.eval import EvalCreate
from evalp.schemas.skill_case import (
    CasePolarity,
    CaseVisibility,
    SkillCaseCreate,
    SkillCaseListOut,
    SkillCaseOut,
    SkillCaseReopenIn,
    SkillCaseUpdate,
    SkillCaseVerificationOut,
    SkillCaseVerifyIn,
    SkillCaseVerifyOut,
)
from evalp.services.dataset import DatasetService
from evalp.services.dataset_parse import _parse_turns
from evalp.store.models import (
    Asset,
    AssetRevision,
    EvalCase,
    EvalItem,
    EvalRun,
    EvalScore,
    SkillCase,
    SkillCaseVerification,
)
from evalp.utils.time import now_iso

log = get_logger(__name__)


def normalize_case_input(value: Any) -> dict[str, Any]:
    """把多种输入格式规范化为 ``{'turns': [str, ...]}``（与 EvalCase.input 同口径）。"""
    try:
        turns = _parse_turns(value)
    except ValueError as exc:
        raise ValidationFailed(str(exc), {"errors": [{"path": "input", "message": str(exc)}]}) from None
    return {"turns": turns}


def _verification_out(v: SkillCaseVerification) -> SkillCaseVerificationOut:
    return SkillCaseVerificationOut(
        id=v.id,
        case_id=v.case_id,
        asset_rev_id=v.asset_rev_id,
        asset_rev=v.asset_rev,
        status=v.status,  # type: ignore[arg-type]
        mode=v.mode,  # type: ignore[arg-type]
        eval_run_id=v.eval_run_id,
        eval_item_id=v.eval_item_id,
        session_id=v.session_id,
        score=v.score,
        summary=v.summary,
        created_at=v.created_at,
    )


def compute_view_status(
    case: SkillCase, rev: int
) -> tuple[str, bool, bool]:
    """计算案例在指定修订 ``rev`` 下的状态。

    返回 ``(view_status, is_active_visible, is_unresolved_for_rev)``：
    - ``open``：在 ``rev`` 尚未解决（待处理 / 待验证）
    - ``passed_in_rev``：恰在 ``rev`` 上测试通过（当版验收可见，后续版本默认隐藏）
    - ``hidden_resolved``：已在更早版本（``resolved_at_rev < rev``）测试通过且未常驻（默认隐藏）
    - ``pinned_passed``：已通过但标记为常驻回归（``pinned == 1``，后续版本持续可见）
    """
    r = case.resolved_at_rev
    if r is None or r > rev:
        return "open", True, True
    if r == rev:
        return ("pinned_passed" if case.pinned else "passed_in_rev"), True, False
    # r < rev
    if case.pinned:
        return "pinned_passed", True, True
    return "hidden_resolved", False, False


def _case_out(
    c: SkillCase,
    rev: int,
    latest_v: SkillCaseVerification | None = None,
) -> SkillCaseOut:
    view_status, _, _ = compute_view_status(c, rev)
    return SkillCaseOut(
        id=c.id,
        asset_id=c.asset_id,
        polarity=c.polarity,  # type: ignore[arg-type]
        title=c.title,
        input=c.input or {"turns": []},
        actual_output=c.actual_output,
        expected=c.expected,
        feedback=c.feedback,
        rubric=c.rubric,
        tags=list(c.tags or []),
        pinned=bool(c.pinned),
        source=dict(c.source or {}),
        created_at_rev=c.created_at_rev,
        resolved_at_rev=c.resolved_at_rev,
        resolved_verification_id=c.resolved_verification_id,
        resolved_at=c.resolved_at,
        archived=bool(c.archived),
        created_at=c.created_at,
        updated_at=c.updated_at,
        view_status=view_status,  # type: ignore[arg-type]
        latest_verification=_verification_out(latest_v) if latest_v is not None else None,
    )


def _clean_tags(tags: list[str] | None) -> list[str]:
    if not tags:
        return []
    seen: list[str] = []
    for t in tags:
        s = t.strip()
        if s and s not in seen:
            seen.append(s)
    return seen


class SkillCaseService:
    def __init__(self, ctx: AppContext) -> None:
        self.ctx = ctx

    async def _require_skill(self, s: AsyncSession, asset_ref: str) -> Asset:
        """支持按 asset_id 或 skill 名称查找 Skill 资产。"""
        a = await s.get(Asset, asset_ref)
        if a is None:
            a = (
                await s.execute(select(Asset).where(Asset.kind == "skill", Asset.name == asset_ref))
            ).scalar_one_or_none()
        if a is None:
            raise NotFound(f"Skill 不存在: {asset_ref}", {"skill": asset_ref})
        if a.kind != "skill":
            raise ValidationFailed(f"只有 skill 类型资产支持案例管理，当前类型: {a.kind}")
        return a

    async def _require_rev(self, s: AsyncSession, asset: Asset, rev: int | None) -> AssetRevision:
        target = asset.latest_rev if rev is None else rev
        row = (
            await s.execute(
                select(AssetRevision).where(AssetRevision.asset_id == asset.id, AssetRevision.rev == target)
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFound(f"Skill 修订不存在: {asset.name}@r{target}", {"asset_id": asset.id, "rev": target})
        return row

    async def _latest_verifications(
        self, s: AsyncSession, case_ids: list[str]
    ) -> dict[str, SkillCaseVerification]:
        if not case_ids:
            return {}
        rows = (
            await s.execute(
                select(SkillCaseVerification)
                .where(SkillCaseVerification.case_id.in_(case_ids))
                .order_by(SkillCaseVerification.created_at.desc(), SkillCaseVerification.id.desc())
            )
        ).scalars().all()
        out: dict[str, SkillCaseVerification] = {}
        for v in rows:
            if v.case_id not in out:
                out[v.case_id] = v
        return out

    # ------------------------------------------------------------ 查询

    async def list_cases(
        self,
        asset_ref: str,
        *,
        rev: int | None = None,
        polarity: CasePolarity | None = None,
        visibility: CaseVisibility = "active",
        q: str | None = None,
        tag: str | None = None,
        include_archived: bool = False,
    ) -> SkillCaseListOut:
        """列出 Skill 在指定修订视角下的案例与统计。"""
        async with self.ctx.db.read() as s:
            asset = await self._require_skill(s, asset_ref)
            view_rev = asset.latest_rev if rev is None else rev
            if view_rev < 1:
                view_rev = max(asset.latest_rev, 1)
            stmt = select(SkillCase).where(SkillCase.asset_id == asset.id).order_by(SkillCase.id.desc())
            if not include_archived:
                stmt = stmt.where(SkillCase.archived == 0)
            all_rows = list((await s.execute(stmt)).scalars().all())
            latest_map = await self._latest_verifications(s, [c.id for c in all_rows])

        counts = {
            "active": 0,
            "open": 0,
            "positive": 0,
            "negative": 0,
            "passed_in_rev": 0,
            "hidden_resolved": 0,
            "pinned": 0,
            "total": 0,
        }
        filtered: list[SkillCaseOut] = []
        kw = (q or "").strip().lower()

        for c in all_rows:
            # 未在查看修订时创建的案例：在 active/unresolved 视图下不出现（all 视图可看全部）
            if visibility != "all" and c.created_at_rev > view_rev:
                continue
            counts["total"] += 1
            view_status, is_active, is_unresolved = compute_view_status(c, view_rev)
            if is_active:
                counts["active"] += 1
                if c.polarity == "positive":
                    counts["positive"] += 1
                else:
                    counts["negative"] += 1
            if view_status == "open":
                counts["open"] += 1
            elif view_status == "passed_in_rev":
                counts["passed_in_rev"] += 1
            elif view_status == "hidden_resolved":
                counts["hidden_resolved"] += 1
            if c.pinned:
                counts["pinned"] += 1

            # 按 visibility 过滤
            if visibility == "active" and not is_active:
                continue
            if visibility == "unresolved" and not is_unresolved:
                continue
            if visibility == "resolved" and view_status not in (
                "passed_in_rev",
                "hidden_resolved",
                "pinned_passed",
            ):
                continue

            if polarity and c.polarity != polarity:
                continue
            if tag and tag not in (c.tags or []):
                continue
            if kw:
                hay = " ".join(
                    [
                        c.title,
                        c.feedback or "",
                        c.actual_output or "",
                        json.dumps(c.input or {}, ensure_ascii=False),
                        json.dumps(c.expected, ensure_ascii=False) if c.expected is not None else "",
                        " ".join(c.tags or []),
                    ]
                ).lower()
                if kw not in hay:
                    continue

            filtered.append(_case_out(c, view_rev, latest_map.get(c.id)))

        return SkillCaseListOut(
            asset_id=asset.id,
            asset_name=asset.name,
            rev=view_rev,
            latest_rev=asset.latest_rev,
            counts=counts,
            items=filtered,
        )

    async def get_case(self, case_id: str, *, rev: int | None = None) -> SkillCaseOut:
        async with self.ctx.db.read() as s:
            c = await s.get(SkillCase, case_id)
            if c is None:
                raise NotFound(f"Skill 案例不存在: {case_id}", {"id": case_id})
            asset = await s.get(Asset, c.asset_id)
            view_rev = rev if rev is not None else (asset.latest_rev if asset else c.created_at_rev)
            latest_map = await self._latest_verifications(s, [c.id])
            return _case_out(c, view_rev, latest_map.get(c.id))

    async def list_verifications(self, case_id: str) -> list[SkillCaseVerificationOut]:
        async with self.ctx.db.read() as s:
            if await s.get(SkillCase, case_id) is None:
                raise NotFound(f"Skill 案例不存在: {case_id}", {"id": case_id})
            rows = (
                await s.execute(
                    select(SkillCaseVerification)
                    .where(SkillCaseVerification.case_id == case_id)
                    .order_by(SkillCaseVerification.created_at.desc(), SkillCaseVerification.id.desc())
                )
            ).scalars().all()
            return [_verification_out(v) for v in rows]

    # ------------------------------------------------------------ 增删改

    async def create_case(self, asset_ref: str, body: SkillCaseCreate) -> SkillCaseOut:
        """收集正/负面案例（不改写 Skill 内容，因此只读快照 Skill 也可收集）。"""
        norm_input = normalize_case_input(body.input)
        source_dict = (
            body.source.model_dump(exclude_none=True)
            if hasattr(body.source, "model_dump")
            else dict(body.source or {})
        )
        now = now_iso()
        async with self.ctx.db.write() as s:
            asset = await self._require_skill(s, asset_ref)
            rev_row = await self._require_rev(s, asset, body.rev)
            case = SkillCase(
                id=new_id("skc"),
                asset_id=asset.id,
                polarity=body.polarity,
                title=body.title.strip(),
                input=norm_input,
                actual_output=body.actual_output,
                expected=body.expected,
                feedback=body.feedback,
                rubric=body.rubric,
                tags=_clean_tags(body.tags),
                pinned=1 if body.pinned else 0,
                source=source_dict,
                created_at_rev=rev_row.rev,
                resolved_at_rev=None,
                resolved_verification_id=None,
                resolved_at=None,
                archived=0,
                created_at=now,
                updated_at=now,
            )
            s.add(case)
            await s.flush()
            return _case_out(case, asset.latest_rev)

    async def update_case(self, case_id: str, body: SkillCaseUpdate) -> SkillCaseOut:
        fields = body.model_fields_set
        async with self.ctx.db.write() as s:
            c = await s.get(SkillCase, case_id)
            if c is None:
                raise NotFound(f"Skill 案例不存在: {case_id}", {"id": case_id})
            if "polarity" in fields and body.polarity is not None:
                c.polarity = body.polarity
            if "title" in fields and body.title is not None:
                c.title = body.title.strip()
            if "input" in fields and body.input is not None:
                c.input = normalize_case_input(body.input)
            if "actual_output" in fields:
                c.actual_output = body.actual_output
            if "expected" in fields:
                c.expected = body.expected
            if "feedback" in fields:
                c.feedback = body.feedback
            if "rubric" in fields:
                c.rubric = body.rubric
            if "tags" in fields and body.tags is not None:
                c.tags = _clean_tags(body.tags)
            if "pinned" in fields and body.pinned is not None:
                c.pinned = 1 if body.pinned else 0
            if "archived" in fields and body.archived is not None:
                c.archived = 1 if body.archived else 0
            c.updated_at = now_iso()
            asset = await s.get(Asset, c.asset_id)
            latest_map = await self._latest_verifications(s, [c.id])
            return _case_out(c, asset.latest_rev if asset else c.created_at_rev, latest_map.get(c.id))

    async def delete_case(self, case_id: str) -> dict[str, str]:
        async with self.ctx.db.write() as s:
            c = await s.get(SkillCase, case_id)
            if c is None:
                raise NotFound(f"Skill 案例不存在: {case_id}", {"id": case_id})
            await s.execute(delete(SkillCaseVerification).where(SkillCaseVerification.case_id == case_id))
            await s.delete(c)
            return {"id": case_id, "deleted": "hard"}

    async def reopen_case(self, case_id: str, body: SkillCaseReopenIn | None = None) -> SkillCaseOut:
        """重新打开已通过的案例，使其在当前及后续版本重新可见。"""
        body = body or SkillCaseReopenIn()
        now = now_iso()
        async with self.ctx.db.write() as s:
            c = await s.get(SkillCase, case_id)
            if c is None:
                raise NotFound(f"Skill 案例不存在: {case_id}", {"id": case_id})
            asset = await self._require_skill(s, c.asset_id)
            rev_row = await self._require_rev(s, asset, body.rev)
            c.resolved_at_rev = None
            c.resolved_verification_id = None
            c.resolved_at = None
            c.updated_at = now
            v = SkillCaseVerification(
                id=new_id("skv"),
                case_id=c.id,
                asset_rev_id=rev_row.id,
                asset_rev=rev_row.rev,
                status="reopened",
                mode=body.mode,
                summary=body.reason or "案例重新打开",
                created_at=now,
            )
            s.add(v)
            await s.flush()
            return _case_out(c, asset.latest_rev, v)

    # ------------------------------------------------------------ 测试验证（双模式）

    async def verify_cases(self, asset_ref: str, body: SkillCaseVerifyIn) -> SkillCaseVerifyOut:
        """验证 Skill 案例：支持 report 直接上报与 eval 发起平台评测自动回写。"""
        if body.mode == "eval":
            return await self._verify_via_eval(asset_ref, body)
        return await self._verify_via_report(asset_ref, body)

    async def _verify_via_report(self, asset_ref: str, body: SkillCaseVerifyIn) -> SkillCaseVerifyOut:
        if not body.results:
            raise ValidationFailed("report 模式必须提供至少一条验证结果（results）")
        now = now_iso()
        verifications: list[SkillCaseVerificationOut] = []
        passed = failed = errors = 0

        async with self.ctx.db.write() as s:
            asset = await self._require_skill(s, asset_ref)
            rev_row = await self._require_rev(s, asset, body.target_rev)
            case_ids = [r.case_id for r in body.results]
            rows = (
                await s.execute(
                    select(SkillCase).where(SkillCase.asset_id == asset.id, SkillCase.id.in_(case_ids))
                )
            ).scalars().all()
            by_id = {c.id: c for c in rows}
            missing = [cid for cid in case_ids if cid not in by_id]
            if missing:
                raise NotFound(f"案例不存在或不属于该 Skill: {', '.join(missing[:5])}", {"missing": missing})

            for entry in body.results:
                c = by_id[entry.case_id]
                v = SkillCaseVerification(
                    id=new_id("skv"),
                    case_id=c.id,
                    asset_rev_id=rev_row.id,
                    asset_rev=rev_row.rev,
                    status=entry.status,
                    mode=body.source,
                    eval_run_id=entry.eval_run_id,
                    eval_item_id=entry.eval_item_id,
                    session_id=entry.session_id,
                    score=entry.score,
                    summary=entry.summary,
                    created_at=now,
                )
                s.add(v)
                await s.flush()
                if entry.status == "passed":
                    passed += 1
                    c.resolved_at_rev = rev_row.rev
                    c.resolved_verification_id = v.id
                    c.resolved_at = now
                    c.updated_at = now
                elif entry.status == "failed":
                    failed += 1
                    # 若当前修订测挂且先前是在 >= 当前修订标记解决的，则撤回解决状态
                    if c.resolved_at_rev is not None and c.resolved_at_rev >= rev_row.rev:
                        c.resolved_at_rev = None
                        c.resolved_verification_id = None
                        c.resolved_at = None
                        c.updated_at = now
                else:
                    errors += 1
                verifications.append(_verification_out(v))

        return SkillCaseVerifyOut(
            mode="report",
            target_rev=rev_row.rev,
            asset_rev_id=rev_row.id,
            passed=passed,
            failed=failed,
            errors=errors,
            verifications=verifications,
            case_count=len(verifications),
        )

    async def _verify_via_eval(self, asset_ref: str, body: SkillCaseVerifyIn) -> SkillCaseVerifyOut:
        """将 Skill 案例转换为评测数据集并发起 EvalRun；评测结束后自动回写验证结果。"""
        if not body.version:
            raise ValidationFailed("eval 模式必须指定待评测的 Agent 版本（version）")

        async with self.ctx.db.read() as s:
            asset = await self._require_skill(s, asset_ref)
            rev_row = await self._require_rev(s, asset, body.target_rev)
            stmt = select(SkillCase).where(
                SkillCase.asset_id == asset.id,
                SkillCase.archived == 0,
            ).order_by(SkillCase.id.asc())
            if body.case_ids:
                stmt = stmt.where(SkillCase.id.in_(body.case_ids))
            candidates = list((await s.execute(stmt)).scalars().all())

        if body.case_ids:
            selected = candidates
        else:
            # 默认只测试当前修订下仍待处理（或常驻回归）的案例
            selected = [
                c for c in candidates
                if c.created_at_rev <= rev_row.rev and compute_view_status(c, rev_row.rev)[2]
            ]

        if not selected:
            raise ValidationFailed(f"{asset.name}@r{rev_row.rev} 没有可验证的待处理案例")

        # 构造 JSONL 数据集：在 metadata 里写入 skill_case_id / skill_rev_id / skill_rev 供终态自动回写
        lines: list[str] = []
        for c in selected:
            meta: dict[str, Any] = {
                "skill_case_id": c.id,
                "skill_asset_id": asset.id,
                "skill_rev_id": rev_row.id,
                "skill_rev": rev_row.rev,
                "polarity": c.polarity,
            }
            if c.feedback:
                meta["feedback"] = c.feedback
            record: dict[str, Any] = {
                "case_key": c.id,
                "input": c.input,
                "tags": list(dict.fromkeys([*(c.tags or []), c.polarity])),
                "metadata": meta,
            }
            if c.expected is not None:
                record["expected"] = c.expected
            if c.rubric is not None:
                record["rubric"] = c.rubric
            elif c.feedback:
                record["rubric"] = c.feedback
            lines.append(json.dumps(record, ensure_ascii=False))

        slug = re.sub(r"[^a-z0-9-]+", "-", asset.name.lower()).strip("-")[:40] or "skill"
        ds_name = f"skill-cases-{slug}"
        ds_out = await self.ctx.svc(DatasetService).import_dataset(
            DatasetImport(
                name=ds_name,
                format="jsonl",
                content="\n".join(lines),
                description=f"由 Skill {asset.name}@r{rev_row.rev} 案例自动生成的验证数据集",
                message=f"验证 {asset.name}@r{rev_row.rev}（{len(selected)} 条案例）",
            )
        )
        dataset_ref = f"asset://dataset/{ds_out.asset.name}@{ds_out.revision.rev}"

        evaluators = body.evaluators
        if not evaluators:
            if all(c.expected is not None for c in selected):
                evaluators = [{"type": "contains", "key": "contains", "gate": True}]
            else:
                evaluators = [
                    {
                        "type": "human",
                        "key": "skill_review",
                        "gate": True,
                        "guideline": "对照案例反馈与期望行为，判定优化后的 Skill 是否已解决该问题且未退化",
                    }
                ]

        from evalp.services.eval import EvalService

        created = await self.ctx.svc(EvalService).create(
            EvalCreate(
                name=body.name or f"Skill 验证 · {asset.name} r{rev_row.rev}",
                version_ids=[body.version],
                dataset=dataset_ref,
                evaluators=evaluators,
                repeats=body.repeats,
                concurrency=body.concurrency,
                environment=body.environment or "production",
                via="mcp" if body.source == "mcp" else "api",
            )
        )
        run_id = created.runs[0].id
        return SkillCaseVerifyOut(
            mode="eval",
            target_rev=rev_row.rev,
            asset_rev_id=rev_row.id,
            eval_run_id=run_id,
            dataset_ref=dataset_ref,
            case_count=len(selected),
        )

    # ------------------------------------------------------------ 评测终态自动回写钩子

    async def sync_eval_run_verifications(self, run_id: str) -> int:
        """从已完成或刚更新人工评分的 EvalRun 自动回写 Skill 案例验证结果（幂等）。"""
        now = now_iso()
        written = 0
        async with self.ctx.db.write() as s:
            run = await s.get(EvalRun, run_id)
            if run is None:
                return 0
            rows = (
                await s.execute(
                    select(EvalItem, EvalCase)
                    .join(EvalCase, EvalCase.id == EvalItem.case_id)
                    .where(EvalItem.run_id == run_id)
                )
            ).all()

            grouped: dict[str, list[tuple[EvalItem, EvalCase]]] = defaultdict(list)
            for item, case_row in rows:
                meta = case_row.metadata_ or {}
                skc_id = meta.get("skill_case_id")
                if isinstance(skc_id, str) and skc_id:
                    grouped[skc_id].append((item, case_row))

            if not grouped:
                return 0

            # 拉取全部关联 item 的评分，组装可读摘要与均值分数
            all_item_ids = [it.id for pairs in grouped.values() for it, _ in pairs]
            scores_by_item: dict[str, list[EvalScore]] = defaultdict(list)
            if all_item_ids:
                for sc in (
                    await s.execute(select(EvalScore).where(EvalScore.item_id.in_(all_item_ids)))
                ).scalars().all():
                    scores_by_item[sc.item_id].append(sc)

            for case_id, pairs in grouped.items():
                sk_case = await s.get(SkillCase, case_id)
                if sk_case is None:
                    continue
                meta = pairs[0][1].metadata_ or {}
                rev_id = meta.get("skill_rev_id")
                rev_num = meta.get("skill_rev")
                if not isinstance(rev_id, str) or not isinstance(rev_num, int):
                    # 兜底取当前最新修订
                    rev_row = await self._require_rev(s, await self._require_skill(s, sk_case.asset_id), None)
                    rev_id, rev_num = rev_row.id, rev_row.rev

                # 如果仍有等待人工评分的项，暂不判定最终结果
                item_scores = [sc for it, _ in pairs for sc in scores_by_item.get(it.id, [])]
                if any(sc.status == "pending_human" for sc in item_scores):
                    continue

                statuses = [it.status for it, _ in pairs]
                if any(st in ("failed", "timeout") for st in statuses):
                    verdict = "error"
                elif all(it.status == "done" and it.passed == 1 for it, _ in pairs):
                    verdict = "passed"
                elif any(it.status == "done" and it.passed is not None for it, _ in pairs):
                    verdict = "failed"
                else:
                    continue

                numeric_scores = [sc.score for sc in item_scores if sc.score is not None]
                avg_score = (sum(numeric_scores) / len(numeric_scores)) if numeric_scores else None
                reasons = [sc.reason for sc in item_scores if sc.reason]
                summary = "；".join(reasons[:3]) if reasons else f"评测 {run_id} 自动判定：{verdict}"
                first_item = pairs[0][0]

                existing = (
                    await s.execute(
                        select(SkillCaseVerification).where(
                            SkillCaseVerification.case_id == case_id,
                            SkillCaseVerification.eval_run_id == run_id,
                        )
                    )
                ).scalar_one_or_none()
                if existing is not None:
                    existing.status = verdict
                    existing.score = avg_score
                    existing.summary = summary
                    v = existing
                else:
                    v = SkillCaseVerification(
                        id=new_id("skv"),
                        case_id=case_id,
                        asset_rev_id=rev_id,
                        asset_rev=rev_num,
                        status=verdict,
                        mode="eval_run",
                        eval_run_id=run_id,
                        eval_item_id=first_item.id,
                        session_id=first_item.session_id,
                        score=avg_score,
                        summary=summary,
                        created_at=now,
                    )
                    s.add(v)
                    await s.flush()

                if verdict == "passed":
                    if sk_case.resolved_at_rev is None or rev_num < sk_case.resolved_at_rev:
                        sk_case.resolved_at_rev = rev_num
                    sk_case.resolved_verification_id = v.id
                    sk_case.resolved_at = now
                    sk_case.updated_at = now
                written += 1

        if written:
            log.info("skill_case.eval_synced", run_id=run_id, cases=written)
        return written


__all__ = ["SkillCaseService", "compute_view_status", "normalize_case_input"]
