"""EvalP MCP Server（详设 12，20 个工具）。

- 传输：stdio；工作目录就是 agent 项目目录（读取 ``.evalp.toml``）；
- 服务没有运行时可自动拉起 ``evalp serve``（``launcher``，见 :mod:`evalp.mcp.autostart`）；
- 返回内容面向 LLM 阅读：Markdown 摘要 + 关键 id + Web UI 链接，长内容截断并说明如何获取完整内容；
- 失败时抛 ``ToolError``（客户端会看到 isError=true 和中文原因），不会让进程退出。

``build_server`` 的 ``client_factory`` 用于测试注入（把客户端接到进程内的应用上）。
"""

import functools
import json
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

import yaml
from pydantic import Field

from evalp import actions, render
from evalp.client import EvalpClient, EvalpClientError, resolve_server_url
from evalp.mcp.autostart import ServerLauncher
from evalp.schemas.middleware import MiddlewareSelection
from evalp.spec.refs import AssetKindName
from evalp.workspace_client import (
    ProjectConfig,
    ProjectNotFound,
    PushConflict,
    PushResult,
    Workspace,
    WorkspaceError,
    find_project,
)

try:  # mcp 2.x：FastMCP 更名为 MCPServer
    from mcp.server.mcpserver import MCPServer as _FastMCP
    from mcp.server.mcpserver.exceptions import ToolError
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _FastMCP  # type: ignore[no-redef]
    from mcp.server.fastmcp.exceptions import ToolError  # type: ignore[no-redef]

MAX_OUTPUT_CHARS = 14000
WAIT_TIMEOUT_S = 600.0  # run_eval 最多等待 10 分钟
CHAT_TIMEOUT_S = 600.0

INSTRUCTIONS = """\
EvalP：agent 的版本管理与评测平台。工作目录是 agent 项目目录（含 .evalp.toml）。
**发布、推送前先调用 get_conventions**：agent 的发布规范（标签怎么取、说明是否必填、快照 map 要不要配 id、
快照资产是否只读）由服务端对所有入口强制，违反时请求会被拒绝；被拒绝时把返回的中文说明照着改，不要绕过。
典型流程：修改本地 agent.yaml / prompts -> push_draft -> publish_version(tag) -> chat 试聊 ->
run_eval（baseline 对比）-> get_eval_report / get_eval_compare 查看失败与退化用例 -> 修改后重复。
其他：list_agents / get_draft / update_draft（直接改服务端草稿）、
list_assets / upsert_asset / import_dataset、
get_eval_status（评测进度）、get_session / replay_session / compare_sessions（会话查看、重放与对比）。
Skill 案例优化闭环：list_skill_cases 拉取当前版本可见的正负面案例 -> get_skill_content 读取内容 ->
update_skill_files 增量提交新修订 r(N+1) -> verify_skill_cases 执行评测或上报验证结果；
测试通过的案例在 r(N+1) 标为已通过，r(N+2)+ 起默认不可见（常驻除外），回归时可用 reopen_skill_case。
轮间 JSON 处理：list_middlewares 查看配置；chat 的 middlewares 按轮启用 json_artifact，
将上一轮 JSON 产物与本轮指令合并后传给 agent；多个链接先用 get_artifact_candidates 查询并选择。
run_eval 的 turn_middlewares 按轮号（从1开始）配置输入与输出处理器：
读取本次评测上一轮 JSON，失败即停止该用例；也可写入数据集 input.turn_middlewares。
版本整理：set_milestone 归档阶段内的过程版本；unarchive_version 移出单个归档版本，
或移出某个阶段性成果下的全部版本（保留阶段性成果）。
transport 为 adapter 的版本使用平台的适配器环境配置（get_adapter_environments）：
chat / run_eval / replay_session 默认用生产；改动适配器时先 update_test_adapter，
用 environment=test 验证，确认后 push_adapter_to_production。
服务没有运行时会自动启动 `evalp serve`（可用 --no-autostart 关闭）。
所有 agent 参数省略时取 .evalp.toml 中的 agent；run_eval 的数据集等参数省略时取 .evalp.toml 的 [eval] 段。"""


def _clip(text: str, limit: int = MAX_OUTPUT_CHARS) -> str:
    if len(text) <= limit:
        return text
    return (
        text[:limit]
        + f"\n\n……（输出过长，已截断 {len(text) - limit} 字符。请缩小范围，或在 Web UI 查看完整内容。）"
    )


class Env:
    """一个 MCP 进程的运行环境：数据目录、项目目录、客户端工厂。"""

    def __init__(
        self,
        data_dir: str | os.PathLike[str] | None = None,
        project_dir: str | os.PathLike[str] | None = None,
        client_factory: Callable[[ProjectConfig | None], EvalpClient] | None = None,
        poll_interval: float = 2.0,
        wait_timeout: float = WAIT_TIMEOUT_S,
        launcher: ServerLauncher | None = None,
    ) -> None:
        self.launcher = launcher
        self.data_dir = data_dir
        self.project_dir = Path(project_dir) if project_dir else None
        self._factory = client_factory
        self.poll_interval = poll_interval
        self.wait_timeout = wait_timeout

    def project(self) -> ProjectConfig | None:
        """每次调用时重新读取（用户可能刚改过 .evalp.toml）。"""
        try:
            return find_project(self.project_dir)
        except ProjectNotFound:
            return None

    def require_project(self) -> ProjectConfig:
        p = self.project()
        if p is None:
            raise WorkspaceError(
                "当前工作目录不是 agent 项目（找不到 .evalp.toml）。"
                "请在项目目录启动 MCP Server，或先运行 evalp init。"
            )
        return p

    def agent_name(self, agent: str | None) -> str:
        if agent:
            return agent
        return self.require_project().agent_name

    def resolve_path(self, raw: str) -> Path:
        """工具参数里的本地文件路径：相对路径按项目目录解析，且必须位于项目目录之内。"""
        root = self.require_project().root.resolve()
        path = Path(raw)
        path = (path if path.is_absolute() else root / path).resolve()
        if not path.is_relative_to(root):
            raise WorkspaceError(f"path 必须在项目目录内（{root}）: {raw}")
        return path

    @asynccontextmanager
    async def client(self, project: ProjectConfig | None) -> AsyncIterator[EvalpClient]:
        if self.launcher is not None and self._factory is None:
            await self.launcher.ensure(
                resolve_server_url(project.server_url if project else None, self.data_dir)
            )
        c = (
            self._factory(project)
            if self._factory
            else EvalpClient.create(project.server_url if project else None, self.data_dir)
        )
        try:
            yield c
        finally:
            await c.aclose()


def _guard(fn: Callable[..., Awaitable[str]]) -> Callable[..., Awaitable[str]]:
    """把客户端 / 工作区错误转成 ToolError，并限制输出长度。"""

    @functools.wraps(fn)
    async def wrapper(*args: Any, **kwargs: Any) -> str:
        try:
            return _clip(await fn(*args, **kwargs))
        except PushConflict as e:
            raise ToolError(_conflict_text(e)) from None
        except EvalpClientError as e:
            raise ToolError(e.friendly()) from None
        except WorkspaceError as e:
            raise ToolError(str(e)) from None

    return wrapper


def _conflict_text(e: PushConflict) -> str:
    lines = [
        f"草稿冲突：服务端草稿已被修改（当前 revision={e.current_revision}），可能有人在 Web UI 中编辑过。",
        "",
        "服务端（左）与本地（右）的差异：",
    ]
    changes = e.diff.get("changes") or []
    lines += [f"  {render.diff_change_lines(c)}" for c in changes[:30]]
    if len(changes) > 30:
        lines.append(f"  ……另有 {len(changes) - 30} 项")
    lines += [
        "",
        "处理方式：先调用 pull_draft 合并服务端的修改；确认要用本地覆盖时调用 push_draft(force=true)。",
    ]
    return "\n".join(lines)


def _validation_md(v: dict[str, Any] | None) -> list[str]:
    if v is None:
        return []
    out = ["- 草稿校验: " + ("通过" if v.get("ok") else "**未通过**（发布前需要修正）")]
    out += [f"  - 错误 `{e.get('path', '')}`: {e.get('message', '')}" for e in (v.get("errors") or [])[:10]]
    out += [f"  - 警告 `{w.get('path', '')}`: {w.get('message', '')}" for w in (v.get("warnings") or [])[:10]]
    return out


