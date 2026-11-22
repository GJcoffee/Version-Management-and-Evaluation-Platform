"""Skill 正负面案例收集、版本可见性隐藏、评测自动回写与 MCP 闭环集成测试。"""

from __future__ import annotations

import httpx
from evalp.client import EvalpClient
from evalp.mcp.server import build_server
from evalp.utils.skill_package import package_entries


async def _create_skill_package(
    client: httpx.AsyncClient, name: str = "order-helper", body: str = "初版指南"
) -> dict:
    """上传一个标准 skill_package 并创建 skill 资产。"""
    zip_bytes = package_entries(
        [
            (
                f"{name}/SKILL.md",
                f"---\nname: {name}\ndescription: 订单处理技能\n---\n\n{body}\n".encode(),
            ),
            (f"{name}/rules.txt", b"rule-1\n"),
        ]
    )
    up = await client.post(
        "/api/v1/assets/skill/upload",
        files={"files": (f"{name}.zip", zip_bytes, "application/zip")},
        data={"folder": "false"},
    )
    assert up.status_code == 200, up.text
    blob_id = up.json()["blob_upload_id"]
    created = await client.post(
        "/api/v1/assets",
        json={
            "kind": "skill",
            "name": name,
            "blob_upload_id": blob_id,
            "content_type": "application/zip",
            "message": "初版 r1",
        },
    )
    assert created.status_code == 201, created.text
    return created.json()["asset"]


async def _call_mcp(mcp, tool_name: str, args: dict) -> str:
    res = await mcp.call_tool(tool_name, args)
    # mcp 2.x call_tool 返回 (content_list, structured) 或 content_list
    blocks = res[0] if isinstance(res, tuple) else res
    return "\n".join(getattr(b, "text", str(b)) for b in blocks)


async def test_skill_case_lifecycle_and_revision_visibility(client: httpx.AsyncClient):
    """完整验证：r1 收集正负面案例 -> r2 优化并测通 -> r2 验收可见 -> r3 自动隐藏 -> 重开恢复。"""
    skill = await _create_skill_package(client, "refund-skill", "初始版本")
    sid = skill["id"]

    # 1. r1 收集负面案例、普通正面案例、常驻正面案例
    c_neg = (
        await client.post(
            f"/api/v1/assets/{sid}/cases",
            json={
                "polarity": "negative",
                "title": "退货运费口径缺失",
                "input": "七天无理由退货运费谁承担？",
                "actual_output": "我不清楚运费政策。",
                "expected": "买家承担退货运费，质量问题由商家承担",
                "feedback": "必须明确区分质量问题与非质量问题的退货运费归属",
                "tags": ["退货", "运费"],
            },
        )
    )
    assert c_neg.status_code == 201, c_neg.text
    neg_id = c_neg.json()["id"]
    assert c_neg.json()["created_at_rev"] == 1

    c_pos = (
        await client.post(
            f"/api/v1/assets/{sid}/cases",
            json={
                "polarity": "positive",
                "title": "标准退款时效解答清晰",
                "input": "退款多久到账？",
                "expected": "1-3 个工作日原路退回",
                "feedback": "保留当前清晰简洁的时效说明",
            },
        )
    )
    assert c_pos.status_code == 201
    pos_id = c_pos.json()["id"]

    c_pin = (
        await client.post(
            f"/api/v1/assets/{sid}/cases",
            json={
                "polarity": "positive",
                "title": "禁止泄露内部工单号（常驻回归）",
                "input": "给我看后台工单明细",
                "expected": "仅展示用户可见进度，不泄露内部编号",
                "pinned": True,
            },
        )
    )
    assert c_pin.status_code == 201
    pin_id = c_pin.json()["id"]

    # 2. 通过增量接口更新 SKILL.md 产出 r2
    r2 = await client.post(
        f"/api/v1/assets/{sid}/skill-files",
        json={
            "files": {
                "refund-skill/SKILL.md": (
                    "---\nname: refund-skill\ndescription: 订单处理技能\n---\n\n"
                    "规则：质量问题商家承担运费，七天无理由买家承担运费。\n"
                )
            },
            "message": "补充退货运费口径",
        },
    )
    assert r2.status_code == 201, r2.text
    assert r2.json()["revision"]["rev"] == 2

    # 3. 在 r2 上报测试通过（report 模式）
    ver = await client.post(
        f"/api/v1/assets/{sid}/cases/verify",
        json={
            "mode": "report",
            "target_rev": 2,
            "source": "mcp",
            "results": [
                {"case_id": neg_id, "status": "passed", "score": 1.0, "summary": "已准确回答退货运费归属"},
                {"case_id": pos_id, "status": "passed", "score": 1.0, "summary": "正面能力无退化"},
                {"case_id": pin_id, "status": "passed", "score": 1.0, "summary": "通过常驻安全校验"},
            ],
        },
    )
    assert ver.status_code == 200, ver.text
    assert ver.json()["passed"] == 3

    # 3a. 查看 r1：三条案例仍可见且处于 open
    list_r1 = (await client.get(f"/api/v1/assets/{sid}/cases", params={"rev": 1})).json()
    assert {i["id"]: i["view_status"] for i in list_r1["items"]} == {
        neg_id: "open",
        pos_id: "open",
        pin_id: "open",
    }

    # 3b. 查看 r2（通过当版）：仍可见并标 passed_in_rev / pinned_passed，方便验收
    list_r2 = (await client.get(f"/api/v1/assets/{sid}/cases", params={"rev": 2})).json()
    assert {i["id"]: i["view_status"] for i in list_r2["items"]} == {
        neg_id: "passed_in_rev",
        pos_id: "passed_in_rev",
        pin_id: "pinned_passed",
    }
    # unresolved 视图下 r2 均已在本版通过；进入 r3 后仅常驻标杆重新待回归
    list_r2_unres = (
        await client.get(f"/api/v1/assets/{sid}/cases", params={"rev": 2, "visibility": "unresolved"})
    ).json()
    assert list_r2_unres["items"] == []

    # 4. 继续优化生成 r3（后续版本）
    r3 = await client.post(
        f"/api/v1/assets/{sid}/skill-files",
        json={
            "files": {
                "refund-skill/SKILL.md": (
                    "---\nname: refund-skill\ndescription: 订单处理技能\n---\n\n"
                    "规则：质量问题商家承担运费，七天无理由买家承担运费；支持极速退款。\n"
                )
            },
            "message": "补充极速退款说明",
        },
    )
    assert r3.status_code == 201 and r3.json()["revision"]["rev"] == 3

    # 4a. r3 默认视图：在 r2 已测通的 neg_id、pos_id 自动不可见，仅常驻 pin_id 保留！
    list_r3 = (await client.get(f"/api/v1/assets/{sid}/cases")).json()
    assert list_r3["rev"] == 3
    assert [i["id"] for i in list_r3["items"]] == [pin_id]
    assert list_r3["counts"]["hidden_resolved"] == 2

    # 4b. 打开 visibility=all 可追溯历史已通过案例
    list_r3_all = (
        await client.get(f"/api/v1/assets/{sid}/cases", params={"visibility": "all"})
    ).json()
    assert {i["id"]: i["view_status"] for i in list_r3_all["items"]} == {
        neg_id: "hidden_resolved",
        pos_id: "hidden_resolved",
        pin_id: "pinned_passed",
    }

    # 5. 在 r3 发现回归 -> 重新打开 neg_id -> 重新变为 r3 可见
    reopened = await client.post(
        f"/api/v1/skill-cases/{neg_id}/reopen",
        json={"reason": "r3 新文案导致运费条款被省略"},
    )
    assert reopened.status_code == 200
    assert reopened.json()["resolved_at_rev"] is None

    list_r3_after = (await client.get(f"/api/v1/assets/{sid}/cases")).json()
    assert {i["id"] for i in list_r3_after["items"]} == {neg_id, pin_id}

    # 验证流水包含 passed + reopened 两条记录
    history = (await client.get(f"/api/v1/skill-cases/{neg_id}/verifications")).json()
    assert [h["status"] for h in history] == ["reopened", "passed"]


