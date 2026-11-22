"""Skill 正负面案例与优化闭环接口：/api/v1/assets/{id}/cases、/api/v1/skill-cases/{id}。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query, Response

from evalp.api.deps import get_ctx
from evalp.context import AppContext
from evalp.schemas.asset import AssetWriteOut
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
    SkillFilesPatchIn,
)
from evalp.services.asset import AssetService
from evalp.services.skill_case import SkillCaseService

router = APIRouter(tags=["skill-cases"])


@router.get("/assets/{asset_id}/cases", response_model=SkillCaseListOut)
async def list_skill_cases(
    asset_id: str,
    rev: int | None = Query(None, ge=1, description="按哪个修订号视角过滤可见案例；省略取最新修订"),
    polarity: CasePolarity | None = Query(None, description="筛选极性：positive / negative"),
    visibility: CaseVisibility = Query(
        "active",
        description="active=当版及待处理可见；unresolved=仅待解决（含常驻）；resolved=已通过历史；all=全部",
    ),
    q: str | None = Query(None, description="关键字模糊搜索"),
    tag: str | None = Query(None, description="按标签筛选"),
    include_archived: bool = False,
    ctx: AppContext = Depends(get_ctx),
):
    """列出 Skill 在指定修订下的正负面案例（测试通过后的案例在后续版本默认不可见）。"""
    return await ctx.svc(SkillCaseService).list_cases(
        asset_id,
        rev=rev,
        polarity=polarity,
        visibility=visibility,
        q=q,
        tag=tag,
        include_archived=include_archived,
    )


@router.post("/assets/{asset_id}/cases", response_model=SkillCaseOut, status_code=201)
async def create_skill_case(
    asset_id: str, body: SkillCaseCreate, ctx: AppContext = Depends(get_ctx)
):
    """为 Skill 收集一条正面或负面案例。"""
    return await ctx.svc(SkillCaseService).create_case(asset_id, body)


@router.post("/assets/{asset_id}/cases/verify", response_model=SkillCaseVerifyOut)
async def verify_skill_cases(
    asset_id: str, body: SkillCaseVerifyIn, ctx: AppContext = Depends(get_ctx)
):
    """针对优化后的 Skill 修订执行验证（支持 eval 自动评测与 report 直接上报）。"""
    return await ctx.svc(SkillCaseService).verify_cases(asset_id, body)


@router.post("/assets/{asset_id}/skill-files", response_model=AssetWriteOut)
async def update_skill_files(
    asset_id: str,
    body: SkillFilesPatchIn,
    response: Response,
    ctx: AppContext = Depends(get_ctx),
):
    """对可写 Skill 应用增量文件更新，自动打包校验并生成新修订。"""
    out = await ctx.svc(AssetService).update_skill_files(
        asset_id,
        files=body.files,
        delete_paths=body.delete_paths,
        base_rev=body.base_rev,
        message=body.message,
    )
    response.status_code = 200 if out.existed else 201
    return out


@router.get("/skill-cases/{case_id}", response_model=SkillCaseOut)
async def get_skill_case(
    case_id: str,
    rev: int | None = Query(None, ge=1),
    ctx: AppContext = Depends(get_ctx),
):
    """获取单条 Skill 案例详情。"""
    return await ctx.svc(SkillCaseService).get_case(case_id, rev=rev)


@router.patch("/skill-cases/{case_id}", response_model=SkillCaseOut)
async def update_skill_case(
    case_id: str, body: SkillCaseUpdate, ctx: AppContext = Depends(get_ctx)
):
    """编辑 Skill 案例或修改常驻回归（pinned）/ 归档（archived）标记。"""
    return await ctx.svc(SkillCaseService).update_case(case_id, body)


@router.delete("/skill-cases/{case_id}")
async def delete_skill_case(case_id: str, ctx: AppContext = Depends(get_ctx)) -> dict[str, Any]:
    """删除 Skill 案例及其验证记录。"""
    return await ctx.svc(SkillCaseService).delete_case(case_id)


@router.post("/skill-cases/{case_id}/reopen", response_model=SkillCaseOut)
async def reopen_skill_case(
    case_id: str, body: SkillCaseReopenIn | None = None, ctx: AppContext = Depends(get_ctx)
):
    """重新打开已解决的案例，使其在当前及后续版本重新可见。"""
    return await ctx.svc(SkillCaseService).reopen_case(case_id, body)


@router.get("/skill-cases/{case_id}/verifications", response_model=list[SkillCaseVerificationOut])
async def list_skill_case_verifications(case_id: str, ctx: AppContext = Depends(get_ctx)):
    """查看单条 Skill 案例跨版本的历次验证历史。"""
    return await ctx.svc(SkillCaseService).list_verifications(case_id)