def _push_md(r: PushResult, web: str) -> list[str]:
    if r.unchanged:
        lines = ["## 草稿没有变化\n", f"- 草稿 `{r.agent_name}` 保持在 revision {r.revision}，无需推送。"]
    else:
        lines = [
            "## 已推送草稿\n",
            f"- agent: `{r.agent_name}`" + ("（本次新建）" if r.agent_created else ""),
            f"- 草稿 revision: {r.revision}（draft_id `{r.draft_id}`）",
        ]
        if r.uploaded:
            lines.append(f"- 上传了 {len(r.uploaded)} 个文件:")
            lines += [f"  - `{u['path']}` -> {u['asset']} rev {u.get('rev')}" for u in r.uploaded]
        else:
            lines.append("- 没有需要上传的文件")
        if r.skipped:
            lines.append(f"- 跳过 {len(r.skipped)} 个未变化的文件")
        lines += [
            f"- 资产改名: `{u['renamed_from']}` -> `{u['asset']}`（按来源 ID 识别，修订历史已保留）"
            for u in [*r.uploaded, *r.skipped]
            if u.get("renamed_from")
        ]
    lines += _validation_md(r.validation)
    if r.agent_id:
        lines.append(f"- Web UI: {web}/agents/{r.agent_id}")
    return lines