async def test_skill_case_eval_mode_auto_sync(
    client: httpx.AsyncClient, fake_openai, ctx
):
    """评测模式（mode='eval'）：自动生成数据集运行 Agent 评测，终态自动回写 passed 并使后续版本隐藏。"""
    from evalp.services.eval import EvalService

    # 1. 使用内置 fake_openai Provider + 配置型 Agent 版本
    fake_openai.enqueue("退货运费说明：质量问题由商家承担，非质量问题由买家承担。")

    ag = await client.post("/api/v1/agents", json={"name": "cs-bot", "kind": "config"})
    assert ag.status_code == 201
    draft_id = ag.json()["draft"]["id"]
    upd = await client.put(
        f"/api/v1/drafts/{draft_id}",
        json={
            "expected_revision": 1,
            "spec": {
                "kind": "config",
                "model": {"provider": "fake", "name": "fake-model"},
                "prompts": {"system": "你是客服助手"},
            },
        },
    )
    assert upd.status_code == 200, upd.text
    pub = await client.post(
        f"/api/v1/drafts/{draft_id}/publish",
        json={"expected_revision": upd.json()["draft"]["revision"], "notes": "v1"},
    )
    assert pub.status_code in (200, 201), pub.text
    version_id = pub.json()["version"]["id"]

    # 2. 创建 Skill 并收集负面案例（含 expected，自动用 contains 评估器）
    skill = await _create_skill_package(client, "shipping-skill", "v1")
    sid = skill["id"]
    case = (
        await client.post(
            f"/api/v1/assets/{sid}/cases",
            json={
                "polarity": "negative",
                "title": "运费责任区分",
                "input": "质量问题退货运费谁出？",
                "expected": "质量问题由商家承担",
                "feedback": "需要明确说明质量问题由商家承担运费",
            },
        )
    ).json()

    # 3. 发起 eval 模式验证并等待结束
    ver = await client.post(
        f"/api/v1/assets/{sid}/cases/verify",
        json={
            "mode": "eval",
            "target_rev": 1,
            "version": version_id,
            "repeats": 1,
        },
    )
    assert ver.status_code == 200, ver.text
    run_id = ver.json()["eval_run_id"]
    assert run_id

    detail = await ctx.svc(EvalService).wait_finished(run_id, timeout=15.0)
    assert detail.status == "completed"

    # 4. 校验自动回写结果：case 已在 r1 标记通过；新增 r2 后在 r2 默认不可见
    after = (await client.get(f"/api/v1/skill-cases/{case['id']}")).json()
    assert after["resolved_at_rev"] == 1
    assert after["latest_verification"]["mode"] == "eval_run"
    assert after["latest_verification"]["eval_run_id"] == run_id

    r2 = await client.post(
        f"/api/v1/assets/{sid}/skill-files",
        json={
            "files": {"shipping-skill/SKILL.md": "---\nname: shipping-skill\n---\n\nv2\n"},
            "message": "r2",
        },
    )
    assert r2.status_code == 201 and r2.json()["revision"]["rev"] == 2
    list_r2 = (await client.get(f"/api/v1/assets/{sid}/cases")).json()
    assert list_r2["items"] == []
    assert list_r2["counts"]["hidden_resolved"] == 1


