"""Skill 正负面案例与验证 DTO。"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

CasePolarity = Literal["positive", "negative"]
CaseVisibility = Literal["active", "unresolved", "resolved", "all"]
VerificationStatus = Literal["passed", "failed", "error", "reopened"]
VerificationMode = Literal["eval_run", "mcp", "manual"]


class SkillCaseSource(BaseModel):
    kind: Literal["manual", "session", "eval", "mcp"] = "manual"
    session_id: str | None = None
    turn_id: str | None = None
    eval_run_id: str | None = None
    eval_item_id: str | None = None
    agent_id: str | None = None
    version_id: str | None = None


class SkillCaseCreate(BaseModel):
    polarity: CasePolarity
    title: str = Field(min_length=1, max_length=200)
    input: Any = Field(description="字符串、消息列表或 {'turns': [...]}，后端自动规范化为 {'turns': [...]}")
    actual_output: str | None = None
    expected: Any = None
    feedback: str | None = None
    rubric: Any = None
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    rev: int | None = Field(default=None, ge=1, description="收集时 Skill 的修订号；省略取最新修订")
    source: SkillCaseSource | dict[str, Any] = Field(default_factory=dict)


class SkillCaseUpdate(BaseModel):
    polarity: CasePolarity | None = None
    title: str | None = Field(default=None, min_length=1, max_length=200)
    input: Any | None = None
    actual_output: str | None = None
    expected: Any | None = None
    feedback: str | None = None
    rubric: Any | None = None
    tags: list[str] | None = None
    pinned: bool | None = None
    archived: bool | None = None


class SkillCaseVerificationOut(BaseModel):
    id: str
    case_id: str
    asset_rev_id: str
    asset_rev: int
    status: VerificationStatus
    mode: VerificationMode
    eval_run_id: str | None = None
    eval_item_id: str | None = None
    session_id: str | None = None
    score: float | None = None
    summary: str | None = None
    created_at: str


class SkillCaseOut(BaseModel):
    id: str
    asset_id: str
    polarity: CasePolarity
    title: str
    input: dict[str, Any]
    actual_output: str | None = None
    expected: Any = None
    feedback: str | None = None
    rubric: Any = None
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    source: dict[str, Any] = Field(default_factory=dict)
    created_at_rev: int
    resolved_at_rev: int | None = None
    resolved_verification_id: str | None = None
    resolved_at: str | None = None
    archived: bool = False
    created_at: str
    updated_at: str
    # 按当前查看修订计算的状态：open | passed_in_rev | hidden_resolved | pinned_passed
    view_status: Literal["open", "passed_in_rev", "hidden_resolved", "pinned_passed"] = "open"
    latest_verification: SkillCaseVerificationOut | None = None


class SkillCaseListOut(BaseModel):
    asset_id: str
    asset_name: str
    rev: int
    latest_rev: int
    counts: dict[str, int]
    items: list[SkillCaseOut]


class VerifyReportEntry(BaseModel):
    case_id: str
    status: Literal["passed", "failed", "error"]
    score: float | None = Field(default=None, ge=0.0, le=1.0)
    summary: str | None = None
    session_id: str | None = None
    eval_run_id: str | None = None
    eval_item_id: str | None = None


class SkillCaseVerifyIn(BaseModel):
    mode: Literal["report", "eval"] = "report"
    target_rev: int | None = Field(default=None, ge=1, description="被验证的 Skill 修订号；省略取最新修订")
    # report 模式
    results: list[VerifyReportEntry] = Field(default_factory=list)
    source: Literal["mcp", "manual"] = "manual"
    # eval 模式：把案例转成临时快照数据集并触发 EvalRun
    case_ids: list[str] | None = None
    version: str | None = Field(default=None, description="待评测的 Agent 版本引用（版本 id 或 agent:vN）")
    evaluators: list[dict[str, Any]] | None = None
    repeats: int = Field(default=1, ge=1, le=20)
    concurrency: int | None = Field(default=None, ge=1, le=64)
    environment: Literal["production", "test"] | None = None
    name: str | None = None


class SkillCaseVerifyOut(BaseModel):
    mode: Literal["report", "eval"]
    target_rev: int
    asset_rev_id: str
    passed: int = 0
    failed: int = 0
    errors: int = 0
    verifications: list[SkillCaseVerificationOut] = Field(default_factory=list)
    # eval 模式返回已发起的评测信息
    eval_run_id: str | None = None
    dataset_ref: str | None = None
    case_count: int = 0


class SkillCaseReopenIn(BaseModel):
    rev: int | None = Field(default=None, ge=1)
    reason: str | None = None
    mode: Literal["mcp", "manual"] = "manual"


class SkillFilesPatchIn(BaseModel):
    """对可写 Skill 应用增量文件更新（自动生成新修订）。"""

    files: dict[str, str] = Field(
        default_factory=dict, description="要新增或修改的文件：相对路径 -> UTF-8 文本"
    )
    delete_paths: list[str] = Field(default_factory=list, description="要删除的文件相对路径列表")
    base_rev: int | None = Field(default=None, ge=1, description="基于哪个修订打补丁；省略取最新修订")
    message: str | None = Field(default=None, description="新修订提交说明")