def build_server(
    data_dir: str | os.PathLike[str] | None = None,
    project_dir: str | os.PathLike[str] | None = None,
    client_factory: Callable[[ProjectConfig | None], EvalpClient] | None = None,
    poll_interval: float = 2.0,
    wait_timeout: float = WAIT_TIMEOUT_S,
    launcher: ServerLauncher | None = None,
) -> Any:
    """构造 MCP Server 并注册全部工具。``launcher`` 非空时，服务没有运行就先拉起（注入客户端时不用）。"""
    env = Env(data_dir, project_dir, client_factory, poll_interval, wait_timeout, launcher)
    mcp = _FastMCP("evalp", instructions=INSTRUCTIONS)

    @mcp.tool()
    @_guard
    async def list_adapters() -> str:
        """查询适配器具体版本、能力和连接配置定义，不调用 LLM。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.get("/adapters"), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def get_adapter_environments() -> str:
        """读取生产 / 测试两套适配器接入配置的当前内容；test_selectable 为真时才可以选测试环境。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.get("/adapter-environments"), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def migrate_adapter_bindings(
        agent: str, first_seq: int, last_seq: int, production_revision: int, test_revision: int,
        reason: str, dry_run: bool = True, adapter: str = "hiagent", major: int = 1,
    ) -> str:
        """迁移旧 HTTP 版本、草稿与该平台所有存量绑定；原 Spec/结果不变，旧绑定独立审计。

        默认干跑。旧业务内容须重新发布并核实原生部署才能执行；迁移不执行 LLM。
        """
        async with env.client(env.project()) as c:
            return json.dumps(await c.post("/adapters/binding-migrations", {
                "agent": agent, "first_seq": first_seq, "last_seq": last_seq,
                "production_revision": production_revision, "test_revision": test_revision,
                "reason": reason, "dry_run": dry_run, "adapter": adapter, "major": major,
            }), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def get_adapter_binding_migration(migration_id: str) -> str:
        """读取接入迁移范围、计数与审计 ID。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.get(f"/adapters/binding-migrations/{migration_id}"), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def get_version(version: str) -> str:
        """读取固定版本的完整规范、hash 和资产修订，用于迁移前后核对。"""
        async with env.client(env.project()) as c:
            return json.dumps({
                "version": await c.get(f"/versions/{version}"),
                "assets": await c.get(f"/versions/{version}/assets"),
            }, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def check_adapter_connection(binding: dict[str, Any]) -> str:
        """检查固定连接配置与凭据是否可读取，不提交 LLM 请求。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.post("/adapters/check-connection", binding), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def update_test_adapter(binding: dict[str, Any], expected_revision: int, reason: str) -> str:
        """编辑测试环境的适配器接入配置（只能改测试）；内容未变化不产生新存档，旧会话和任务保持各自快照。"""
        async with env.client(env.project()) as c:
            result = await c.put("/adapter-environments/test", {
                "binding": binding, "expected_revision": expected_revision, "reason": reason,
            })
            return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def push_adapter_to_production(test_revision: int, reason: str = "") -> str:
        """把测试环境当前的接入配置推送到生产（复制为生产的新存档）；test_revision 是验证过的测试存档号。"""
        async with env.client(env.project()) as c:
            result = await c.post("/adapter-environments/production/push", {
                "test_revision": test_revision, "reason": reason,
            })
            return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def rollback_production_adapter(revision: int, reason: str = "") -> str:
        """生产环境回到某个历史存档（追加新存档，不覆盖历史）。"""
        async with env.client(env.project()) as c:
            result = await c.post("/adapter-environments/production/rollback", {
                "revision": revision, "reason": reason,
            })
            return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def list_adapter_credentials() -> str:
        """仅列出凭据引用和名称，不读取密钥正文。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.get("/adapters/credentials"), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def create_adapter_credential(name: str, secret: str, adapter_id: str = "hiagent") -> str:
        """将凭据保存到平台密钥存储，返回不可变引用；正文不会写入版本。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.post("/adapters/credentials", {
                "name": name, "secret": secret, "adapter_id": adapter_id,
            }), ensure_ascii=False)

    Agent = Annotated[str | None, Field(description="agent 名称；省略时取 .evalp.toml 中的 agent")]

    @mcp.tool()
    @_guard
    async def push_draft(
        force: Annotated[bool, Field(description="服务端草稿被改过（冲突）时，是否用本地内容覆盖")] = False,
    ) -> str:
        """把本地 agent.yaml 和有变化的 prompt / 工具 / 数据集文件推送到服务端草稿。

        返回上传了哪些文件、草稿 revision 和校验结果。
        """
        project = env.require_project()
        async with env.client(project) as c:
            r = await Workspace(project).push(c, force=force)
            return "\n".join(_push_md(r, c.base_url))

    @mcp.tool()
    @_guard
    async def pull_draft(
        force: Annotated[bool, Field(description="本地有未推送的修改时是否也覆盖")] = False,
    ) -> str:
        """拉取服务端草稿（例如有人在 Web UI 里改过），把资产内容写回本地文件，返回写回了哪些文件。"""
        project = env.require_project()
        async with env.client(project) as c:
            r = await Workspace(project).pull(c, force=force)
            lines = [f"## 已拉取草稿 `{r.agent_name}`（revision {r.revision}）\n"]
            lines += [f"- 更新 `{p}`" for p in r.written] or ["- 本地文件已是最新，没有写入任何文件"]
            if r.unchanged:
                lines.append(f"- {len(r.unchanged)} 个文件无变化")
            lines += [f"- 警告：服务端找不到资产 `{m}`" for m in r.missing]
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def publish_version(
        notes: Annotated[str | None, Field(description="版本备注，说明这次改了什么")] = None,
        tag: Annotated[str | None, Field(description="发布后指向该版本的标签，如 baseline、prod")] = None,
    ) -> str:
        """先 push 再把草稿发布为不可变版本。发布前先调用 get_conventions 了解 agent 的发布规范。

        标签与创建版本原子完成；违反规范（如缺少必填的 notes / tag）时返回服务端的中文说明。
        返回版本号、spec_hash、是否已存在（内容相同则不会新建）和相对父版本的变更摘要。
        """
        project = env.require_project()
        async with env.client(project) as c:
            r = await actions.publish(c, Workspace(project), notes=notes, tag=tag, via="mcp")
            v = r.version
            lines = list(_push_md(r.push, c.base_url))
            lines += [""]
            if r.existed:
                lines.append(f"## 版本已存在：v{v['seq']}\n")
                lines.append("草稿内容与已有版本完全相同，没有创建新版本。")
            else:
                lines.append(f"## 已发布版本 v{v['seq']}\n")
            lines += [f"- version_id: `{v['id']}`", f"- spec_hash: `{v['spec_hash'][:16]}`"]
            if notes:
                lines.append(f"- 备注: {notes}")
            if tag:
                lines.append(f"- 标签 `{tag}` 已指向 v{v['seq']}")
            d = r.parent_diff
            if d and d.get("changes"):
                lines.append(f"- 相对 v{d['left'].get('seq')} 的变更（{len(d['changes'])} 项）:")
                lines += [f"  - `{render.diff_change_lines(ch)}`" for ch in d["changes"][:15]]
                if len(d["changes"]) > 15:
                    lines.append("  - ……（更多变更请用 diff_versions 查看）")
            lines.append(f"- Web UI: {c.base_url}/agents/{v['agent_id']}")
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def list_versions(
        agent: Agent = None,
        limit: Annotated[int, Field(ge=1, le=100, description="最多返回多少个版本")] = 20,
        include_archived: Annotated[
            bool, Field(description="是否包括已归档到阶段性成果下的版本（默认隐藏）")
        ] = False,
    ) -> str:
        """列出 agent 已发布的版本（最新在前）：版本号、标签、阶段、时间、来源、备注和 id。

        阶段性成果（里程碑）标 ★ 并给出阶段名和已归档的版本数；它之前的过程版本被归档到它名下，默认隐藏
        （include_archived=true 可查看）。归档只影响列表展示，已归档的版本照常可以对话、评测、diff 和引用。
        """
        name = env.agent_name(agent)
        params: dict[str, Any] = {"limit": limit}
        if not include_archived:
            params["archived"] = "false"
        async with env.client(env.project()) as c:
            page = await c.get(f"/agents/{name}/versions", params=params)
            text = render.render_versions(name, page["items"])
            hidden = sum(v.get("archived_count", 0) for v in page["items"])
            if not include_archived and hidden:
                text += f"\n\n（已隐藏 {hidden} 个归档版本，传 include_archived=true 查看。）"
            if page.get("next_cursor"):
                text += f"\n\n（只显示最新 {limit} 个，更多版本可调大 limit 或在 Web UI 查看。）"
            return text + f"\n\nWeb UI: {c.base_url}/agents/{name}"

    @mcp.tool()
    @_guard
    async def set_milestone(
        version: Annotated[str, Field(description="要设为阶段性成果的版本：v12、标签或版本 id")],
        title: Annotated[str | None, Field(description="阶段名，如“第一阶段：语气优化”；不填则不改")] = None,
        agent: Agent = None,
    ) -> str:
        """把某个版本标记为阶段性成果（里程碑），并把它之前尚未归档的过程版本全部归档到它名下。

        用途：一个阶段做完、该版本是不错的成果时调用，让版本列表只保留阶段性成果和之后的新版本，更清爽。
        归档只影响列表展示：已归档的版本照常可以对话、评测、diff 和按 vN / 标签引用，发布规范不受影响。
        已归档的版本不能设为阶段性成果；再次对同一个里程碑调用可修改阶段名或归档更多版本。
        """
        project = env.project()
        name = agent or (project.agent_name if project else None)
        async with env.client(project) as c:
            body = {} if title is None else {"title": title}
            v = await c.post(f"/versions/{actions.qualify_version(name, version)}/milestone", body)
            label = f"「{v['milestone_title']}」" if v.get("milestone_title") else ""
            return (
                f"v{v['seq']} 已设为阶段性成果{label}，其下共归档 {v['archived_count']} 个版本"
                f"（默认隐藏，list_versions 传 include_archived=true 查看）。\n"
                f"Web UI: {c.base_url}/agents/{v['agent_id']}?tab=versions"
            )

    @mcp.tool()
    @_guard
    async def unarchive_version(
        version: Annotated[
            str, Field(description="要移出归档的版本，或要全部移出归档的阶段性成果：v12、标签或版本 id")
        ],
        agent: Agent = None,
    ) -> str:
        """把版本移出归档，重新显示在默认版本列表中。

        对阶段性成果（里程碑）调用时，把它名下的版本全部移出归档，保留阶段性成果及其阶段名。
        普通版本未被归档时返回错误。版本内容、标签、会话和评测数据保持不变。
        """
        project = env.project()
        name = agent or (project.agent_name if project else None)
        async with env.client(project) as c:
            v = await c.post(f"/versions/{actions.qualify_version(name, version)}/unarchive")
            if v["milestone"]:
                label = f"「{v['milestone_title']}」" if v.get("milestone_title") else ""
                message = f"已将 v{v['seq']} 下的版本全部移出归档，阶段性成果{label}保留。"
            else:
                message = f"已将 v{v['seq']} 移出归档，重新显示在默认版本列表中。"
            return (
                f"{message}\n"
                f"version_id: `{v['id']}`\n"
                f"Web UI: {c.base_url}/agents/{v['agent_id']}?tab=versions"
            )

    @mcp.tool()
    @_guard
    async def diff_versions(
        left: Annotated[str, Field(description="左侧版本：v12、标签（如 baseline）、版本 id，或草稿 @main")],
        right: Annotated[str, Field(description="右侧版本（同左；@草稿名 取服务端已保存的草稿）")],
        agent: Agent = None,
        max_lines: Annotated[int, Field(ge=10, le=1000, description="文本 diff 最多显示多少行")] = 200,
    ) -> str:
        """比较两个版本（或已保存的草稿，写 @main）。

        返回变更列表（路径、操作、新旧值）加 prompt 等文本的 unified diff（默认截断到 200 行）。
        """
        project = env.project()
        name = agent or (project.agent_name if project else None)
        async with env.client(project) as c:
            data = await c.get(
                "/versions/diff",
                params={
                    "left": actions.qualify_version(name, left),
                    "right": actions.qualify_version(name, right),
                },
            )
            url = (
                f"{c.base_url}/agents/{name}/versions/diff?left={data['left']['id']}&right={data['right']['id']}"
                if name
                else None
            )
            return render.render_diff_md(data, max_lines=max_lines, web_url=url)

    @mcp.tool()
    @_guard
    async def list_middlewares() -> str:
        """查询可用轮间中间件、版本、输入模式与配置定义，不下载产物或调用 agent。"""
        async with env.client(env.project()) as c:
            return json.dumps(await c.get("/middlewares"), ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def get_artifact_candidates(
        session_id: Annotated[str, Field(description="来源轮次所属的会话 id")],
        source_turn_id: Annotated[str, Field(description="已成功结束的来源轮次 id，chat 返回的 turn_id")],
        url_pointer: Annotated[
            str | None, Field(description="JSON 产物链接所在的 JSON Pointer，例如 /jsonUrl")
        ] = None,
    ) -> str:
        """解析来源轮次的 JSON 产物候选链接，不下载产物。

        多个候选时，将选中的 id 传给 chat 的 middlewares[].config.selected_candidate_id。
        使用返回的 source_turn_id 固定来源，并作为 expected_previous_turn_id 防止上一轮变化。
        """
        async with env.client(env.project()) as c:
            params = {"url_pointer": url_pointer} if url_pointer is not None else None
            result = await c.get(
                f"/sessions/{session_id}/turns/{source_turn_id}/artifact-candidates",
                params=params,
            )
            return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def chat(
        message: Annotated[str, Field(description="发给 agent 的用户消息")],
        version: Annotated[str | None, Field(description="版本：v3、标签或版本 id；省略时用最新版本")] = None,
        session_id: Annotated[
            str | None, Field(description="继续已有会话（上一次 chat 返回的 session_id）")
        ] = None,
        environment: Annotated[
            Literal["production", "test"],
            Field(description="适配器接入环境，默认生产；只在验证适配器改动时选 test"),
        ] = "production",
        agent: Agent = None,
        middlewares: Annotated[
            list[MiddlewareSelection] | None,
            Field(
                max_length=1,
                description="本轮中间件，最多一个；省略或 [] 不启用。"
                "json_artifact@1.0.0 将上一轮 JSON 产物与本轮指令合并；"
                "source_turn_id 省略时取紧邻上一轮，config 可指定 url_pointer、"
                "selected_candidate_id 和 content_pointer。每轮须显式传入。",
            ),
        ] = None,
    ) -> str:
        """和 agent 的已发布版本对话一轮，返回回复、工具调用摘要、session_id 和 turn_id。

        继续对话时传回 session_id；middlewares 按轮启用，仅适用于普通文本对话。
        """
        project = env.project()
        async with env.client(project) as c:
            ver_label = ""
            if session_id is None:
                session = await actions.create_session(c, env.agent_name(agent), version, environment)
                session_id = session["id"]
                ver_label = f"v{session.get('version_seq')}"
            turn = await actions.chat_turn(
                c,
                session_id,
                message,
                timeout=CHAT_TIMEOUT_S,
                middlewares=(
                    [step.model_dump(mode="json") for step in middlewares]
                    if middlewares is not None
                    else None
                ),
            )
            s = actions.summarize_turn(turn)
            lines = [f"## agent 回复{f'（{ver_label}）' if ver_label else ''}\n"]
            if s["status"] not in ("ok", None):
                err = s["error"] or {}
                lines.append(f"**本轮状态: {s['status']}**" + (f"：{err.get('message', '')}" if err else ""))
                lines.append("")
            lines.append(render.cut_block(s["text"], 4000) if s["text"] else "（没有文本回复）")
            if s["tool_calls"]:
                lines += ["", "工具调用:"]
                for tc in s["tool_calls"]:
                    lines.append(
                        f"- `{tc['name']}({render.truncate(tc['arguments'], 120)})`"
                        + (
                            f" -> {render.truncate(tc['result'], 160)}"
                            if tc.get("result") is not None
                            else ""
                        )
                    )
            meta = []
            if s["latency_ms"] is not None:
                meta.append(f"耗时 {s['latency_ms'] / 1000:.1f}s")
            u = s["usage"]
            if u.get("prompt_tokens") is not None:
                meta.append(f"tokens {u.get('prompt_tokens')}/{u.get('completion_tokens')}")
            lines += ["", f"- session_id: `{session_id}`（继续对话时传入 session_id）"]
            lines.append(f"- turn_id: `{turn['id']}`（查询产物候选或固定中间件来源时使用）")
            if meta:
                lines.append("- " + "，".join(meta))
            lines.append(f"- Web UI（含 trace）: {c.base_url}/sessions/{session_id}")
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def run_eval(
        dataset: Annotated[
            str | None,
            Field(
                description="数据集名称或引用，如 cs-regression、dataset/cs-regression@3；"
                "省略时取 .evalp.toml [eval].dataset"
            ),
        ] = None,
        versions: Annotated[
            list[str] | None, Field(description="要评测的版本列表，如 ['v3','baseline']；省略时评测最新版本")
        ] = None,
        evaluators: Annotated[
            str | list[dict[str, Any]] | None,
            Field(
                description="评估器配置：本地文件路径（相对项目目录），或评估器对象列表；"
                "省略时取 .evalp.toml [eval].evaluators，再省略则用项目根目录的 evals.yaml"
            ),
        ] = None,
        repeats: Annotated[
            int | None,
            Field(ge=1, description="每个用例重复次数；省略时取 [eval].repeats，再省略取服务端设置"),
        ] = None,
        baseline: Annotated[
            str | None,
            Field(description="基线版本（标签 / vN）；设置后每个版本都与它对比；省略时取 [eval].baseline"),
        ] = None,
        concurrency: Annotated[
            int | None, Field(ge=1, le=512, description="每个评测的并发上限；省略时取 [eval].concurrency")
        ] = None,
        wait: Annotated[
            bool, Field(description="是否等待评测结束（最多 10 分钟）；false 时只返回 run id")
        ] = True,
        environment: Annotated[
            Literal["production", "test"],
            Field(description="适配器接入环境，默认生产；只在验证适配器改动时选 test"),
        ] = "production",
        turn_middlewares: Annotated[
            dict[str, list[MiddlewareSelection]] | None,
            Field(description="按轮号（从1开始）配置 json_artifact / output_contract；"
                  "读取本次会话上一轮，失败即停止"),
        ] = None,
        agent: Agent = None,
    ) -> str:
        """发起评测。

        wait=true（默认）时等到结束，返回报告摘要（失败用例）和与基线的对比摘要；
        否则返回 run id，稍后用 get_eval_report 查看。
        dataset / evaluators / repeats / baseline / versions / concurrency 省略时读 .evalp.toml 的 [eval] 段。
        """
        project = env.project()
        args = actions.resolve_eval_args(
            project,
            dataset=dataset,
            versions=versions,
            evaluators=evaluators,
            repeats=repeats,
            baseline=baseline,
            concurrency=concurrency,
        )
        name = agent or (project.agent_name if project else None)
        async with env.client(project) as c:
            batch = await actions.create_eval(
                c,
                agent=name,
                dataset=args.dataset,
                evaluators=args.evaluators,
                versions=args.versions,
                baseline=args.baseline,
                repeats=args.repeats,
                concurrency=args.concurrency,
                via="mcp",
                environment=environment,
                turn_middlewares=(
                    {stage: [s.model_dump(mode="json") for s in steps]
                     for stage, steps in turn_middlewares.items()}
                    if turn_middlewares is not None else None
                ),
            )
            lines = ["## 评测已发起\n"]
            for rid, ref in zip(batch.run_ids, batch.version_refs, strict=True):
                lines.append(f"- `{rid}`（{ref}）: {c.base_url}/evals/{rid}")
            if not wait:
                lines += ["", "评测在后台运行。稍后调用 get_eval_report(run_id) 查看结果。"]
                return "\n".join(lines)
            runs, timed_out = await actions.wait_for_runs(
                c, batch.run_ids, interval=env.poll_interval, timeout=env.wait_timeout
            )
            if timed_out:
                lines += [
                    "",
                    f"**等待超过 {int(env.wait_timeout // 60)} 分钟，评测仍在运行**"
                    "（评测不会中断）。当前进度:",
                ]
                lines += [
                    f"- `{r['id']}`: {render.status_text(r.get('status'))}，{render.progress_text(r)}"
                    for r in runs
                ]
                lines.append("\n稍后调用 get_eval_report(run_id) 查看结果。")
                return "\n".join(lines)
            lines.append("")
            base_idx = batch.baseline_index
            for i, r in enumerate(runs):
                if i == base_idx:
                    lines += [render.render_run_summary(r, f"{c.base_url}/evals/{r['id']}"), ""]
                    continue
                items = await actions.fetch_report_items(c, r, limit=5)
                lines += [render.render_report(r, items, limit=5, web_url=f"{c.base_url}/evals/{r['id']}")]
            if base_idx is not None and len(runs) > 1:
                base = runs[base_idx]
                for i, r in enumerate(runs):
                    if i == base_idx:
                        continue
                    data = await actions.fetch_compare(c, base["id"], r["id"], limit=20)
                    details = await actions.regression_details(
                        c, base["id"], r["id"], render.compare_cases(data), n=3
                    )
                    url = f"{c.base_url}/evals/compare?left={base['id']}&right={r['id']}"
                    lines.append(render.render_compare(data, limit=5, web_url=url, details=details))
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def get_eval_report(
        run_id: Annotated[str, Field(description="评测 Run id（evr_…）")],
        failed_only: Annotated[
            bool, Field(description="true 只列未通过 / 执行失败的用例；false 同时列出其他用例")
        ] = True,
        limit: Annotated[int, Field(ge=1, le=50, description="最多列出多少条用例")] = 10,
    ) -> str:
        """评测报告：通过率等指标摘要，加未通过 / 低分 / 执行失败的用例。

        每条用例给出输入、期望、输出和评审理由（均已截断）。
        """
        async with env.client(env.project()) as c:
            r = await c.get(f"/evals/{run_id}")
            items = await actions.fetch_report_items(c, r, limit=limit, failed_only=failed_only)
            return render.render_report(r, items, limit=limit, web_url=f"{c.base_url}/evals/{run_id}")

    @mcp.tool()
    @_guard
    async def get_eval_compare(
        left: Annotated[str, Field(description="基线 Run id")],
        right: Annotated[str, Field(description="对比 Run id")],
        case_class: Annotated[
            str | None, Field(description="只看某一类用例：regressed / improved / unchanged / new / missing")
        ] = None,
        limit: Annotated[int, Field(ge=1, le=50, description="最多列出多少条用例")] = 10,
    ) -> str:
        """对比两次评测。

        返回整体结论（Δ、置信区间、改善 / 退化计数）和退化用例明细（突出显示，附两侧输出和评审理由）。
        """
        async with env.client(env.project()) as c:
            data = await actions.fetch_compare(c, left, right, case_class=case_class, limit=max(limit, 50))
            details = await actions.regression_details(
                c, left, right, render.compare_cases(data), n=min(limit, 5)
            )
            url = f"{c.base_url}/evals/compare?left={left}&right={right}"
            return render.render_compare(
                data, limit=limit, web_url=url, case_class=case_class, details=details
            )

    # ------------------------------------------------------------------ agent / 草稿

    @mcp.tool()
    @_guard
    async def list_agents(
        limit: Annotated[int, Field(ge=1, le=100, description="最多返回多少个 agent")] = 50,
    ) -> str:
        """列出平台上的 agent：类型、最新版本、标签。"""
        async with env.client(env.project()) as c:
            page = await c.get("/agents", params={"limit": limit})
            text = render.render_agents(page["items"])
            if page.get("next_cursor"):
                text += f"\n\n（只显示前 {limit} 个，可调大 limit 或在 Web UI 查看。）"
            return text + f"\n\nWeb UI: {c.base_url}/agents"

    @mcp.tool()
    @_guard
    async def get_conventions(agent: Agent = None) -> str:
        """agent 生效的发布规范（服务端强制）与快照 map 规则说明。发布、推送前先调用。"""
        project = env.project()
        name = env.agent_name(agent)
        async with env.client(project) as c:
            try:
                conv = (await c.get(f"/agents/{name}"))["conventions"]
            except EvalpClientError as e:
                if e.code != "NOT_FOUND":
                    raise
                conv = None  # 还没有 push 过：agent 尚未创建
            spec = Workspace(project).load_spec() if project and name == project.agent_name else None
            return (
                render.render_conventions(name, conv, spec)
                + f"\n\nWeb UI（agent 设置）: {c.base_url}/agents/{name}"
            )

    def draft_name_for(project: ProjectConfig | None, agent: str | None) -> str:
        """项目的 agent 用 .evalp.toml 里的草稿名；其他 agent 用 main。"""
        if project and (agent is None or agent == project.agent_name):
            return project.draft_name
        return "main"

    @mcp.tool()
    @_guard
    async def get_draft(agent: Agent = None) -> str:
        """服务端草稿：完整 YAML、revision 和相对基础版本的变更摘要（update_draft 前先调用取得 revision）。"""
        project = env.project()
        name = env.agent_name(agent)
        async with env.client(project) as c:
            d = await actions.find_draft(c, name, draft_name_for(project, agent))
            lines = [
                f"## 草稿 `{name}/{d['name']}`（revision {d['revision']}）\n",
                f"- draft_id: `{d['id']}`，更新于 {render.fmt_local(d.get('updated_at'))}",
            ]
            if d.get("base_version_id"):
                try:
                    diff = await c.get(
                        "/versions/diff", params={"left": d["base_version_id"], "right": d["id"]}
                    )
                except EvalpClientError as e:
                    diff = None
                    lines.append(f"- 变更摘要不可用（草稿暂时无法与基础版本比较）：{e.message}")
                if diff is not None:
                    changes = diff.get("changes") or []
                    base = f"v{diff['left'].get('seq')}"
                    if changes:
                        lines.append(f"- 相对基础版本 {base} 的变更（{len(changes)} 项）:")
                        lines += [f"  - `{render.diff_change_lines(ch)}`" for ch in changes[:15]]
                        if len(changes) > 15:
                            lines.append("  - ……（更多变更请用 diff_versions 查看）")
                    else:
                        lines.append(f"- 与基础版本 {base} 相同（没有未发布的变更）")
            else:
                lines.append("- 草稿没有基础版本（还没有从某个已发布版本派生）")
            spec_yaml = yaml.safe_dump(
                d["spec"], allow_unicode=True, sort_keys=False, default_flow_style=False
            )
            lines += ["", "```yaml", render.cut_block(spec_yaml, 8000), "```"]
            lines.append(f"\nWeb UI: {c.base_url}/agents/{d['agent_id']}")
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def update_draft(
        patch: Annotated[
            dict[str, Any],
            Field(
                description="JSON Merge Patch（RFC 7396）：对象逐键合并，值为 null 的键会被删除，"
                '数组整体替换。例如 {"model": {"params": {"temperature": 0.2}}}'
            ),
        ],
        expected_revision: Annotated[int, Field(ge=1, description="get_draft 返回的 revision（乐观锁）")],
        agent: Agent = None,
    ) -> str:
        """直接修改服务端草稿（不经过本地文件）。返回新 revision 和校验结果。

        本地 agent.yaml 不会被改动：之后需要 pull_draft 同步回本地，否则下次 push_draft 会报冲突。
        """
        project = env.project()
        name = env.agent_name(agent)
        async with env.client(project) as c:
            d = await actions.find_draft(c, name, draft_name_for(project, agent))
            try:
                saved, validation = await actions.update_draft(c, d, patch, expected_revision)
            except EvalpClientError as e:
                if e.code == "DRAFT_CONFLICT":
                    raise ToolError(
                        f"草稿已被修改（当前 revision={e.details.get('current_revision', d['revision'])}，"
                        f"你传入的是 {expected_revision}）。请先调用 get_draft 查看最新内容，再重新提交补丁。"
                    ) from None
                raise
            lines = [
                "## 已更新草稿\n",
                f"- 草稿 `{name}/{saved['name']}`：revision {d['revision']} -> {saved['revision']}",
                *_validation_md(validation),
                "- 提示：本地文件没有改动。需要同步回本地时调用 pull_draft（本地有未推送的修改会拒绝覆盖）；"
                "否则下次 push_draft 会提示草稿冲突。",
                f"- Web UI: {c.base_url}/agents/{saved['agent_id']}",
            ]
            return "\n".join(lines)

    # ------------------------------------------------------------------ 资产与数据集

    @mcp.tool()
    @_guard
    async def list_assets(
        kind: Annotated[AssetKindName | None, Field(description="资产类型")] = None,
        q: Annotated[str | None, Field(description="按名称 / 描述模糊搜索")] = None,
        limit: Annotated[int, Field(ge=1, le=100, description="最多返回多少个资产")] = 50,
    ) -> str:
        """列出资产（提示词 / 工具 / 知识库 / Skill / MCP 插件 / 数据库 / 应用配置 / 数据集 / 文件）。"""
        async with env.client(env.project()) as c:
            page = await c.get("/assets", params={"kind": kind, "q": q, "limit": limit})
            text = "## 资产\n\n" + render.render_assets(page["items"])
            if page.get("next_cursor"):
                text += f"\n\n（只显示前 {limit} 个，可用 kind / q 缩小范围或调大 limit。）"
            return text + f"\n\nWeb UI: {c.base_url}/assets"

    @mcp.tool()
    @_guard
    async def upsert_asset(
        kind: Annotated[AssetKindName, Field(description="资产类型")],
        name: Annotated[str, Field(description="资产名称，如 cs-system")],
        content: Annotated[str | None, Field(description="文本内容；与 path 二选一")] = None,
        path: Annotated[
            str | None, Field(description="项目目录内的文件路径（相对项目目录）；与 content 二选一")
        ] = None,
        message: Annotated[str | None, Field(description="修订说明")] = None,
    ) -> str:
        """创建资产，或给同名资产新增修订（内容与已有修订相同则不新增）。返回修订号和是否已存在。

        agent 开启 snapshot_readonly 规范时，来自 agent 快照的资产会被拒绝（返回服务端的中文说明）。
        """
        file_path = env.resolve_path(path) if path is not None else None
        async with env.client(env.project()) as c:
            out = await actions.upsert_asset(c, kind, name, content=content, path=file_path, message=message)
            a, r = out["asset"], out["revision"]
            if out.get("created"):
                head = f"已创建资产 `{kind}/{name}`，rev {r['rev']}"
            elif out.get("existed"):
                head = f"资产 `{kind}/{name}` 内容与 rev {r['rev']} 相同，没有新增修订"
            else:
                head = f"资产 `{kind}/{name}` 已新增修订 rev {r['rev']}"
            lines = [
                f"## {head}\n",
                f"- asset_id: `{a['id']}`，修订 id: `{r['id']}`，大小 {r['size']} B",
                f"- 在 agent.yaml 中引用: `asset://{kind}/{name}@latest`（或 `@{r['rev']}` 固定到此修订）",
                f"- Web UI: {c.base_url}/assets/{a['id']}",
            ]
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def import_dataset(
        name: Annotated[str, Field(description="数据集名称，如 cs-regression（同名则新增修订）")],
        path: Annotated[str, Field(description="项目目录内的 JSONL / CSV 文件路径（相对项目目录）")],
        format: Annotated[
            Literal["jsonl", "csv"] | None, Field(description="文件格式；省略时按扩展名判断（.csv 为 csv）")
        ] = None,
        column_map: Annotated[
            dict[str, str] | None,
            Field(description='CSV 的列映射 {字段名: 列名}，如 {"input": "问题", "expected": "答案"}'),
        ] = None,
    ) -> str:
        """把本地 JSONL / CSV 导入为数据集资产。返回用例数、修订号和解析警告。"""
        file_path = env.resolve_path(path)
        async with env.client(env.project()) as c:
            ds_name = name.removeprefix("dataset/")
            out = await actions.import_dataset(c, ds_name, file_path, fmt=format, column_map=column_map)
            r = out["revision"]
            if out.get("created"):
                head = f"已创建数据集 `{ds_name}`"
            elif out.get("existed"):
                head = f"数据集 `{ds_name}` 内容未变化，沿用 rev {r['rev']}"
            else:
                head = f"数据集 `{ds_name}` 已新增修订 rev {r['rev']}"
            lines = [
                f"## {head}\n",
                f"- 用例数: {out['case_count']}",
                f"- 引用: `dataset/{ds_name}@{r['rev']}`（修订 id `{r['id']}`）",
            ]
            warnings = out.get("warnings") or []
            if warnings:
                lines.append(f"- 警告（{len(warnings)} 条）:")
                for w in warnings[:10]:
                    where = f"第 {w['line']} 行: " if w.get("line") else ""
                    lines.append(f"  - {where}{render.truncate(w.get('message') or w, 160)}")
                if len(warnings) > 10:
                    lines.append(f"  - ……另有 {len(warnings) - 10} 条")
            lines.append(f"- Web UI: {c.base_url}/assets/{out['asset']['id']}")
            return "\n".join(lines)

    # ------------------------------------------------------------------ 评测状态

    @mcp.tool()
    @_guard
    async def cancel_eval(
        run_id: Annotated[str, Field(description="要终止的评测 Run id（evr_…）")],
    ) -> str:
        """终止指定评测及正在执行的轮次，保留已完成结果。"""
        async with env.client(env.project()) as c:
            result = await c.post(f"/evals/{run_id}/cancel", {})
            return render.render_eval_status(result, f"{c.base_url}/evals/{run_id}")

    @mcp.tool()
    @_guard
    async def get_eval_status(run_id: Annotated[str, Field(description="评测 Run id（evr_…）")]) -> str:
        """评测的运行状态：进度、预计剩余时间（不含用例明细，明细用 get_eval_report）。"""
        async with env.client(env.project()) as c:
            r = await c.get(f"/evals/{run_id}")
            return render.render_eval_status(r, f"{c.base_url}/evals/{run_id}")

    # ------------------------------------------------------------------ 会话

    @mcp.tool()
    @_guard
    async def get_session(
        session_id: Annotated[str, Field(description="会话 id（ses_…），chat / 重放 / 评测报告里都能拿到")],
        turn: Annotated[int | None, Field(ge=0, description="只看这一轮（idx，从 0 开始）并展开详情")] = None,
        detail: Annotated[
            Literal["summary", "full"],
            Field(description="summary：每轮一段摘要；full：指定 turn 时再附上 trace 步骤"),
        ] = "summary",
    ) -> str:
        """会话记录和 trace 摘要：每轮的用户输入、回复、工具调用、耗时与 tokens。

        不指定 turn 时只给每轮摘要（最多最近 30 轮）；指定 turn 展开该轮，detail=full 还会列出事件步骤。
        """
        want_events = detail == "full" and turn is not None
        async with env.client(env.project()) as c:
            data = await c.get(
                f"/sessions/{session_id}", params={"include": "turns,events" if want_events else "turns"}
            )
            return render.render_session(
                data, turn=turn, full=detail == "full", web_url=f"{c.base_url}/sessions/{session_id}"
            )

    @mcp.tool()
    @_guard
    async def refresh_trace(
        turn_id: Annotated[str, Field(description="已有轮次 id（trn_…），仅重查同一上游消息")],
        config_source: Literal["current", "original"] = "current",
        environment: Literal["production", "test"] | None = None,
        credential_ref: str | None = None,
        force: Annotated[bool, Field(description="已 complete 时仍重查，修正旧解析统计")] = False,
    ) -> str:
        """重新获取已有轮次的 Trace 并更新指标，不创建业务轮次或请求模型。

        默认跳过 complete；显式 force 可重新计算旧 Trace 汇总，会话累计按差额更新。
        """
        async with env.client(env.project()) as c:
            result = await c.post(f"/turns/{turn_id}/trace/refresh", {
                "config_source": config_source, "environment": environment,
                "credential_ref": credential_ref, "force": force,
            })
            return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    @_guard
    async def replay_session(
        session_id: Annotated[str, Field(description="要重放的历史会话 id")],
        target_version: Annotated[str, Field(description="用哪个版本重放：v13、标签或版本 id")],
        mode: Annotated[
            Literal["anchored", "free"],
            Field(
                description="重放模式：anchored（锚定，默认：每轮的上下文用原会话的历史，各轮并发）；"
                "free（自由：新版本用自己的回复续写上下文，逐轮串行，更慢）"
            ),
        ] = "anchored",
        turns: Annotated[list[int] | None, Field(description="只重放这些轮次（idx）；省略为全部")] = None,
        wait: Annotated[bool, Field(description="是否等待重放结束（最多 10 分钟）并给出对比摘要")] = True,
        environment: Annotated[
            Literal["production", "test"],
            Field(description="适配器接入环境，默认生产；只在验证适配器改动时选 test"),
        ] = "production",
        agent: Agent = None,
    ) -> str:
        """用另一个版本重放历史会话：返回新会话 id 和与原会话的逐轮对比摘要。"""
        async with env.client(env.project()) as c:
            out = await actions.replay_session(
                c, session_id, target_version, agent=agent, turns=turns or None, mode=mode,
                environment=environment,
            )
            new_id, compare_id = out["session_id"], out["compare_id"]
            lines = [
                "## 已创建重放\n",
                f"- 新会话: `{new_id}`（原会话 `{session_id}`）",
                f"- 对比组: `{compare_id}`: {c.base_url}/compare/{compare_id}",
            ]
            if not wait:
                lines += [
                    "",
                    "重放在后台执行。稍后用 get_session 查看新会话，或用 compare_sessions 对比。",
                ]
                return "\n".join(lines)
            alignment, timed_out = await actions.wait_replay(
                c, compare_id, interval=env.poll_interval, timeout=env.wait_timeout
            )
            group = await c.get(f"/compare/{compare_id}")
            lines += ["", render.render_alignment(group, alignment, unfinished=timed_out)]
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def compare_sessions(
        left: Annotated[str, Field(description="左侧会话 id")],
        right: Annotated[str, Field(description="右侧会话 id")],
        max_turns: Annotated[int, Field(ge=1, le=20, description="最多展开多少个有差异的轮次")] = 5,
    ) -> str:
        """逐轮对比两个会话：步骤增减、指标差值、工具参数差异和回复 diff（只展开有差异的轮次）。"""
        async with env.client(env.project()) as c:
            group, alignment = await actions.compare_sessions(c, left, right)
            return render.render_alignment(
                group, alignment, max_turns=max_turns, web_url=f"{c.base_url}/compare/{group['id']}"
            )

    # ------------------------------------------------------------------ Skill 正负面案例与优化闭环

    async def _resolve_skill_id(c: EvalpClient, skill: str) -> dict[str, Any]:
        """支持传入 Skill 的 asset_id（ast_…）或名称，返回资产 DTO。"""
        ref = skill.strip()
        if ref.startswith("ast_"):
            return await c.get(f"/assets/{ref}")
        name = ref.removeprefix("skill/")
        page = await c.get("/assets", params={"kind": "skill", "q": name, "limit": 50})
        for item in page.get("items", []):
            if item.get("name") == name or item.get("display_name") == name:
                return item
        raise ToolError(f"找不到名为 {skill!r} 的 Skill 资产，请先用 list_assets(kind='skill') 查看。")

    @mcp.tool()
    @_guard
    async def list_skill_cases(
        skill: Annotated[str, Field(description="Skill 名称或 asset_id（ast_…）")],
        rev: Annotated[int | None, Field(ge=1, description="按哪个修订号视角查看；省略取最新修订")] = None,
        polarity: Annotated[
            Literal["positive", "negative"] | None,
            Field(description="只看正面（positive）或负面（negative）案例"),
        ] = None,
        include_resolved: Annotated[
            bool, Field(description="是否包含在更早版本已测试通过的隐藏历史案例，默认 false")
        ] = False,
        unresolved_only: Annotated[
            bool, Field(description="仅返回尚未在当前修订通过的待处理案例（含常驻回归），优化时建议开启")
        ] = False,
        limit: Annotated[int, Field(ge=1, le=100, description="最多列出多少条案例")] = 30,
    ) -> str:
        """获取 Skill 在指定修订下可见的正/负面案例（已在早期版本测试通过的案例默认不可见）。"""
        async with env.client(env.project()) as c:
            asset = await _resolve_skill_id(c, skill)
            vis = "all" if include_resolved else ("unresolved" if unresolved_only else "active")
            data = await c.get(
                f"/assets/{asset['id']}/cases",
                params={"rev": rev, "polarity": polarity, "visibility": vis},
            )
            cnt = data.get("counts") or {}
            items = (data.get("items") or [])[:limit]
            lines = [
                f"## Skill 案例 · `{data['asset_name']}` "
                f"(查看 r{data['rev']} / 最新 r{data['latest_rev']})\n",
                (
                    f"- 活跃可见: {cnt.get('active', 0)}（负面 {cnt.get('negative', 0)} · "
                    f"正面 {cnt.get('positive', 0)} · 待处理 {cnt.get('open', 0)} · "
                    f"本版已通过 {cnt.get('passed_in_rev', 0)} · 早期已隐藏 {cnt.get('hidden_resolved', 0)}）"
                ),
                f"- Web UI: {c.base_url}/assets/{asset['id']}",
                "",
            ]
            if not items:
                lines.append("当前修订下没有匹配的可见案例。")
                return "\n".join(lines)
            for it in items:
                pol = "负面" if it["polarity"] == "negative" else "正面"
                pin = " · 常驻回归" if it.get("pinned") else ""
                st_map = {
                    "open": "待处理",
                    "passed_in_rev": f"已在 r{it.get('resolved_at_rev')} 通过",
                    "hidden_resolved": f"已于 r{it.get('resolved_at_rev')} 通过（历史）",
                    "pinned_passed": f"常驻标杆（最近通过 r{it.get('resolved_at_rev')}）",
                }
                st = st_map.get(it.get("view_status", "open"), it.get("view_status", ""))
                turns = (it.get("input") or {}).get("turns") or []
                inp_text = " / ".join(str(t) for t in turns)
                lines.append(f"### [{pol}] {it['title']} (`{it['id']}`)")
                lines.append(f"- 状态: {st}{pin} · 收集于 r{it['created_at_rev']}")
                if it.get("tags"):
                    lines.append(f"- 标签: {', '.join(it['tags'])}")
                lines.append(f"- 输入: {render.truncate(inp_text, 400)}")
                if it.get("actual_output"):
                    lines.append(f"- 实际输出: {render.truncate(it['actual_output'], 400)}")
                if it.get("expected") is not None:
                    lines.append(f"- 期望: {render.truncate(it['expected'], 400)}")
                if it.get("feedback"):
                    lines.append(f"- 反馈 / 优化建议: {render.truncate(it['feedback'], 500)}")
                if it.get("rubric") is not None:
                    lines.append(f"- 评分标准: {render.truncate(it['rubric'], 300)}")
                lv = it.get("latest_verification")
                if lv:
                    summary_part = (
                        f" · {render.truncate(lv.get('summary') or '', 180)}"
                        if lv.get("summary")
                        else ""
                    )
                    lines.append(
                        f"- 最近验证: r{lv['asset_rev']} -> `{lv['status']}` ({lv['mode']}){summary_part}"
                    )
                lines.append("")
            total_items = len(data.get("items") or [])
            if total_items > limit:
                lines.append(
                    f"……另有 {total_items - limit} 条未展开，可调大 limit 或按 polarity 筛选。"
                )
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def get_skill_content(
        skill: Annotated[str, Field(description="Skill 名称或 asset_id（ast_…）")],
        rev: Annotated[int | None, Field(ge=1, description="修订号；省略取最新修订")] = None,
        path: Annotated[
            str | None, Field(description="要读取的包内文件相对路径；省略默认读取 SKILL.md")
        ] = None,
    ) -> str:
        """读取 Skill 的目录结构与指定文件内容（默认读取 SKILL.md），便于外部 Agent 理解并优化 Skill。"""
        async with env.client(env.project()) as c:
            asset = await _resolve_skill_id(c, skill)
            rev_str = str(rev) if rev is not None else "latest"
            detail = await c.get(f"/assets/{asset['id']}/revisions/{rev_str}")
            rev_id = detail["id"]
            rev_num = detail["rev"]
            fmt = (detail.get("meta") or {}).get("format") or "text"
            lines = [
                f"## Skill 内容 · `{asset['name']}` @ r{rev_num} (`{rev_id}`)\n",
                f"- asset_id: `{asset['id']}` · 格式: `{fmt}`",
            ]
            if fmt == "skill_package":
                tree = await c.get(f"/assets/revisions/{rev_id}/skill/tree")
                entries = tree.get("entries") or []
                file_paths = [e["path"] for e in entries if e.get("type") == "file"]
                preview_paths = ", ".join(f"`{p}`" for p in file_paths[:40])
                lines.append(f"- 文件列表（{len(file_paths)} 个）: {preview_paths}")
                target_path = path or tree.get("default_path") or (file_paths[0] if file_paths else None)
                if target_path:
                    finfo = await c.get(
                        f"/assets/revisions/{rev_id}/skill/file",
                        params={"path": target_path},
                    )
                    lines.append(f"\n### 文件 `{finfo['path']}` ({finfo['size']} B)\n")
                    if finfo.get("content_available"):
                        lines.append(f"```markdown\n{finfo.get('content') or ''}\n```")
                    else:
                        lines.append("（二进制或超大文件，无法以文本预览）")
            else:
                lines.append("\n### 正文内容\n")
                if detail.get("content_available"):
                    lines.append(f"```markdown\n{detail.get('content') or ''}\n```")
                else:
                    lines.append("（内容不可文本预览）")
            lines.append(f"\nWeb UI: {c.base_url}/assets/{asset['id']}?rev={rev_num}")
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def add_skill_case(
        skill: Annotated[str, Field(description="Skill 名称或 asset_id（ast_…）")],
        polarity: Annotated[
            Literal["positive", "negative"],
            Field(description="positive（正面）或 negative（负面）"),
        ],
        title: Annotated[str, Field(description="案例简短标题，概括场景或问题")],
        input: Annotated[str | list[str], Field(description="用户输入（单轮字符串或多轮字符串数组）")],
        actual_output: Annotated[str | None, Field(description="当前实际输出（可选）")] = None,
        expected: Annotated[Any, Field(description="期望输出或期望行为（可选）")] = None,
        feedback: Annotated[str | None, Field(description="问题分析、负面原因或正面亮点说明（可选）")] = None,
        rubric: Annotated[Any, Field(description="用于 LLM 评审的评分准则（可选）")] = None,
        tags: Annotated[list[str] | None, Field(description="分类标签列表（可选）")] = None,
        pinned: Annotated[
            bool,
            Field(description="是否设为常驻回归标杆（测通后仍在后续版本保留），默认 false"),
        ] = False,
        rev: Annotated[int | None, Field(ge=1, description="关联的 Skill 修订号；省略取最新修订")] = None,
        source_session_id: Annotated[str | None, Field(description="来源会话 id（可选）")] = None,
        source_turn_id: Annotated[str | None, Field(description="来源轮次 id（可选）")] = None,
    ) -> str:
        """为 Skill 收集一条正面或负面案例，供后续优化与测试闭环使用。"""
        async with env.client(env.project()) as c:
            asset = await _resolve_skill_id(c, skill)
            source: dict[str, Any] = {"kind": "mcp"}
            if source_session_id:
                source["session_id"] = source_session_id
            if source_turn_id:
                source["turn_id"] = source_turn_id
            out = await c.post(
                f"/assets/{asset['id']}/cases",
                {
                    "polarity": polarity,
                    "title": title,
                    "input": input,
                    "actual_output": actual_output,
                    "expected": expected,
                    "feedback": feedback,
                    "rubric": rubric,
                    "tags": tags or [],
                    "pinned": pinned,
                    "rev": rev,
                    "source": source,
                },
            )
            pol = "负面" if out["polarity"] == "negative" else "正面"
            return (
                f"## 已收集 Skill {pol}案例\n\n"
                f"- case_id: `{out['id']}` · 标题: {out['title']}\n"
                f"- 所属 Skill: `{asset['name']}`（收集于 r{out['created_at_rev']}）\n"
                f"- Web UI: {c.base_url}/assets/{asset['id']}"
            )

    @mcp.tool()
    @_guard
    async def update_skill_files(
        skill: Annotated[str, Field(description="Skill 名称或 asset_id（ast_…）")],
        files: Annotated[
            dict[str, str],
            Field(
                description="要新增或修改的包内文件：{相对路径: 完整 UTF-8 文本}，"
                "如 {'my-skill/SKILL.md': '...'}"
            ),
        ],
        delete_paths: Annotated[
            list[str] | None, Field(description="要删除的文件相对路径列表（可选）")
        ] = None,
        base_rev: Annotated[int | None, Field(ge=1, description="基于哪个修订号修改；省略取最新修订")] = None,
        message: Annotated[str | None, Field(description="本次优化的修订说明")] = None,
    ) -> str:
        """基于现有 Skill 修订增量更新文件，自动重新打包校验并生成新的不可变修订 r(N+1)。

        若 Skill 受 snapshot_readonly 保护，会返回明确说明，需在源平台更新并推送新快照。
        """
        async with env.client(env.project()) as c:
            asset = await _resolve_skill_id(c, skill)
            out = await c.post(
                f"/assets/{asset['id']}/skill-files",
                {
                    "files": files,
                    "delete_paths": delete_paths or [],
                    "base_rev": base_rev,
                    "message": message,
                },
            )
            r = out["revision"]
            head = (
                f"Skill `{asset['name']}` 内容与已有修订 r{r['rev']} 相同，未创建新修订"
                if out.get("existed")
                else f"Skill `{asset['name']}` 已生成新修订 r{r['rev']}"
            )
            return (
                f"## {head}\n\n"
                f"- asset_id: `{asset['id']}` · revision_id: `{r['id']}` · 大小 {r['size']} B\n"
                f"- 下一步：调用 `verify_skill_cases(skill={asset['name']!r}, "
                f"target_rev={r['rev']}, ...)` 验证优化效果；"
                f"测试通过的案例在 r{r['rev'] + 1} 起默认不可见。\n"
                f"- Web UI: {c.base_url}/assets/{asset['id']}?rev={r['rev']}"
            )

    @mcp.tool()
    @_guard
    async def verify_skill_cases(
        skill: Annotated[str, Field(description="Skill 名称或 asset_id（ast_…）")],
        mode: Annotated[
            Literal["eval", "report"],
            Field(
                description="eval：把当前待处理案例转为评测集并运行指定 Agent 版本（评测结束后自动回写）；"
                "report：直接上报测试验证结果（适用于外部自测或只读快照 Skill）"
            ),
        ] = "report",
        target_rev: Annotated[
            int | None, Field(ge=1, description="被验证的 Skill 修订号；省略取最新修订")
        ] = None,
        results: Annotated[
            list[dict[str, Any]] | None,
            Field(
                description="mode='report' 时必填：[{case_id, status: 'passed'|'failed'|'error', "
                "score?, summary?, session_id?}]"
            ),
        ] = None,
        case_ids: Annotated[
            list[str] | None,
            Field(description="mode='eval' 时限定只测这些 case_id；省略测全部待处理案例"),
        ] = None,
        version: Annotated[
            str | None,
            Field(description="mode='eval' 时必填：待测 Agent 版本（如 agent:v2 或 ver_…）"),
        ] = None,
        evaluators: Annotated[
            list[dict[str, Any]] | None,
            Field(description="mode='eval' 时可选的评估器配置数组"),
        ] = None,
        repeats: Annotated[
            int, Field(ge=1, le=20, description="mode='eval' 时每条案例重复次数")
        ] = 1,
        environment: Annotated[
            Literal["production", "test"] | None, Field(description="适配器环境（可选）")
        ] = None,
        wait: Annotated[
            bool, Field(description="mode='eval' 时是否等待评测完成并返回验证结论，默认 true")
        ] = True,
    ) -> str:
        """验证 Skill 优化后的新修订；测试通过的案例将标记为在该修订解决，在后续版本中默认不可见。"""
        async with env.client(env.project()) as c:
            asset = await _resolve_skill_id(c, skill)
            out = await c.post(
                f"/assets/{asset['id']}/cases/verify",
                {
                    "mode": mode,
                    "target_rev": target_rev,
                    "results": results or [],
                    "source": "mcp",
                    "case_ids": case_ids,
                    "version": version,
                    "evaluators": evaluators,
                    "repeats": repeats,
                    "environment": environment,
                },
            )
            t_rev = out["target_rev"]
            if mode == "report":
                lines = [
                    f"## 已记录验证结果 · `{asset['name']}` @ r{t_rev}\n",
                    f"- 通过: {out['passed']} · 未通过: {out['failed']} · 出错: {out['errors']}",
                    f"- 测试通过的案例已在 r{t_rev} 闭环，在后续版本（r{t_rev + 1}+）中默认不可见。",
                    f"- Web UI: {c.base_url}/assets/{asset['id']}?rev={t_rev}",
                ]
                return "\n".join(lines)

            run_id = out["eval_run_id"]
            lines = [
                f"## 已发起 Skill 案例验证评测 · `{asset['name']}` @ r{t_rev}\n",
                f"- eval_run_id: `{run_id}` · 案例数: {out['case_count']} · 数据集: `{out['dataset_ref']}`",
                f"- 评测报告: {c.base_url}/evals/{run_id}",
            ]
            if not wait:
                lines.append(
                    "\n评测在后台运行，完成后会自动回写案例状态；"
                    "可用 `get_eval_status` 或 `list_skill_cases` 查看结果。"
                )
                return "\n".join(lines)
            run_data, _ = await actions.wait_eval(
                c, run_id, interval=env.poll_interval, timeout=env.wait_timeout
            )
            # 再次查询最新案例统计，呈现回写后的闭环结果
            after = await c.get(
                f"/assets/{asset['id']}/cases",
                params={"rev": t_rev, "visibility": "active"},
            )
            cnt = after.get("counts") or {}
            lines.append(f"- 评测终态: `{run_data.get('status')}`")
            lines.append(
                f"- r{t_rev} 回写结果：本版已通过 {cnt.get('passed_in_rev', 0)} · "
                f"仍待处理 {cnt.get('open', 0)}"
            )
            return "\n".join(lines)

    @mcp.tool()
    @_guard
    async def reopen_skill_case(
        case_id: Annotated[str, Field(description="要重新打开的案例 id（skc_…）")],
        rev: Annotated[int | None, Field(ge=1, description="发现回归的修订号；省略取最新修订")] = None,
        reason: Annotated[str | None, Field(description="重开原因（如后续版本出现回归）")] = None,
    ) -> str:
        """重新打开已测试通过的 Skill 案例，使其在当前及后续版本再次可见。"""
        async with env.client(env.project()) as c:
            out = await c.post(
                f"/skill-cases/{case_id}/reopen",
                {"rev": rev, "reason": reason, "mode": "mcp"},
            )
            return (
                f"## 已重新打开案例 `{out['id']}`\n\n"
                f"- 标题: {out['title']}\n"
                f"- 当前状态: 待处理（重新对当前及后续版本可见）\n"
                f"- Web UI: {c.base_url}/assets/{out['asset_id']}"
            )

    return mcp