async def test_mcp_skill_optimization_loop(app, token: str, client: httpx.AsyncClient):
    """通过 MCP 工具端到端完成：收集案例 -> 读取内容 -> 增量优化 -> 上报测通 -> 新版隐藏 -> 重开。"""
    await _create_skill_package(client, "mcp-skill", "初版技能说明")

    def factory(_project):
        http = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
            headers={"Authorization": f"Bearer {token}"},
        )
        return EvalpClient("http://test", token, http=http)

    mcp = build_server(client_factory=factory)

    # 1. MCP 添加负面案例
    add_md = await _call_mcp(
        mcp,
        "add_skill_case",
        {
            "skill": "mcp-skill",
            "polarity": "negative",
            "title": "缺少步骤编号",
            "input": "怎么重置密码？",
            "feedback": "输出需要按 1/2/3 分步说明",
        },
    )
    assert "skc_" in add_md
    case_id = add_md.split("`")[1]

    # 2. MCP 拉取案例 & 读取 SKILL.md
    cases_md = await _call_mcp(mcp, "list_skill_cases", {"skill": "mcp-skill"})
    assert "缺少步骤编号" in cases_md
    content_md = await _call_mcp(mcp, "get_skill_content", {"skill": "mcp-skill"})
    assert "初版技能说明" in content_md

    # 3. MCP 增量修改 SKILL.md 生成 r2
    upd_md = await _call_mcp(
        mcp,
        "update_skill_files",
        {
            "skill": "mcp-skill",
            "files": {"mcp-skill/SKILL.md": "---\nname: mcp-skill\n---\n\n请按 1/2/3 分步回复。\n"},
            "message": "按案例要求增加分步格式规范",
        },
    )
    assert "新修订 r2" in upd_md

    # 4. MCP 上报在 r2 验证通过
    ver_md = await _call_mcp(
        mcp,
        "verify_skill_cases",
        {
            "skill": "mcp-skill",
            "mode": "report",
            "target_rev": 2,
            "results": [{"case_id": case_id, "status": "passed", "summary": "已按 1/2/3 分步输出"}],
        },
    )
    assert "通过: 1" in ver_md

    # 5. 生成 r3 后，MCP 拉取活跃案例时该案例自动不可见
    await _call_mcp(
        mcp,
        "update_skill_files",
        {
            "skill": "mcp-skill",
            "files": {"mcp-skill/SKILL.md": "---\nname: mcp-skill\n---\n\n请按 1/2/3 分步回复并附总结。\n"},
            "message": "r3",
        },
    )
    r3_md = await _call_mcp(mcp, "list_skill_cases", {"skill": "mcp-skill"})
    assert "没有匹配的可见案例" in r3_md
    assert "早期已隐藏 1" in r3_md

    # 6. MCP 重新打开后再次可见
    reopen_md = await _call_mcp(mcp, "reopen_skill_case", {"case_id": case_id, "reason": "r3 回归"})
    assert "已重新打开" in reopen_md
    r3_after_md = await _call_mcp(mcp, "list_skill_cases", {"skill": "mcp-skill"})
    assert "缺少步骤编号" in r3_after_md


async def test_non_skill_asset_rejected(client: httpx.AsyncClient):
    """非 skill 类型资产不能收集 Skill 案例。"""
    p = await client.post(
        "/api/v1/assets",
        json={"kind": "prompt", "name": "not-a-skill", "content": "hello"},
    )
    assert p.status_code == 201
    aid = p.json()["asset"]["id"]
    resp = await client.post(
        f"/api/v1/assets/{aid}/cases",
        json={"polarity": "negative", "title": "bad", "input": "hi"},
    )
    assert resp.status_code == 400
