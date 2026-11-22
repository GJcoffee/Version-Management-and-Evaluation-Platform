# 与详设的偏离记录

格式：`## <模块> — <简述>`，写明原因与影响。

## 工程结构 — Alembic 迁移目录放在包内

详设 1 节把迁移放在 `backend/alembic/`。实际放在 `backend/evalp/store/migrations/`（含 `env.py`、`script.py.mako`、`versions/`），
通过 `evalp.store.migrate.run_migrations(db_path)` 程序化执行，无需 `alembic.ini`。原因：迁移脚本需要随 wheel 发布，
并在服务启动时自动执行。影响：新增迁移时，用 `evalp.store.migrate.make_alembic_config(db_path)` 构造配置后调用
`alembic.command.revision(cfg, autogenerate=True, ...)`；`env.py` 已启用 `render_as_batch`（SQLite 改表需要）。

## 存储/models — 手工维护的两个表达式索引

`ix_sessions_agent_mode`（含 `created_at DESC`）与 `ix_jobs_claim`（含 `priority DESC`）是带排序方向的表达式索引，
SQLite 方言无法反射比较。它们在初始迁移中用原生 SQL 创建，并在 `models.MANUAL_INDEXES` 中登记，autogenerate 与
一致性测试会忽略这两个索引（排序方向由 `test_indexes_and_without_rowid` 单独核对）。

## 存储/models — 小的实现细节

- `eval_cases.metadata` 列在 ORM 中的属性名为 `metadata_`（`metadata` 是 SQLAlchemy 声明式基类的保留名）；列名仍为 `metadata`。
- `turns.error`、`eval_runs.error`、`eval_items.error` 按 DDL 为普通 TEXT（不做 JSON 序列化），需要结构化错误时调用方自行 `json.dumps`。
- 迁移与 DDL 的约束名按命名规范自动生成（`uq_/ck_/fk_/pk_` 前缀），DDL 中的匿名约束因此有了名字。
- 读连接额外设置 `PRAGMA query_only=ON`；写连接使用 `BEGIN IMMEDIATE`。

## 错误码 — 新增 11.2 之外的通用错误码

11.2 没有覆盖以下场景，新增：`INTERNAL_ERROR`（500，未捕获异常，响应不含内部细节）、`FORBIDDEN`（403，非回环地址访问
`/auth/bootstrap`）、`CONFLICT`（409，通用冲突，如 Provider 名称重复；`Conflict(msg, code="...")` 可指定其他 code）、
`METHOD_NOT_ALLOWED`（405）、`HTTP_ERROR`（其他框架级 HTTP 错误）。

## API — 分页越界与文档路径

- `limit` 小于 1 或大于 200 时返回 400 `VALIDATION_ERROR`（不静默截断）。
- OpenAPI 文档放在 `/api/docs` 与 `/api/openapi.json`（位于 `/api` 下，因此同样需要 token / Cookie）。

## 前端脚手架 — 依赖版本与 UI 实现（总控代记）

- UI 未使用 shadcn/Radix，改为 Tailwind v3.4 + 手写组件（风格参考 shadcn）。
- 选用稳定版本而非最新大版本：react-router-dom 6.30、@tanstack/react-table 8.21、echarts 5.6（配合 echarts-for-react 3）、tailwind-merge 2.6（Tailwind v3 配套）、vite 7 / vitest 3 / TypeScript 5.9 / ESLint 9。
- 新增列表路由 `/agents`、`/evals`（14.1 节未列，侧边栏需要）。
- 健康检查路径为 `/api/v1/health`（16.3 节简写为 `/health`）。

## 运行时/LLM 客户端 — stream_chat 返回流对象，合并结果从 `stream.response` 读取

6.4 节伪代码用 `llm.last_response` 取合并结果，但 LLMClient 是被并发共享的单例，该写法有竞态。实际：`llm.stream_chat(...)`
是普通函数（不是协程），返回 `LLMStream`：`async for chunk in stream` 取增量，迭代结束后用 `stream.response`（或
`await stream.result()`）取 `LLMResponse`。`LLMResponse.event_fields()` 直接给出 `llm.response` 事件的 payload 字段。
提前终止流时请 `await stream.aclose()`（归还限流许可）。

## 运行时/LLM 客户端 — 重试与限流的细节取舍

- 6.8 节的"最多 4 次"按 4 次**重试**理解（共最多 5 次请求）；`Retry-After`（含 `retry-after-ms`）优先，上限 120s，
  不再叠加抖动；`RetryPolicy` 可在 `LLMClient.retry` 上调整（测试里把基础间隔调小）。
- 首个 token 之前的传输中断（含只收到角色块的流）视为未开始输出，可重试；之后出错抛 `ProviderError(details.retriable=True)`。
- 服务端拒绝 `stream_options`（400/422 且消息含 stream_options / include_usage）时自动去掉重发，不计入重试次数，
  并在该 Provider 句柄上记住（Provider 配置变更导致客户端重建后重新探测）。
- RPM / TPM 令牌桶容量等于每分钟额度（启动时是满的）；单个请求的预扣值超过桶容量时按容量计，避免永远等不到；
  响应后实际用量超过预扣值时桶可以变成负数（"欠账"），之后的请求会等到补回。
- 缺失的 Provider 抛 `SpecInvalid`（400），而不是 `NotFound`。
- 限额热更新：`LLMRegistry.get()` 每次（带 2s 缓存，`registry.cache_ttl` 可调）从 ProviderService 读取配置，
  变更后推送给限流器；`RateLimiter` 本身也支持 `limits_source + ttl`。`ProviderService.update` 不会主动让缓存失效
  （该文件不在本模块范围内），因此变更最多延迟 2s 生效。
- openai SDK 3.x 内部使用 httpx2，但同时接受传统 `httpx.AsyncClient`；注入的传输层统一包成 `httpx.AsyncClient` 传入，
  与 openai 1.x/2.x 行为一致。

## 运行时/工具 — http 工具默认 body、超时取值、Python 解释器

- http 工具未配置 `body_template` 时：POST/PUT/PATCH 把参数作为 JSON body（同 5.2 节）；**GET/DELETE 改为查询参数**
  （非字符串值序列化为 JSON），因为带 body 的 GET 会被多数服务忽略。
- 工具有效超时 = `min(调用方 timeout, 工具 impl.timeout_s)`（`impl.timeout_s` 有默认值 30），`ToolSet.execute` 外层再留 5s 兜底。
- Python 工具指定了与平台不同的 `python` 解释器时，该解释器不一定装了 evalp：在 `PYTHONPATH` 前面加一个只含
  `evalp/toolhost.py` 的临时 shim 目录（`runtime/procutil.toolhost_shim_dir`），保证 `-m evalp.toolhost` 可用，
  同时不会把平台的 site-packages 泄漏进用户环境。默认解释器（`sys.executable`）不做处理。
- 新增 `runtime/procutil.py`（`popen_kwargs` / `kill_process_tree` / `terminate_process` / `toolhost_command`），
  SubprocessAdapter 与 Python 评估器应直接复用；`runtime/tools/python_tool.run_toolhost` 是通用的 toolhost 调用函数。
- 工具结果 `ToolResult` 增加 `detail` 字段（Python 工具的 traceback / stderr、HTTP 状态码），不进入给模型的文本。
- 工具集 `ToolSet.build` 遇到重复工具名抛 `ValidationFailed`；`mocks` 中出现但工具集里没有的名字被忽略。
- `ToolSet` 持有共享的 httpx 客户端，用完请 `await tools.aclose()`（或 `async with`）。

## 运行时/knowledge_search — BM25Plus 与命中过滤

rank_bm25 的 `BM25Okapi` 在小语料上 IDF 可能为 0 或负数（如 2 个块里某词只出现 1 次），中文 FAQ 场景下会漏检，
改用 `BM25Plus`（IDF 恒正），并额外要求块至少命中一个（去停用词后的）查询词才返回。仅含 Markdown 标题的段落并入下一段。
JSONL 知识（`{id,text,meta}`）按记录分块，chunk_id 为 `{资产名}#{id}`。

## 运行时/事件 — turn_id 可空

`AgentEvent.turn_id` 为可选（`ev()` 构造时没有 turn_id），由 Runner 通过 `event.with_turn(turn_id)` 补上；
payload 模型允许额外字段（外部 agent 的自定义信息不会被丢弃）。脱敏 `redact()` 的键名规则：`authorization`、`api_key`、
`password`、`secret`、`cookie`，以及以 `_token` / `_secret` / `_api_key` 结尾的键（`max_tokens`、`prompt_tokens` 不受影响），
并抹掉字符串里的 `Bearer xxx` 与 `sk-…` 密钥。

## 测试 — Fake OpenAI 的内存传输层

httpx 自带的 `ASGITransport` 会等整个响应写完才返回，看不到首 token 延迟、也无法模拟流中途断开；
`tests/fixtures/fake_openai.py` 提供 `StreamingASGITransport`（真正的流式 + 读超时），`fake_openai` fixture 使用它。
tests/conftest.py 仅追加了 `pytest_plugins = ["tests.fixtures.fake_openai"]`。

## P2-A spec — AgentSpec 的默认值与附加字段

- 4.1/4.2 只给出了示例值，没有单列默认值。取示例值作为默认值：`model.params` 为 `temperature=0.3, top_p=1.0, max_tokens=4096, seed=null`；
  配置型 `runtime` 为 `max_steps=12, turn_timeout_s=180, parallel_tool_calls=true, tool_timeout_s=30`；代码型 `http.timeout_s=300`、
  `runtime.turn_timeout_s=300`、`source={repo:".", capture_git:true, allow_dirty:false}`。`model.params` 允许额外字段（原样透传）。
- 新增可选的顶层字段 `name` / `description` / `notes`（规则 6 提到的"显示用字段"需要有落脚点），不参与哈希，也不存入版本。
- 新增 `source.git: {commit, patch_hash}`（只读，发布时由服务端写入），使 commit 与补丁哈希参与 spec_hash；分支名和 dirty 标记只存入 `versions.source`，不参与哈希。
- 版本里的引用位置在固化后是 `{"$asset": {kind,name,rev,hash}}`，`parse_spec()` 同样接受这种形式，运行时可直接用 `parse_spec(version.spec)`。
- `transport=http` 时 `subprocess` 段（反之亦然）被丢弃，避免遗留配置影响哈希。
- 规则 5（行尾空白）只作用于 `prompts` 子树（system 与 variables 中的全部字符串）；保留行首缩进和末尾换行。
- 配置型 agent 的最小模板：已登记 Provider 时填入第一个 Provider 及其第一个模型，否则 `provider`/`name` 为空（校验时报错，提示补全）。代码型模板用
  `capture_git=false`（避免 UI 发布时误采集服务进程所在目录的仓库）。

## P2-A 资产 — latest 指针、upsert 与删除语义

- `UNIQUE(asset_id, blob_hash)` 下，把内容改回旧版本会命中旧修订。此时返回旧修订（`existed=true`），并把 `assets.latest_rev` 指回它（否则 `@latest`
  不会跟随最新内容）；修订号只增不减，新修订取 `max(rev)+1`。所以 `latest_rev` 的含义是"当前生效的修订"，不一定等于最大修订号。
- `POST /assets` 是 upsert：同名资产已存在时追加修订（新建 201，否则 200）；同名且已软删除的资产被恢复。
- `DELETE /assets/{id}` 默认软删除；`?hard=true` 才物理删除（被版本或评测引用时 409 `ASSET_IN_USE`）。新增 `POST /assets/{id}/restore`、`PATCH /assets/{id}`。
- 概设 10.1 未列出的补充接口：`GET /assets/revisions/{revision_id}`（带内容）、`.../raw`、`GET /assets/{id}/revisions/{rev}`、`GET /agents/{ref}/tags`、`GET /agents/{ref}/drafts`、`POST /agents/{ref}/drafts`。
- `file` 类资产在 AgentSpec 中没有可引用的位置（4.1/4.2 未定义），所以不会出现在 `version_asset_refs` 里；硬删除保护对它同样生效（若将来有引用）。
- `raw` 下载一律 `Content-Disposition: attachment` + `nosniff`，避免用户上传的 HTML 在本站点下被渲染。
- 资产大小上限：knowledge 20MB、file 100MB（详设）；dataset 100MB、prompt/tool 5MB 为本模块自行设置的保护上限。

## P2-A 数据集 — 解析细节

- 未知字段放入 `metadata` 并警告 `UNKNOWN_FIELD`；顶层 `variables` / `tool_mocks` 等价于写在 `metadata` 里。
- `case_hash` 中缺省的 `variables` / `tool_mocks` 按 `{}` 处理（`metadata.variables = {}` 与不写等价）。
- 自动生成 `case_key`：单轮取 `sha256(input)[:12]`，多轮取 `sha256(canonical(turns))[:12]`；警告按类型合并为一条（`count`、前 20 个 `lines`）。
- CSV：`column_map` 的 `input` 可以是列名数组（多轮）；`tags` 列按 `;` 分隔；`metadata / variables / tool_mocks` 列为 JSON 文本；`column_map` 保存在 `revision.meta`。
- `DATASET_PARSE_ERROR` 的 `details` 在 `lines` 之外还有 `errors: [{line, message}]` 和 `total_errors`（最多列出 100 条）。

## P2-A 版本与发布

- 新增错误码：`CONTENT_MISSING`（400，工作区 push 缺少内容）、`ASSET_DELETED`（409，往已软删除的资产追加修订）、`AGENT_IN_USE`（409，有版本的 agent 不能删除，请归档）。
- 发布时若 `spec_hash` 已存在，返回已有版本（`existed=true`），并把草稿的 `base_version_id` 指向它（4.4 伪代码没有这一步；草稿内容此时等价于该版本）。
- 结构错误（Pydantic）返回 `VALIDATION_ERROR`，业务错误返回 `SPEC_INVALID`，`details` 都有 `errors` / `warnings`。
- 草稿保存只做轻量检查（对象、`kind`/`schema` 一致，缺省时补上），允许保存未完成的 Spec；完整校验在 validate / publish。
- 代码型的 git 补丁用临时索引（`GIT_INDEX_FILE`）生成，等价于 `git diff HEAD` 并包含未跟踪文件（遵守 .gitignore），不修改用户仓库的暂存区；未跟踪文件也算 dirty。
- 标签名不能是 `latest` 或形如 `v12`（会与 `agent:v12` / `agent:latest` 引用冲突）。
- 有版本的 agent 不能删除，只能归档（`PATCH archived=true`）。

## P2-A 工作区同步

- 草稿已存在时，`POST /workspace/push` 必须带 `expected_revision`（除非 `force=true`）；缺省视为冲突，避免静默覆盖 UI 中的修改。冲突响应的 `details` 带 `current_revision`、`server_spec` 和 `diff`（服务端 vs 本地）。
- `files[]` 增加可选字段 `encoding`（`utf-8` | `base64`，二进制文件用）、`content_type`、`column_map`；响应增加 `agent_created`。
- `POST /workspace/pull` 的响应除 `draft` 与 `assets` 外增加 `local_spec`（引用还原为 `file:` 后的 Spec）和 `missing`；`asset_map` 方向为 `{"kind/name": "本地路径"}`。
- 新建 agent 且 `draft_name` 不是 `main` 时，同时创建一个 `main` 草稿，保证每个 agent 都有 main 草稿。

## P2-A 依赖（需总控确认）

本模块直接使用 `python-multipart`（`POST /assets/upload` 的 multipart 解析）和 `jsonschema`（校验工具的 `parameters`）。二者当前由 `mcp` 间接依赖带入，
未在 `backend/pyproject.toml` 显式声明。建议总控把它们加入 dependencies（我无权修改 pyproject）。

## P3-A 存储 — 迁移 0002 与 turns.error 的存储格式

- 迁移 `0002`：`sessions.variables`（JSON，默认 `{}`）、`turns.anchored_from_turn_id`（外键 → `turns.id`）。详设 3.3 未列出这两列：会话级变量（9.4 的创建接口要求）与锚定重放需要记录"对应原会话的哪一轮"。
- `turns.error` 列仍是 TEXT，内容约定为 JSON 字符串 `{"code","message","retriable"}`（服务层 `error_to_text` / `error_from_text` 负责编解码，读取旧的纯文本值时降级为 `{"code":"ERROR","message":原文}`）。API / `TurnOut.error` 一律是对象。
- SQLite 的 batch 重建 `sessions` 表会丢失 `ix_sessions_agent_mode` 的 `created_at DESC`（反射不出表达式索引的方向），迁移里在 batch 之后（升级和降级都）按 0001 的定义重建索引，并有测试守住。

## P3-A 运行时 — Runner 与事件

- Adapter 产出的 `turn.end` 只是"提示"：Runner 吸收其 status / output / usage / cost，但最终的 `turn.end` 始终由 Runner 汇总后产出（用量以 `llm.response` 汇总为准），保证每一轮恰好一个 `turn.start` 和一个 `turn.end`；`turn.end` 之后的事件被丢弃。
- `turn.start` 的 `history_len` 与 `input` 由 Runner 覆盖为平台实际传入的值；Adapter 自己报告的 `history_len` 只用于 `adapter-check` 的历史校验（读取原始事件）。
- 本轮新增的消息通过 `RunContext.new_messages` 收集（ConfigAdapter 追加 assistant(tool_calls) / tool / final）；代码型 agent 缺省只记录最终回复 `[final]`，L1 响应可用可选字段 `messages` 提供完整消息。下一轮的历史（6.1）因此对代码型 agent 不含工具调用细节。
- 错误码：`AGENT_PROTOCOL_ERROR`（agent 输出不符合 evalp-agent/1，不可重试）、`MAX_STEPS_EXCEEDED`、`TIMEOUT`、`INTERRUPTED`（进程重启时遗留的 running 轮次，`retriable=true`）。HTTP 429/502/503/504 以及连接失败标记 `retriable=true`。
- `llm.delta` 只发布不落库，没有 `seq`（SSE 帧也没有 `id:`）。事件先发布到总线、再按 50ms / 100 条批量落库；`turn.end` / `error` 立即落库。为保证 SSE 回放不丢事件，`stream()` 在订阅之后、回放之前会先让正在执行的轮次把缓冲刷库，并在发 `idle` 之前等本轮 `turn.end` 落库。
- 大 payload（> `events.payload_inline_limit_kb`）转存 blob：事件里留 `{"$blob": hash}`（`incref` 一次），`get_events(resolve_blobs=True)` 才展开；落库前先 `redact()` 脱敏。

## P3-A 会话 — SessionService 的取舍

- 同一会话单槽位（内存）：`SESSION_BUSY` 只在本进程内保证（单进程部署）。槽位在 `turn.end` 落库后释放；轮次行与 `sessions.stats / status` 在 `turn.end` 发布前就已更新。
- `wait=True` 的调用方任务被取消时，本轮同步被取消（置位 cancel、等 Runner 收尾后再抛 CancelledError），避免孤儿轮次。
- `get_history` 只拼接 `status=ok` 的轮次（失败 / 取消 / 超时的轮次不进历史）；`history_override` 非空时整体代替会话自身的历史，且不落库。
- 会话 `status`：最近一轮 `error | timeout` 置 `error`，否则 `idle`；下一轮成功后恢复 `idle`。启动恢复（`recover()`，应用 lifespan 里调用，首次使用服务时也会惰性调用）把遗留 running 轮次标记为 `error/INTERRUPTED`，补写 `error` + `turn.end` 事件，会话置 `idle`。
- `GET /sessions` 缺省 `mode` 过滤为 `chat,replay`（排除 `eval`、`judge`）；`agent_id` 参数同时接受 id 和名称。`POST /sessions` 只创建 `chat` 模式，其他模式由评测 / 重放模块直接调用服务。
- 空字符串输入不报错（原样交给 agent）。
- SSE 订阅者的总线队列溢出（1000）时流直接结束且不发 `idle`，客户端用 `Last-Event-ID` 续传；`Idle.last_seq` 是已发送的最后一个 seq。
- `GET /blobs/{hash}` 只开放事件引用的 blob 与资产修订 blob；事件 blob 按 JSON 返回，资产 blob 作为附件。

## P3-A Adapter — 代码型 agent 的 `subprocess.cwd` 与其他细节

- P2 发布流程没有把代码型 agent 的相对 `subprocess.cwd` 固化为绝对路径（draft / validate / publish 里都没有处理 `cwd`）。SubprocessAdapter 在执行时把相对 `cwd` 按 `source.repo`（发布时记录的仓库根）解析；`source.repo` 本身是相对路径时相对平台进程的当前目录；目录不存在报 `AGENT_START_FAILED`。命令里的相对可执行路径不做处理（走 PATH）。
- SubprocessAdapter：每轮一个进程；`stdout` 按 NDJSON 逐行解析，不是 JSON 的行记为 `log` 事件（上限 500 条）；`stderr` 按行记为 warn 级别的 `log` 事件；整个进程树在超时 / 取消 / 异常时被 psutil 终止；注入 `EVALP_SESSION_ID`、`EVALP_TURN_ID`。`turn.end` 之后到管道 EOF 之前（最长 2s）的 stderr 仍会被收集，所以最终 `turn.end` 会稍晚于 agent 的 `turn.end`。
- 子进程退出码非 0 但已经输出了合法的 L1 响应时按成功处理（日志里记 warn）；没有输出合法响应则 `AGENT_ERROR` 错误（`exit_code`），附 stderr 最后 20 行。
- HttpAdapter：响应 `Content-Type` 含 `ndjson` 走 L2，否则按 L1（JSON）；`${env:NAME}` 在 headers / base_url 中于执行时解析；执行中被取消 / 超时时调用 `POST /evalp/cancel` 并断开连接（尽力而为，不等待）。
- ConfigAdapter：Jinja2 沙箱 + `StrictUndefined`，渲染变量为 `variables`（Spec < 会话 < 单轮）、`knowledge[名称]`、`now`；也可把 Spec 变量直接用作顶层名字（`{{ tone }}`）；并行工具调用时先产出全部 `tool.call`，结果按完成顺序产出 `tool.result`，但追加到 messages 的顺序与调用顺序一致。

## P3-A evalp-sdk — 独立包

- `sdk/` 是独立的 Python 包（`sdk/pyproject.toml`，Python ≥ 3.11，零运行时依赖），用 `pip install -e sdk` 安装。HTTP 服务用标准库 `ThreadingHTTPServer` + 独立事件循环线程；`stdio` 模式默认把 fd 1 重定向到 stderr，事件走复制出来的 stdout，handler 里的 `print` 不会污染协议。
- 同步 handler 在线程里执行（emit 线程安全）；`start_http(port=0)` 返回带 `.url` / `.close()` 的句柄，测试里用它起示例 agent。

## P3-A Adapter 自检 — 探测方式

- `timeout` 探测使用 50ms 的预算、`cancel` 探测在 50ms 后取消；agent 更快完成时给 `skip`（无法验证），不当作失败。子进程型额外用 `psutil` 确认 `last_pid` 已退出。被探测主动中断的执行不参与 `events` 的成对检查。
- 自检复用 Runner 与真实 Adapter，不写库；因此配置型 agent 会真实消耗 LLM 额度（约 3–4 次调用）。

## P3-A 测试 — 对共享测试夹具的小修改

- `tests/fixtures/fake_openai.py` 的 `StreamingASGITransport` 把请求头名转成小写再放入 ASGI scope（ASGI 规定小写，否则 Starlette 的 `Headers` 取不到 `Authorization`，SSE 流式测试会 401）。
- `tests/fixtures/sample_tools.py` 增加 `slow_double`。

## 前端会话页 — 若干取舍（总控代记）

- 会话标题只读（后端暂无 `PATCH /sessions/{id}`）。
- `useSessionStream` 基于通用 `useEventStream` + reducer 实现，返回值比 14.3 多 `turns/running/runningTurn/loading`。
- 草稿编辑器改为：输入防抖干跑校验；手动保存（按钮 / Ctrl+S）+ 闲置 5 秒自动保存。
- `turn.end.status=completed` 与 `Turn.status=ok` 在前端统一映射为 `ok`。
- SSE 业务事件 `event: error` 与 `EventSource.onerror` 同名，前端已区分处理（带 data 视为业务事件）。
- 超过 32KB 的事件在库中是整个 payload 被替换为 `{$blob, ...}` 存根（不是字段级），前端按整 payload 存根按需加载。

## 对比与重放 — 重放在同一次重放内逐轮串行，不同重放之间最多并发 4 个（已取代）

早期实现因 `SessionService` 同一会话同一时间只能执行一轮，锚定重放只能逐轮串行。**已被取代**：见文末「对比与重放 — 锚定重放轮内并发」。

## 对比与重放 — replay 对比组的轮次选择存在 compare_groups.notes（已取代）

早期把 `{"replay_turns": [...]}` 写进 `notes`。**已被取代**：见文末「对比与重放 — 重放状态与所选轮次成为 compare_groups 的正式列」（迁移 0003 已把旧数据迁出，`notes` 回归用户备注）。

## 对比与重放 — 对齐结果的附加字段与 step_id 约定

在契约字段之外增加：`turns[].status`（两侧轮次状态）、`turns[].input`（两侧用户输入文本）、`tool_args_diff[].changes[].op`。
`message.assistant`（final 步骤）没有 step_id，对齐输出里固定为 `"final"`；其他没有 step_id 的步骤记为 `"e{seq}"`。
步骤对齐用 `difflib.SequenceMatcher` 的最长连续匹配，不保证"前缀相同的步骤优先对齐"。

## 评测（收窄版对接）— 仓库里已有完整版实现，按契约补齐字段，未删除 BACKLOG 能力

开始收窄版开发时，`runtime/scheduler.py`、`evaluators/`、`services/eval.py`、`api/v1/evals.py` 等已是按详设 8 完成的完整版实现
（含 80 个测试）。没有推倒重写，而是对照 `docs/contract-eval.md` 补齐：

- 响应字段只增不减：Run 增加 `name`、`dataset_rev_id`、`dataset_name`、`dataset_rev`；Item 增加 `case_id`、`case_key`、`input_preview`、
  `expected`、`tags`、`output_preview`；`status` 增加契约里的 `failed`；创建响应的 `runs[]` 增加 `status`。
- 列表参数按契约命名为 `agent_id`、`batch_id`（旧名 `agent`、`batch` 保留）；Item 列表增加 `passed`，`q` 同时匹配输出。
- SSE：`eval.item_done` 增加 `item`（完整 EvalItem；原有扁平字段保留）；结束帧由 `end` 改为契约的 `idle`；Run 已结束时只发 `eval.status` + `idle`。
- 对比：响应改为契约结构（`cases.items`、`summary.metric_deltas`、字符串数组 `warnings`）；原先的顶层 `items` / `next_cursor` 移入 `cases`，
  `summary.metrics` 保留。`exact_match` 增加 `values`，`regex.flags` 同时接受字符串。
- llm_judge 的 `score.detail.samples[]` 增加 `request_preview` / `reply_preview`（评审请求与回复摘要）。
- 修复测试 `test_a4_restart_resumes_without_rerun_or_double_billing` 的竞态：快照恰好落在"Item 已标记 running、会话尚未创建"之间时，
  废弃会话数小于 running Item 数，属于测试断言过严，已改为只统计有会话的 running Item。

**与收窄范围不一致、但已存在于代码中的部分（未删除，需总控决定是否裁剪）**：

- BACKLOG 中的能力：暂停 / 继续、`retry-failed`、`rescore`、`dry_run` 与预算上限、评估器 `json_schema` / `trace` / `python` / `human`
  （含 `human-scores`）、`samples>1`、pass@k 与 flaky 标记、`by_tag`、对比的 bootstrap 置信区间和符号检验、`gate` 接口。
  它们有各自的测试，接口上都是契约的超集；前端 / CLI 可以忽略。
- llm_judge 没有"直接调用 `LLMClient.chat`"，而是把评审配置发布为隐藏 agent（`evalp-judge`）的版本并建 `Session(mode=judge)` 执行
  （BACKLOG 中的"judge 会话"）。好处是评审 trace 可回看、复用限流与重试；代价是库里多了 judge 会话和一个隐藏 agent。
  若要改为直连，只需重写 `evaluators/llm_judge.py::_sample`，对外字段不变。
- `repeats` 缺省值为 3（契约示例写的是 1）；评估器 `key` 缺省时按类型自动生成，契约要求显式给出的写法同样可用。

## CLI / MCP / 工作区客户端（收窄版）— 模块划分与对详设 10、12、13 的取舍

**文件**：`evalp/client.py`（REST 薄客户端）、`evalp/workspace_client.py`（`.evalp.toml`、state、push / pull）、
`evalp/cli/{common,init,workspace,versions,diffview,chat,eval,mcp_cmd}.py`、`evalp/mcp/server.py`。
任务之外**新增**两个 CLI 与 MCP 共用的模块：`evalp/actions.py`（发布、发起 / 等待评测、取报告与对比、单轮对话）和
`evalp/render.py`（把版本 diff / 评测报告 / 对比渲染成 Markdown）。客户端是异步的（`httpx.AsyncClient`），CLI 用 `asyncio.run` 调用。

- **mcp SDK 是 2.x**：`FastMCP` 更名为 `mcp.server.mcpserver.MCPServer`，`mcp.server.fastmcp` 导入会直接报错。`evalp/mcp/server.py` 优先导入
  `MCPServer`，失败再退回 1.x 的 `FastMCP`。工具失败抛 `ToolError`（客户端看到 `isError=true` 和中文原因）。
- **评测的默认值**：评估器配置默认读项目根目录的 `evals.yaml`（`evalp init` 会生成），也可以 `--evaluators` 指定；
  MCP 的 `evaluators` 还可以直接传对象列表。`--repeats` 缺省时不传，由服务端取默认值。（`.evalp.toml` 的 `[eval]` 已在后续补上，见文末"接入层补全"一节。）
- **基线约定**：`eval run` / `run_eval` 增加 `--baseline`。给了 baseline 时它排在第一位（对比的左侧）；没给且有多个版本时以第一个版本为基线；
  每个非基线版本各与基线做一次对比。详设示例 `--versions v13,baseline` 的顺序在这个约定下会把 v13 当基线，请用 `--baseline baseline`。
- **`eval run` 的 `--wait` 默认关闭**（与 13 节的 `[--wait]` 一致）；不带时只打印 run id 和链接。MCP 的 `run_eval` 默认 `wait=true`，最多等 10 分钟，超时不取消评测。
  等待用轮询（`GET /evals/{id}`，CLI 1 秒、MCP 2 秒）而不是 SSE，Run 进入 `paused` 时也结束等待。
- **新增的选项**（均为小增量）：`init --name/--force`（init 还会生成示例数据集 `datasets/regression.jsonl` 和 `evals.yaml`，让 push → eval 的流程能直接跑通）、
  `pull --force`、`chat -m/--message`（单条消息后退出）、`eval run --name`、`evalp mcp --project-dir`（Cursor 等不在项目目录启动 MCP 的客户端使用）。
  所有访问服务的命令都有 `--data-dir`（也读 `EVALP_DATA_DIR`），服务地址取 `.evalp.toml` 的 `[server].url`，没有时取数据目录配置的 host:port。
- **push 的细节**：① 本地 spec、文件哈希都没变，且 `GET /drafts/{id}` 的 revision 与 state 一致时不调用 `/workspace/push`（避免空推送让 revision 空涨），
  `--force` 总是推送；② 只对哈希有变化的文件带 `content`，服务端报 `CONTENT_MISSING`（如数据目录被重置）时自动补传内容重试一次；
  ③ push 成功后调用 `/drafts/{id}/validate` 并展示结果（失败不影响 push）；④ 代码型 agent 的相对 `source.repo` / `subprocess.cwd` 在 push 时转为绝对路径
  （api.md 要求客户端传绝对路径），pull 时位于项目目录内的绝对路径还原为相对路径。
- **`[assets]` 的 `{stem}`** 会规范化为合法资产名（小写，非字母数字转连字符），如 `Query_Order.yaml` → `query-order`。
  精确路径（不含通配符）的映射在本地文件被删除时仍参与 pull，用于还原文件；通配符映射只匹配本地已存在的文件。
- **pull 的保护**：本地文件或 `agent.yaml` 相对上次同步有未推送的修改、且与服务端内容不同时，pull 拒绝覆盖并列出文件，`--force` 才覆盖
  （详设没有这一步；避免 MCP / 误操作丢失本地修改）。pull 重写 `agent.yaml` 时保留注释（见文末"接入层补全"一节）；内容没变则不重写。
- **未做**：chat 只能选已发布的版本（会话基于版本），不能直接和草稿对话（BACKLOG）。其余项（自动拉起 `evalp serve`、其余 MCP 工具与 CLI 命令）已在后续补上。

## 后端改进（前端联调反馈）— SSE 的 `error` 帧改名为 `agent.error`，只在 SSE 输出层映射

`error` 同时是**落库的事件类型**（`events.type`）、`EventType` 枚举和 agent 对外协议（SDK / HTTP / 子进程 Adapter）里的事件类型，
改名会破坏已有数据和外部 agent。所以只改 `GET /sessions/{id}/stream` 帧里的 `event:` 一行（`evalp.api.sse.SSE_EVENT_NAMES`：`error` -> `agent.error`）；
`data` 里的 `type` 仍是 `error`，库、`GET /sessions/{id}?include=events`、Adapter 协议、SDK 都不变，详设 6.2 / 7.4 里的事件类型表仍然成立。
原因：名为 `error` 的 SSE 帧会同时触发浏览器 `EventSource.onerror`，客户端容易误判为断线。
影响：监听 `error` 帧的外部客户端要改为监听 `agent.error`（仓库内只有前端 `SESSION_EVENT_TYPES` 和 CLI `chat`，已同步；CLI 同时兼容旧帧名）。
评测的 SSE（`/evals/{id}/stream`）没有名为 `error` 的帧，不受影响。

## 后端改进（前端联调反馈）— 取消 / 出错的轮次保存已流出的部分文本

详设 6.2 / 7.2 规定 `llm.delta` 不落库。为了让刷新后仍能看到取消 / 出错前已生成的内容，Runner 累积每次 LLM 调用的流出文本（`llm.response` 到达后丢弃，
因为内容已在事件里），轮次以 `cancelled | error | timeout` 结束时：

- `TurnOutput` 增加可选字段 `partial_text`（`runtime/messages.py` 的跨模块契约，只增不减）；`turns.output` 存 `{"messages": [], "partial_text": "…"}`，
  此时 `output` 非 null 但没有 `final`（`TurnOut.output.final` 在 TS 类型里变为可空）。不影响历史拼接（只取 `status=ok` 的轮次）、评测（只读 `final`）和对齐。
- `turn.end` 事件的 payload 多一个额外字段 `partial_text`（与 `error` 一样放在 payload 的额外字段里，未改 `TurnEndPayload`），SSE 回放据此还原。
- 上限 10000 个字符（超出截断并加 `…`），避免 `turn.end` 因体积超限被整个转存为 blob 存根。
- 只保存"尚未被 `llm.response` 取代"的文本：取消发生在工具调用阶段时没有部分文本。外部 agent 只要发了带 `text` 的 `llm.delta` 同样适用。

## 后端改进（前端联调反馈）— 版本 diff 的草稿一侧、`spec_path` 统一为身份键

- `assets[].spec_path`（版本详情）与 `GET /assets/{id}/references` 的 `spec_path` 改为输出身份键路径（`tools[query-order]`），与版本 diff 的 `changes[].path` 一致。
  库里的 `version_asset_refs.spec_path` **仍存下标路径**（`tools[0]`）：校验报错的路径（`validate.errors[].path`）指向草稿里的位置，保持下标；
  这样不需要数据迁移，输出时按版本 Spec 换算（`spec.diff.identity_paths`，与 diff 共用身份键规则）。详设 3.3 注释里的 `tools[2]` 示例指的是库里的存储形式。
- `GET /versions/diff` 的两侧新增草稿引用：`drf_…` 或 `agent名:@草稿名`（详设 4.5 只有版本）。草稿取**已保存**的内容并按发布流程固化 / 规范化，
  涉及草稿时两侧都忽略代码型 Spec 的 `source.git`（发布时才采集）。草稿一侧的摘要为 `{id, draft: true, name, revision, spec_hash}`，没有 `seq`。
- 前端草稿编辑器状态栏的改动数：编辑器内容与已保存草稿一致（`saved`）时用该接口（`summary` 各项之和，口径同版本 diff 页）；
  有**未保存**的修改时服务端看不到，回退为原有的前端计算（`countSpecChanges`，按叶子路径，口径略有差异），界面上显示"约 N 处改动"。
  没有整体替换成接口的原因：编辑器是手动 / 闲置 5 秒保存，用接口会让改动数滞后于输入。

## 后端改进（前端联调反馈）— 大 payload 存根的实际行为写入 api.md（未改存储格式）

详设 3.3 / 6.2 写的是"超过 32KB 的**部分**转存为 blob"，实际实现（`EventSink`）是整个 `payload` 转存、库里只留 `{"$blob": hash}` 加体积很小
（序列化后 ≤ 256 字节）的顶层字段。没有改存储格式（改成字段级需要迁移已有事件，且前端 / 对比逻辑已按整 payload 存根实现），
而是在 `docs/api.md` 第 8 节写明行为和取回方式（`GET /blobs/{hash}` 返回完整原始 payload）。字段级存根仍可作为后续优化。

## 后端改进（前端联调反馈）— 小增量

- `AgentOut` 增加 `tags: list[str]`（该 agent 全部版本标签名，字典序），`GET /agents` 一次查询批量取出；前端 `useAgentTags` 随之删除（`GET /agents/{ref}/tags` 保留）。
- 新增 `PATCH /sessions/{id}`（只能改 `title`：去空白后 1 到 120 个字符，不可清空），返回 `{"session": SessionOut}`；详设 11.3 的会话接口里没有该项。

## 接入层补全 — 其余 MCP 工具 / CLI 命令、`[eval]` 默认配置、MCP 自动拉起服务、pull 保留注释

**新增文件**：`evalp/cli/{asset,dataset,replay,adapter,gc}.py`、`evalp/mcp/autostart.py`、`evalp/yamlio.py`；
`actions.py` / `render.py` / `workspace_client.py` / `client.py` 增加了对应的共享逻辑。仍然全部走 REST API，**没有新增或修改任何服务端接口**（`docs/api.md` 不变）。

- **新增依赖 `ruamel.yaml>=0.18`**（`backend/pyproject.toml`）：仓库原来只有 PyYAML，往返编辑（保留注释 / 键顺序 / 缩进）只能靠 ruamel。
  选择它而不是自己写"按行打补丁"的方案，是因为后者对列表、多行标量、锚点等情况容易写坏用户文件；ruamel 是纯 Python wheel，无需编译。
  保守处理：往返结果会与目标数据逐项比较（`yaml.safe_load` 相等），不一致、原文件无法解析或顶层不是映射时，退化为 PyYAML 整体重写（丢注释但内容正确）。
  只有 spec 与服务端不同、确实需要重写 `agent.yaml` 时才走这条路径；内容没变仍然不重写。缩进风格（序列是否缩进）从原文件推断。
- **`.evalp.toml` 的 `[eval]`**：详设 12.2 列出 `dataset` / `repeats` / `baseline` / `evaluators`；这里另外支持 `versions`（默认评测哪些版本）和 `concurrency`
  （对应 `POST /evals` 的 `concurrency`）。`evaluators` 可以是文件路径（相对项目目录）或 `[[eval.evaluators]]` 表数组。优先级：命令行 / 工具参数 > `[eval]` > 内置默认。
  未知键或类型错误会让读取项目配置的命令直接报错（带 `.evalp.toml` 路径和键名），而不是静默忽略——拼写错误能立刻发现。
  `eval run --dataset` 与 MCP `run_eval.dataset` 因此变成可选（两处都没有时报"未指定数据集"）。`evalp init` 生成的模板默认写入 `dataset` 和 `evaluators`，其余以注释给出。
- **`.evalp.toml` 的 `[mcp] autostart`**（详设没有）：设为 `false` 关闭自动拉起；`evalp mcp --no-autostart` 效果相同（详设 12.1 已有此参数名）。
- **MCP 自动拉起 `evalp serve`**：① 判断"在运行"用的是任意 HTTP 响应（包括 401），因此不需要 token；② 只在 `[server].url` 是本机地址时拉起，远程地址直接报错；
  ③ 子进程为 `python -m evalp serve --host --port [--data-dir]`，stdin 接 /dev/null、stdout/stderr 写数据目录下的 `mcp-autostart.log`（MCP 的 stdout 是协议通道，绝不能被占用）；
  ④ **子进程归拉起它的 MCP 进程所有**：MCP 退出（stdin 关闭、SIGTERM、`atexit`）时先 `terminate` 并等待，超时再用 `procutil.kill_process_tree` 杀整个进程树，最后 `wait()` 回收，不留僵尸；
  ⑤ 每次工具调用前都会确认服务可用（探测很快），所以服务中途被其他 MCP 进程带走也会被重新拉起；⑥ 启动时先尽早 `Popen`（不等待就绪），就绪等待（最多 30 秒）放在第一次工具调用里，避免拖慢 MCP 握手。
  取舍：多个 MCP 进程共享同一个服务时，先退出的那个如果是"拥有者"会把服务一起带走（评测依赖"重启恢复"继续）。没有选择"脱离父进程常驻"，因为那会留下用户不知道的后台进程。
  若 MCP 进程被 `SIGKILL`，子进程不会被清理（无法在进程内处理），下次启动时探测到服务仍在运行会直接复用。
- **MCP 工具**（详设 12.2 其余 10 个，共 19 个）：与详设的差异：
  - `update_draft` 的 `patch` 是对**服务端草稿 spec**（YAML 解析后的对象）做 JSON Merge Patch，`expected_revision` 必填；不改本地文件，返回里提示需要 `pull_draft`。
  - `upsert_asset` / `import_dataset` 的 `path` 相对项目目录解析，且**必须位于项目目录之内**（MCP 的调用方是 LLM，避免被诱导上传任意本地文件）；CLI 的对应命令不受此限。
    非 UTF-8 或超过 1MB 的文件走 `POST /assets/upload`（`blob_upload_id`），其余内联 `content`。`import_dataset` 增加了参数以外的行为：`name` 带 `dataset/` 前缀时自动去掉。
  - `replay_session` 的 `mode` 只接受 `anchored`（后端一期只实现锚定模式），另增 `turns?`、`wait?`（默认等待，最多 10 分钟）、`agent?`；"对比摘要"取自对比组的对齐结果。
    重放完成的判断是"每个被选轮次在新会话一侧都有结果且不是 running"（会话 status 在轮次间隙会回到 idle，不可靠）。
  - `compare_sessions` 每次调用会创建一个 history 对比组（`POST /compare`）；另增 `max_turns?`。`get_session` 的 `detail=full` 只在指定 `turn` 时才取事件并列出 trace 步骤（避免长会话输出爆炸），不指定 `turn` 时摘要最多显示最近 30 轮。
  - `list_agents` / `list_assets` 另增 `limit?`（`list_assets` 的 `kind?`、`q?` 见详设）；`run_eval` 另增 `concurrency?`。
- **CLI 命令**（详设 13 其余项）与详设的差异：
  - `evalp eval gate`：位置参数 `RUN_ID`（与 `report` / `compare` 一致），同时保留详设的 `--run <id>`；另增 `--min-pass-rate`、`--threshold`、`--wait`（先等评测 / 基线结束）、`--timeout`、`--json`（等同 `--format json`）。
    退出码：门禁通过 0，**未通过 1**（详设 13 节约定），用法错误 2；服务端 / 连接错误按全局约定也是 1（错误原因写 stderr，`--json` 时 stdout 只有 JSON）。CI 若要区分"未通过"与"基础设施故障"，请看 stderr 或用 `--json`。
    没有设置基线和 `--min-pass-rate` 时，已成功结束的评测视为通过（这是 `/evals/{id}/gate` 的既有语义），输出里会提示"通过率不参与判定"。
  - `evalp asset ls|show|add|diff`：`add` 的资产参数写 `kind/name`；`show` 把基本信息写 stderr、内容写 stdout（可重定向）；`diff` 默认比较最新修订与上一个，用 `--from/--to` 指定。
    `kind/name` 到 `ast_` id 的解析在客户端完成（`GET /assets?kind&q` 后精确匹配），没有新增服务端接口。
  - `evalp dataset import <file> --name x [--map 字段=列名,…]`：`--map` 用 `input=问题,expected=答案` 的写法（对应请求体的 `column_map`），按扩展名判断格式，可用 `--format` 覆盖。
  - `evalp replay <session> --to v13 [--mode anchored] [--turns 0,2] [--wait]`：不带 `--wait` 时只打印新会话 id 与对比链接（与 `eval run` 一致）。`--to` 写 `vN` / 标签且没有项目时，agent 取自原会话。
  - `evalp adapter check [--version]`：对应 `POST /versions/{ref}/adapter-check`，有失败项时退出码 1；配置型 agent 也能用（会真实调用 LLM）。
  - `evalp eval status <run>`：进度与预计剩余时间；"预计剩余"在客户端按已完成用例的平均速度估算（接口没有 ETA 字段）。
  - `evalp gc`：`POST /system/gc`。
- **未做**：`chat` 直接与草稿对话——会话（`sessions.version_id` 非空、重放 / 评测 / trace 都以版本为锚）不支持草稿，要改需要 schema、Runner 与前端同时调整，超出"极小补丁"，保留在 BACKLOG。

## 对比与重放 — 重放状态与所选轮次成为 compare_groups 的正式列

迁移 `0003` 给 `compare_groups` 加三列：`replay_status`（`running | completed | failed`，带 CHECK）、`replay_turns`（JSON，所选原轮次 idx）、`replay_error`（TEXT）。
详设 3.3 的 `compare_groups` 没有这些列；原因是前端需要稳定的重放进度（取代前端的“2 分钟没进展就算停止”启发式）和所选轮次，不能再塞在 `notes` 里。

- 旧数据：迁移里把 `mode='replay'` 行 `notes` 中的 `replay_turns` 迁到新列，`notes` 清空（若 notes 里还有别的键则保留其余键）；`replay_status` 按已有轮次推断（所选轮次在新会话里都有非 running 的轮次为 `completed`，否则 `failed`，迁移时不可能有重放在后台跑）。降级把 `replay_turns` 写回 `notes`（会覆盖用户备注）。
- 读取时仍兼容旧格式：`replay_turns` 为空但 `notes` 是旧 JSON 时从 notes 读，且该 notes 不作为备注返回。
- `failed` 的定义：轮次没能启动 / 被取消、整个任务出错、服务关闭或重启打断。单轮 agent 报错（`status=error|timeout`）是重放的**结果**，不算失败。库里是 `running` 但进程内没有对应后台任务（重启 / 崩溃）时，API 读出来按 `failed` 返回（不依赖启动时的清理）。
- 状态在 SSE 发 `idle` 之前写入终态。

## 对比与重放 — 重放期间 SSE 不发 idle

`SessionService.hold_stream(session_id)` 返回释放函数：持有期间，该会话的 SSE 即使没有轮次在执行也不发 `idle`、不关闭连接（心跳照常），释放时唤醒等待的流再判断是否空闲。`CompareService.replay` 在创建对比组之前持有、重放任务结束（状态已写终态）后释放。
详设 7.4 的 idle 语义对非重放会话不变。前端去掉了每 1.5s 检查并重连的轮询，只保留“重放仍在进行但连接已 idle 持续 5 秒”时的兜底重连。

## 对比与重放 — 锚定重放轮内并发（SessionService 支持同会话并发轮次）

契约 3 节、详设 9.4 要求锚定重放“各轮并发执行（并发上限 4）”。确认可行性：锚定模式第 k 轮的上下文完全取自**原会话**（`get_history(src, upto_idx=k)`），与新会话里其他轮次无关，所以可以并发；顺序依赖只存在于自由模式。
为此 `SessionService.run_turn` 增加 `concurrent=True`：只允许与同会话中同样 `concurrent` 的轮次并发，与普通轮次仍然互斥（普通对话行为不变，仍是 `SESSION_BUSY`）。改动点：
- `_running` 由“会话 → 一个槽位”改为“会话 → 槽位列表”；`is_running` / `running_turn_id` 语义不变，新增 `running_turn_ids`、`wait_turn`。
- 同一会话的并发轮次**共用一个 `EventSink`**（引用计数，最后一个归还时关闭）：`seq` 单调不重复、只有一份缓冲，事件靠 `turn_id` 区分。若各轮各自一个 sink，seq 会冲突，`last_seq` 水位也会让断线重连漏事件。
- 会话 `status`：并发轮次中最后一个结束才回到 `idle`（`error` 由最后结束的那一轮的结果决定，中途结束的轮次的 error 不单独保留）。
- SSE 的 idle 判定按“还有未结束的轮次”计算（见上一节）。
- 重放内：`Turn` 行按原轮次顺序创建（`start_lock`），之后各轮并发运行；全部重放合计最多同时执行 `REPLAY_CONCURRENCY=4` 个轮次（取代原来的“不同重放之间最多 4 个”）。LLM 的并发仍受各 Provider 的 `max_concurrency` 限制。

## 对比与重放 — 重放自由模式

`mode=free`：新会话用自己的回复续写上下文（`history_override=None`，取新会话 `status=ok` 的轮次），逐轮串行，`anchored_from_turn_id` 为空，`pair_index` 仍是原轮次 idx（用于对齐）。取舍：
- 只重放部分轮次时，上下文只含所选的前几轮（没选的轮次不在新会话里）。
- 某一轮 agent 出错后继续下一轮（出错的轮次不进历史），与锚定模式“单轮失败不影响其他轮”一致；详设没有规定。
- 全局信号量按“轮”获取（不是整个重放占一个名额），避免一个长的自由重放长期占满并发名额。

## 对比与重放 — 单侧发送、备注、alignment 缓存、前端增量对齐

- **单侧发送**：`POST /compare/{id}/turns` 增加 `side`（缺省 `both`，向后兼容）；`left/right` 时 `pair_index`、另一侧 turn id 为 null（`ComparePairAccepted` 的三个字段改为可空）。alignment 增加顶层 `forks`（单侧消息，含 `after_pair` 供排序），`turns` 不变，旧客户端忽略即可。详设 9.3 说“在 UI 中标为单侧消息”，这里由前端按 `forks` 渲染为独占一侧的行。UI 上运行期间两侧输入都被禁用（只要任一侧在跑），比后端更保守。
- **备注/标题编辑**：新增 `PATCH /compare/{id}`；`notes` 列原先被重放元数据占用（见上），现在是真正的用户备注，并在 `CompareGroup` 里返回。
- **alignment 缓存**：进程内 LRU（64 条），键 = 对比模式 + 重放所选轮次 + 两侧会话的 `last_seq` 与各轮 `(id, status, finished_at)`；任一侧有轮次在执行（库里 running 或内存里占着槽位）、或重放未结束时不缓存，且计算前后签名不一致也不缓存。不落库，重启后重算。
- **前端增量对齐**（详设 9.2）：运行中的行用浏览器里根据 SSE 事件算出的对齐（`incrementalAlign.ts`，`difflib.SequenceMatcher` 的最长连续匹配递归在 TS 里重写一份，用后端生成的 42 组用例做一致性测试）；两侧都结束后以服务端结果为准。只覆盖步骤对齐、参数 diff 和 final_text，指标仍取自 SSE 还原出的轮次。
- **会话列表**：API 缺省（`chat,replay`）保持不变以兼容旧客户端；前端“与其他会话对比”选择器改为默认 `mode=chat`，可勾选“包含重放会话”。

## 前端 — Monaco 按需打包与编辑器页面懒加载

详设没有规定 Monaco 的打包方式。原来 `import * as monaco from 'monaco-editor'` 会带入全部 80+ 种语言和 css / html / ts 语言服务，静态资源约 15MB（`ts.worker` 7.0MB、主 chunk 4.09MB）。编辑器实际用到的只有 `CodeLanguage = yaml | json | markdown | plaintext`，所以：
- `components/ui/monaco/setup.ts` 改为 `monaco-editor/editor/editor.api` + `features.ts` + 本地 worker（只剩 editor 与 json 两个）；
- `features.ts` 是 `monaco-editor/esm/vs/editor/editor.main.js` 里除语言以外的 import 原样抄出（编辑器核心功能：查找、折叠、hover、diff 编辑器等一个不少），再加 yaml / markdown 的 Monarch 词法高亮和 json 语言服务；plaintext 为内置。升级 monaco-editor 时需要对照 `editor.main.js` 同步这份列表（`bundle.test.ts` 里有守卫用例，防止误引入多余语言）；
- 路由 `draft/:draftId`、`versions/diff`、资产库与详情、会话页、对比页改为 `React.lazy`，`AppLayout` 里加 `Suspense`；`CodeEditor` / `DiffEditor` 本来就是懒加载。
结果：`backend/evalp/static` 由 15,357,594 字节（`du -sh` 15M）降到 6,027,306 字节（6.0M）；最大 chunk 是编辑器核心（`setup-*.js`，3.99MB，原来 4.09MB 并伴随 7.0MB 的 ts.worker），首屏入口 `index-*.js` 约 691KB（原 921KB）。`chunkSizeWarningLimit` 仍为 4000，编辑器核心 chunk 离该值只差约 10KB，Monaco 升级后可能再次触发警告。
取舍与风险：构建和 vitest 已验证，但当前环境没有浏览器，未在真实浏览器里点过编辑器。json 保留了语言服务（校验 / 补全，json.worker 约 400KB），其余语言（含 python / typescript / css / html）在编辑器里不再有高亮；如果以后要在编辑器里显示 python 代码，需要往 `features.ts` 加一行 `monaco-editor/languages/definitions/python/register`。

## 前端 — `npm audit`：用 `overrides` 处理传递依赖，其余需大版本升级的保留

处理前 `npm audit`：11 条（1 low、7 moderate、3 critical）；处理后 5 条（全部 moderate，0 critical）。在 `frontend/package.json` 加了 `overrides`（只改传递依赖，不动直接依赖的版本）：
- `dompurify` → `^3.4.17`（monaco-editor 自带的 3.4.15，多条 DOMPurify 告警，同时消除 monaco-editor 的 low 告警）；
- `postcss-selector-parser` → `^7.1.7`（tailwindcss 3 → postcss-nested 带入的 6.1.5；构建出的 CSS 与处理前逐字节一致）；
- `tinypool` → `^2.2.0`（vitest 3.2.7 带入的 1.1.1，critical 的原型污染 / RCE；394 个 vitest 用例全部通过）。
保留的 5 条：`react-router` / `react-router-dom`（6.x 全系受影响，修复在 7.x，是大版本升级；漏洞涉及 SSR 水合与 `<Link>` 的开放重定向，本项目是纯客户端渲染）、`echarts`（5.x，修复在 6.x；项目目前没有任何地方 import echarts，也不在构建产物里，建议直接从依赖里删掉，这里没有动）、`vitest` / `@vitest/mocker`（3.x，修复在 5.x，仅开发时使用）。不做破坏性大版本升级。

## 前端 — ChatPane 虚拟滚动

复用已有依赖 `@tanstack/react-virtual`（评测用例表在用）。以「轮」为单位虚拟化，超过 `VIRTUALIZE_THRESHOLD = 60` 轮才启用，60 轮及以下仍是完整渲染，所以短会话、双栏对比（用 `TurnView` 直接渲染）的行为和测试完全不变。启用后：动态测量每轮高度（展开工具卡片、流式增长都会触发重新测量）；贴底逻辑沿用原来的 `stuck` 判断，并在新内容到达后的 600ms 内跟随总高度的测量修正继续贴底，超过之后（例如用户手动展开某张卡片）不再强制贴底。取舍：虚拟列表里没渲染的轮次不在 DOM 中，浏览器的页内查找（Ctrl+F）搜不到它们。`TurnView` 新增可选的 `onOpenTrace`（轮次底部「查看 Trace」按钮的专用回调，缺省等同 `onSelectTurn`），用于窄屏下点按钮才打开 Trace 抽屉。

## 前端 — 窄屏（≤800px）布局

断点用 Tailwind 自定义屏幕 `narrow: { max: '800px' }` 与 `useMediaQuery('(max-width: 800px)')`（需要改变渲染结构的地方用后者）。改动：侧边栏收成 56px 图标栏；双栏对比的每一行上下堆叠，Trace 抽屉铺满；会话页的 Trace 面板变成占 70% 高度的底部抽屉，默认收起，开合状态不写入 localStorage（宽屏的侧栏偏好不受影响），窄屏下隐藏「加宽」按钮。其余页面（表格等）沿用原有的横向滚动，没有逐页适配。

## 平台 — Windows 上 token / secrets 文件的 ACL

新增 `evalp/utils/fsperm.py::restrict_to_owner`。POSIX 行为不变（`chmod 600`）；Windows 调用 `icacls <文件> /inheritance:r /grant:r <域\用户>:(F)`（subprocess，无新依赖）。取舍：授予「完全控制」而不是只读写，因为只给 (R,W) 会让该用户之后无法删除或替换这个文件（`secrets.enc` 用 `os.replace` 原子替换）；仍然只有当前用户有权限。用户名取自 `USERDOMAIN\USERNAME` 环境变量。失败（icacls 缺失、超时、返回非零）只记警告日志，不让服务启动失败，和原先 `chmod` 失败时静默忽略的行为一致。`ensure_token` 现在先建空文件、收紧权限、再写入 token，Windows 上不存在「已写入但权限尚未收紧」的窗口；已存在的 token 每次启动都会重新收紧。`secrets.enc` 同样处理。测试用 mock 平台判断验证 icacls 的调用参数；**没有在真实 Windows 上跑过**。

## 平台 — wheel 打包：`scripts/build_wheel.py`

`pyproject.toml` 的 `package-data` 本来就声明了 `static/**/*`、迁移的 `*.mako` 与 `versions/*.py`（`versions/` 没有 `__init__.py`，只能靠 package-data 进 wheel）。新增 `scripts/build_wheel.py`：`npm ci`（仅当没有 `node_modules`，或加 `--npm-ci`）→ `npm run build` → `python -m build --wheel backend` → 检查 wheel 内容（`index.html`、`assets/*.js`、全部迁移脚本、入口点、无 `__pycache__` / tests / frontend），不通过退出码为 1；`--skip-frontend` 复用已有产物，`--check WHEEL` 只检查。已在本地真实构建一次（2.0MB，25 个静态文件、3 个迁移脚本），在临时 venv（Python 3.13）里 `pip install` 后验证：`evalp --help` 正常、`evalp serve` 能启动并迁移到 `0003`、`/` 返回 `<!doctype html>`、`/assets/index-*.js` 返回 200、`/agents`（SPA 回退）返回 HTML、`token` 文件权限 600。未引入新依赖（构建时需要 `pip install build`，不是运行时依赖）。`tests/unit/test_build_wheel.py` 用合成 wheel 测检查逻辑，真实构建的用例需 `EVALP_TEST_WHEEL=1` 且已安装 `build`。jieba 只有 sdist，安装时需要 setuptools：当前 pip 的构建隔离已自动提供，CI 里仍显式升级 `setuptools>=68`。

## 平台 — CI（`.github/workflows/ci.yml`）

详设 15.1 要求三平台 × 双版本。本项目是本地自用，先只保证 macOS：CI 只有一个 macOS × Python 3.12 的任务，只能手动触发（`workflow_dispatch`），推送时不自动跑；依次跑前端 `tsc --noEmit`、`npm run lint`、`vitest run`、`npm run build` 与后端 `ruff check .`、`python -m pytest -q`。Linux / Windows 上的问题按需再修。

## 平台 — 性能压测与瓶颈（`scripts/loadtest_eval.py`）

脚本：临时数据目录 + 真实 `evalp serve` 子进程 + 进程内 Fake OpenAI（延迟 200ms），REST 创建 Provider / agent / 数据集 / 评测，度量吞吐、服务进程 CPU / RSS、数据库体积、报告首屏耗时；`--profile` 可用 cProfile 包住服务主线程。注意有效并发 = `min(评测并发, scheduler.workers, Provider.max_concurrency)`，三者默认 64 / 32 / 8，脚本会把后两者设为并发数；用默认设置压测的话实际并发只有 8。
本机（4 核沙箱）实测，2000 用例 × 并发 64、1 次重复、延迟 200ms：总耗时 191.7s，吞吐 10.4 条/秒（稳态 10.6），理想值 320 条/秒（64 / 0.2s）；服务进程 CPU 平均 106%（单核跑满，95 分位 109%）、RSS 峰值 190MB；数据库 13.9MB（约 7KB/条）；报告详情接口 12ms、用例表第一页 20ms；Fake 侧观测到的最大并发只有 10（模型调用只占每条用例耗时的很小一部分）。按线性外推 1 万用例约 16 分钟（未实测；在 100 / 300 / 500 / 600 / 2000 用例下吞吐都稳定在 9~13 条/秒，没有随规模变差）。
瓶颈：吞吐与并发数、模型延迟、流式增量大小、事件落库间隔（50ms → 1000ms 只快约 9%）、`scheduler.workers` 都无关，是**服务进程单个事件循环的 CPU**。计数显示每条用例约 75 条 SQL（12 次写事务、11 次读事务，其中 sessions 5 次、eval_runs 4 次、eval_items 4 次、turns 4 次、agents 3 次、versions 3 次重复读取），每条 SQL 经 SQLAlchemy ORM + aiosqlite 线程往返，约 100ms 的事件循环时间/条。只有模型延迟高于约 6.4 秒（并发 64 ÷ 10 条/秒）时，并发数才会成为瓶颈；用快模型（<1s）做大规模评测时，平台开销占主导。
没有做优化：试过的低成本手段（调整 workers、事件刷新间隔）收益 <10%；真正有效的做法是合并写事务（会话创建与 Turn 收尾、评分落库）、缓存不可变的版本 / agent / 用例读取，改动落在 SessionService / EvalService 核心路径上，风险与改动面都超出「明显、低风险」，留在 BACKLOG。顺带观察到：`tiktoken` 词表首次使用时会联网下载，离线环境会在第一次估算 token 时在事件循环里同步尝试联网，失败后才退化为启发式估算（没有测过它具体阻塞多久）。

## 部署 — Docker 与 `server.allow_remote_bootstrap`

新增 `Dockerfile`（Node 构建前端 → Python 3.12 slim 安装 backend，非 root 用户，数据目录 `/data`）和 `docker-compose.yml`（挂载宿主机 `~/.evalp`，端口只映射到 `127.0.0.1:7860`）。
`/auth/bootstrap` 原本只允许回环地址，Docker 里浏览器请求来自网关地址会被拒绝，因此新增配置 `server.allow_remote_bootstrap`（默认 false，
环境变量 `EVALP_SERVER_ALLOW_REMOTE_BOOTSTRAP`），镜像里设为 true；安全性靠端口只映射到宿主机回环地址保证。

## 代码型 Spec — 新增 `snapshot`（版本快照）

详设 4.2 的代码型 Spec 没有这个字段。新增 `snapshot: {dir, files}`：`dir` 下的文件在 push 时上传为 `file` 资产，`files`（相对路径 → 资产引用）固化进版本并参与哈希，用于记录平台侧配置（如 HiAgent 导出）的每个版本，diff 逐文件显示文本差异；不参与运行。取舍：①规范化时 `snapshot` 为空就去掉，旧版本的 `spec_hash` 不变（偏离 4.4「补齐全部默认值」）；②diff 的 `TEXT_KINDS` 加入 `file`（二进制文件读不出文本时仍只标记变化）；③资产名带 agent 名和路径哈希，避免不同 agent 同名文件冲突；快照目录里被删除的文件不再被引用，但对应资产保留。

## 评测统计 — 按工具指标 `stats.tools`

详设 8.6 / 8.7 没有按工具的指标。新增 `stats.tools`（见 docs/api.md「stats」）和对比的 `summary.metrics.tools`。口径：每个已结束 Item 的 `tool.call` 与同 `call_id` 的 `tool.result` 配对；"每用例"指每个已结束的 Item（含重复）。报告的 `stats` 在评测结束时落库，所以旧评测没有 `tools`（对比接口现算，有事件就有）。

## 前端 — 助手消息中的图片 / 视频

`Markdown` 增加 remark 插件（`lib/remarkMedia.ts`，无新依赖）：markdown 图片、`<img src>`、`<video src>`、以 png/jpg/jpeg/webp/gif/mp4/webm/mov 结尾的裸 URL 渲染为图片（点击放大）/ 视频播放器；裸 URL 的原文保留在文字中，其他写法在媒体下方显示原始链接。取舍：裸 URL 允许带查询串（带签名的对象存储链接）；只识别上述 `<img>` / `<video>` 标签，其他原始 HTML 仍不渲染；人工标注页的「输出」是纯文本，原文不变，媒体列在文本下方（`MediaText`）。只做渲染，不下载、不代理，链接过期后图片会加载失败。

## 资产 — 新增 5 个类型与快照入库规则 `snapshot.map`（迁移 0004）

详设 3.3 / 5.1 的资产类型只有 5 种。为让 agent 快照里的配置（HiAgent 导出）按含义入库，新增 `kb_config`（知识库配置）、`skill`、`mcp`（MCP 插件）、
`database`（数据库）、`app_config`（应用配置）：内容都是 UTF-8 文本（JSON / Markdown / YAML），只做存储与 diff；`assets.kind` 的 CHECK 约束放宽（迁移 0004，只改约束）。
**没有复用 `knowledge`**：它的校验和 `knowledge_search` 对 JSON 文本不会报错，但 JSON 配置会被当作可检索文本切块，并出现在配置型 agent 的知识库选择器里、可被注入提示词，语义不对。
`SnapshotSpec` 新增 `map: [{glob, kind, name}]`（客户端 push 时按顺序取第一条匹配的规则，未命中仍存为 `file` 资产）；`snapshot.files` 的引用不再限定 `file` 类型；
`map` 为空时规范化结果里不出现，旧版本哈希不变。版本 diff 对 `snapshot.files` 按 `类型/名称` 匹配（路径 `snapshot.files[skill/crawl-engine]`，不再是文件路径），
`asset_changed` 增加 `asset: {kind, name}`；diff 的 `TEXT_KINDS` 改为 `NON_TEXT_KINDS = (dataset,)`（除数据集外都按文本比较）。
只读标记：快照入库的修订在 `asset_revisions.meta.origin = "snapshot"`（`workspace/push` 的 `files[].origin` 写入），只有前端据此隐藏编辑入口，后端不拦截。
新增接口 `GET /versions/{ref}/assets`（版本绑定的资产及其最近一次变化所在版本）；Agent 详情页新增「资产」标签并成为默认标签。

## 发布规范与资产来源身份 — agents.conventions、assets.source_id 等（迁移 0005）

背景：发布和存资产的入口有 CLI、MCP、网页、HTTP API，常由 AI 编码助手操作，会出现资产名难看且与 HiAgent 原 skill 对不上、同一 skill 改名又存成新资产、版本标签随意。详设 3.3 / 5 / 10 没有对应机制，新增（迁移 0005，只加列和约束，降级删除）：

- **`agents.conventions`**（JSON，默认 `{}`）：`tag_from_param` / `require_notes` / `require_source_id` / `snapshot_readonly`，含义见 docs/api.md §2「发布规范」与 docs/hiagent-接入指南.md。
  规范**按 agent 配置存在服务端**（不放 `agent.yaml`，发布方无法自己删掉绕过），只能经 `PATCH /agents/{ref}`（整体替换）、网页 agent 设置的「规范」标签或 `evalp agent conventions show|set` 修改；
  由服务端在发布（`DraftService.publish`）、工作区推送（`WorkspaceService.push`）和资产写入（`AssetService.ensure_writable`）处统一校验（`services/conventions.py`），所以对所有入口一致。
  新增错误码 `CONVENTION_VIOLATION`（400；标签重复、写入只读快照资产为 409），`message` 为中文说明，`details.violations` 为结构化列表；不进入详设 11.2 的 `ERROR_CLASSES`（同 `CONFLICT` 等通用码）。
  取舍：`snapshot_readonly` 是 agent 级配置而资产是全局的，所以“资产属于哪个 agent”按引用判断——最新修订 `origin=snapshot` 且被开启该规范的 agent 引用（版本或草稿）；
  `tag_from_param` 只约束发布，事后手动 `POST /versions/{ref}/tags` 补充别名标签不受限；内容相同的重复发布（返回已有版本）且标签已指向该版本不算重复。
- **发布请求支持 `tag`**（`PublishIn.tag`）：标签与创建版本在同一事务内完成。`evalp publish --tag` 与 MCP `publish_version` 改为走这个参数，不再发布后另调打标签接口；网页发布对话框同理。
- **`assets.source_id`**（可空，`(kind, source_id)` 唯一）、**`assets.display_name`**（来源平台上的原始名称，可含中文）、**`assets.meta`**（JSON，目前只有改名后保留的旧名 `former_names`）。
  `SnapshotRule` 新增可选 `id`，`name` / `id` 以 `$.` 开头时从 JSON 文件内容按点路径取值；`id` 为空时不出现在规范化结果里，旧快照版本的 `spec_hash` 不变。
  推送带 `source_id` 时按 `(kind, source_id)` 找资产，名字不同则**原地改名**（`assets.name` 更新，资产 id 与全部修订不变，旧名追加到 `meta.former_names`），不是新建后迁移；
  旧名在 `lookup_revision` 里仍可解析（现用名优先），所以回滚到旧版本不会因改名失败。新名字被另一个资产占用时 409 `ASSET_NAME_CONFLICT`，不合并。
  版本 diff 的改名识别：固化引用里只有资产名，所以 `VersionService.diff` 用右侧新出现的资产的 `former_names` 对照左侧消失的名字，得到 `renames` 传给 `diff_specs`；
  左侧的旧名先换成新名（带 `renamed_from`）再按身份匹配，输出 `asset_changed`，`asset.renamed_from` 为旧名（内容没变也输出）。
- MCP 新增 `get_conventions`（共 20 个工具），MCP 服务说明写明“发布、推送前先调用 get_conventions”。

## 适配器统一接入 — 接入修订与运行快照（迁移 0006）

按已确认的适配器接入方案，新增平台维护的适配器注册表，首个实现为 `hiagent@1.0.0`。
创建 Agent 和编辑草稿时可配置 `adapter: {id, version, config, credential_ref}`；
代码型新增 `transport: adapter`。没有 adapter 的旧 Spec 在规范化时删除空字段，保留历史哈希。

- 已发布业务版本保持不可变。`adapter_revisions` 另存接入覆盖前后配置、指纹、原因及递增修订。
  单个覆盖通过预期修订防止并发覆盖；批量覆盖逐项事务并返回失败原因。
  恢复历史接入追加修订，不删除旧修订。新建草稿继承该版本当前有效接入。
- `sessions.adapter_snapshot` 在创建会话时固定，后续轮读取该快照；上游会话定位也持久保存在快照内。
  `eval_runs.adapter_snapshot` 在任务创建时固定，执行时传给会话；缓存键包含覆盖接入的指纹。
  迁移把旧会话和旧任务固定为业务 Spec 原有接入，不根据后来覆盖倒推。
- `adapter_credentials` 仅保存不可变引用和名称，密钥正文复用平台 SecretStore。
  凭据更新须创建新引用，避免改变历史会话实际凭据。连接检查只检查配置和凭据可读取性，
  不声称上游认证已验证，也不发起 LLM。
- HiAgent 的发布 API 在运行层直接执行，用户不需要启动独立 HTTP 桥接进程。
  SSE 保留真实消息、工具调用身份，原始帧脱敏保存。思考阶段先作为上游输出阶段记录，
  不将阶段数冒充模型调用数；Trace 只按当前消息、应用、版本和 Span ID 补齐真实调用。
  无法证明工具父级时保持未知，不按同名、文本或参数相似度推断。
- 统一事件新增持久化 `llm.reasoning`、`metrics`、`source.raw`。
  `llm.delta` 仍只实时推送，正文最终随回复或 Trace 保存。
  Runner 按调用身份更新累计值，整轮用量和调用明细只取一个范围；
  未提供 Token 保持缺失。查询、传输、上游整轮、LLM 累计和工具累计各自记录。
  执行成功与指标完整性分离；断流未收到终态记录 `UPSTREAM_RESULT_UNKNOWN`，不自动重新提交。
- UI 复用创建、草稿、版本列表和会话页；支持批量检查、显式覆盖、历史恢复、思考与指标来源。
  REST 与 MCP 调用同一服务，新增注册表、连接检查、凭据、接入查询、批量覆盖与恢复工具。

现有业务桥接中的严格配置门禁和业务 JSON 消费属于业务运行层；通用适配器不移植这些特定业务逻辑。
新增可选 `config.business_bridge`：通过原 HTTP 协议保留业务参数、历史和输出处理，并在运行前核对固定
`spec_hash`。兼容模式仍需封存桥接进程；直接发布 API 模式不受此依赖。MCP `get_version` 提供完整
版本规范与资产修订读回，用于迁移前后核对。

兼容运行器仍读取受保护本机凭据文件，
尚未改为由平台 SecretStore 注入业务运行器。

## 适配器统一接入 — 对真实 HiAgent 联调后的修正

对上文「适配器统一接入」的修订，针对接入真实 HiAgent 后出现的问题：

- **多段输出**：`PubAgentJump` 会产生多个 `message_output_start`，最终消息按顺序拼接全部正文段（原先只留最后一段），与流式显示一致。
- **Trace 逐 span 处理**：只有 TraceID 与 message_id 必须一致；应用 / 版本写法不同仍展示，在 `llm.request` / `llm.response` 的 `upstream.identity_mismatch` 里标注差异。
  单个 span 不合格（ID 缺失 / 重复、message_id 不符、时间无效）只跳过该 span，原因进入 `metrics.trace_skipped`。
  JSON 里的 `null` 一律当缺失处理。`llm.request` 带上从 span 的 `input` / `prompt` / `messages` 解码出的输入
  （消息数组原样保留，纯文本作为一条 user 消息）。
  明细 token 之和与整轮不等时不丢弃明细：整轮以 SSE 为准，差异写入 `metrics.token_detail_mismatch`，观测状态为 `partial`。
- **Trace 采集失败不影响本轮成败**：只有「Trace 尚未生成 / 尚未完整」、网络错误与上游 5xx / 429 才在观测窗口内重试；确定性情况
  （鉴权失败、无模型调用、解析失败等）不重试。拿不到 Trace 时发 `metrics.trace_status=unavailable` 与 `trace_note`（原因），
  前端把 LLM 调用数显示为「未取得」并在悬停给出原因，不再静默隐藏。`trace_status` 取值 `complete | partial | unavailable`。
- **本轮用时口径**：`TurnResult.latency_ms` 在成功轮次算到收到最终回复（`message.assistant`）为止，其后适配器的补查不计入；
  失败 / 超时 / 取消轮次仍算到结束。这是通用规则，不含 HiAgent 专用逻辑。Trace 补齐耗时单独记为 `metrics.trace_fetch_ms`
  （取代 `adapter_query_ms`，旧事件里的旧字段不再被前端读取）。会话页与 Trace 面板显示「本地用时」与「HiAgent 远端用时」（`upstream_run_ms`），
  悬停说明 Trace 补齐不计入；等待补查时轮次计时停在最终回复到达的时刻。
- **工具调用去重键**：`(step_id, call_id)`。提供方没给 id 时 LLM 客户端在每一步内使用 `call_{idx}`，仅按 call_id 去重会让不同步骤撞号少计。
- **锚定重放与直接 HiAgent 接入不兼容**：目标版本绑定了直接 HiAgent 适配器（没有 `business_bridge`）时，锚定重放返回 400
  `ANCHORED_REPLAY_UNSUPPORTED`；自由重放不变。
- **业务桥构造共用**：`healthcheck()` 与 `run_turn()` 共用 `business_bridge()` 与 `credential()`；桥接检查按 `spec_hash` 找到被固定的版本，带上该版本 spec 的请求头。
- **会话页适配器标签**：统一为「HiAgent 发布版本 N · 接入修订 R」，悬停显示该修订的来源与说明（来自接入历史）。

## 轮间中间件 — 保存实际输入与固定产物（迁移 0007）

按用户确认的实施范围，普通会话新增按轮显式启用的 `json_artifact@1.0.0`。
详细设计原先只保存 `turns.input`；现在增加可空 JSONText 字段 `effective_input` 与
`middleware_snapshot`，旧轮次保持 NULL，不改变业务版本或资产哈希。

- Runner 增加可选输入准备钩子，与 Adapter 共用取消和总超时预算。中间件轮次提前发布唯一
  `turn.start`（原始输入），Adapter 的重复起始事件被忽略；原有无中间件事件行为保持不变。
- 中间件使用 `span.start/end`，类别为 `middleware`，独立记录 `middleware_ms`。
  根 Span 与 `GET /turns/{id}` 可读取实际输入。大起始事件保留小字段 `has_middleware`，
  前端据此按需读取轮次详情，Trace 正确显示处理失败。
- 解析并组装成功后，在同一数据库事务内保存实际输入和产物 Blob 独立引用，再交给 Adapter。
  保存失败不调用 Agent。失败、取消与超时记录处理终态，失败轮次不进入历史；成功历史使用实际输入。
  产物读取权限与现有 Blob 接口统一，会话 GC 释放轮次与事件各自的引用。
- 默认来源是紧邻上一轮，不自动跳过失败。候选 ID 以来源和原签名 URL 固定。
  新选择的 `expected_previous_turn_id` 检测查询后的来源变化；失败重试可保留显式早先来源。
  多候选需要选择，两个 JSON Pointer 分别选回复链接和产物字段，不允许直接传任意下载 URL。
- 平台 `artifacts` 配置精确域名白名单、1 MiB 下载、64 KiB 实际输入、15 秒读取上限。
  空白名单禁止读取；校验每个重定向，不转发 Agent/环境代理凭据或响应 Cookie。
  首期没有额外产物 SecretStore 凭据选项，也不静默截断内容。
- 前端按轮选择、候选查询、停止、错误与恢复指令/配置，成功实际输入折叠展示。
  发送配置不自动继承到下一轮；读取失败可显式恢复已有草稿，刷新后也可从保存的轮次恢复。
- 配置型、HTTP、子进程和 HiAgent 直接接入沿用 `Message` 接口，直接 HiAgent 使用组合后的 `Query`，
  本地历史不重复发送给上游。已有 `business_bridge` 业务 JSON 消费尚未完成兼容验收，首期明确禁用。
- 首期不开放评测配置和中间件重放。重放所选轮次或必要锚定历史包含中间件时明确拒绝，
  不丢失输入语义；历史与只读对比保持可用。

验证使用 Fake 模型、受控 SDK Agent 与模拟产物/HiAgent HTTP 响应，不调用真实模型。

## 适配器接入改为全平台生产 / 测试两套（迁移 0008）

取代上文「适配器统一接入」中按版本绑定、按版本修订的做法：

- 新增 `adapter_environments`（`production` / `test`，当前存档号）与 `adapter_environment_revisions`（每次变化一个存档：配置、说明、来源 edit|push|rollback|migration、来源存档 `origin`）；
  删除 `adapter_revisions`。`transport: adapter` 的版本运行时使用环境配置，新版本无需绑定。
- Spec 的 `adapter` 字段取消：`transport: adapter` 不再要求它，草稿校验遇到会报错，历史版本里的残留值运行时忽略。`to-draft` 去掉该字段。
- 默认用生产；对话 / 评测 / 重放 / 双栏对比可选 `environment=test`。测试未配置或与生产 fingerprint 相同时落到生产，快照记 `requested_environment`。
- `sessions` / `eval_runs.adapter_snapshot` 沿用，内容改为 `{environment, revision(存档号), binding, fingerprint, reason}`；`EvalRun` 响应新增 `adapter_snapshot`。
  非适配器版本的快照为 NULL（原先是 `{revision:0, binding:null}`）。旧运行的快照不改。评测缓存键有快照时一律带 fingerprint。
- 迁移：原修订（有配置的）按 `created_at` 从旧到新依次编为生产存档 #1、#2…，最新的一条号码最大并且是当前生效的存档（来源「迁移」，说明写明版本与修订号）；
  无修订时取最新带 `spec.adapter` 的版本作为 #1。「撤销覆盖」修订（binding 为空）不进存档。测试初始为空。降级把来源为迁移的存档还原成原版本修订，其余存档丢弃。
- 删除 `/versions/{ref}/adapter-binding*`、`/adapters/bindings/batch`、前端版本绑定对话框；MCP 的 `get_adapter_binding` / `update_adapter_bindings` /
  `rollback_adapter_binding` 换成 `get_adapter_environments` / `update_test_adapter` / `push_adapter_to_production` / `rollback_production_adapter`，
  `chat` / `run_eval` / `replay_session` 与 CLI `chat` / `eval run` / `replay` 增加环境选项。
- `config.business_bridge` 绑定某个固定版本，不适用于全平台环境配置：环境编辑拒绝它；旧会话快照里的桥接仍按原方式运行。

## 版本里程碑与归档（迁移 0009）

- `versions` 新增 `milestone`（布尔，默认 0）、`milestone_title`、`archived_into`（自引用外键，指向里程碑版本）。归档只是展示分组：
  解析版本引用（`vN` / 标签 / `latest`）、会话、评测、diff、发布规范、`spec_hash` 去重都不看这三列。
- 新接口 `POST|DELETE /versions/{ref}/milestone`、`POST /versions/{ref}/unarchive`；版本列表新增可选参数 `archived`（缺省返回全部），条目新增
  `milestone` / `milestone_title` / `archived_into` / `archived_count`。`unarchive` 对里程碑调用 = 其下全部移出归档（未单设“全部”接口）。
- 前端版本页默认只列里程碑与未归档版本，各处选版本的下拉 / 勾选默认同样隐藏已归档（已选中的版本始终保留），可“包括已归档”。Agent 详情页版本列表一次取 200 条以便把归档分组。
- CLI `evalp versions` 默认隐藏已归档（`--all` 显示），新增 `evalp milestone <版本> [--title] [--remove]`；MCP `list_versions` 增加 `include_archived`，新增 `set_milestone`。
  取消阶段性成果在 Web UI、CLI `--remove` 和 API 提供；MCP 移出归档工具见文末「MCP — 移出归档工具」。

## HiAgent 指标以远端为主，Trace 后台补齐

- 内置 HiAgent 适配器不再在 `run_turn` 里等 Trace：`message_end` 后立即 `message.assistant` + `turn.end`；Trace 由会话服务在后台消费 `RunContext.late_observe`（适配器设置），补齐事件以原 `turn_id` 追加到事件流。
  这违背了「每轮事件以 `turn.end` 结尾」的约定，只对远端为主的轮次成立；补齐期间用 `hold_stream` 保持 SSE，完成后才发 `idle`。
- `turns.usage.trace_status` 取 `pending | complete | partial | unavailable`；服务重启时遗留的 `pending` 启动恢复标为 `unavailable`（补写一条 `metrics` 事件）。
- 规范字段改写为远端值：`latency_ms` = Trace 运行时长（补齐前 / 未取得为 NULL，不用本地值顶替），`ttft_ms` 恒 NULL，成本不适用；本地测量留在 `usage.local_*` 等诊断字段，界面与统计都不用。
- 评测：用例各轮执行完后若还有 Trace 在补齐，作业立即结束（释放并发名额），由内存里的等待任务在补齐后重新入队评分；进程在等待期间退出时，启动对账把停在 `scoring` 且没有作业的 Item 重新入队。
  取舍：等待任务不持久化，靠启动对账兜底；补齐后的评分作业仍占用一个并发名额（只在评分期间）。
- 评测汇总新增 `remote`、`latency_missing`；`tools` 按工具耗时仍取 `tool.result`（Trace 的覆盖 SSE 的）。
- 取消了前端旧的 `actual_upstream_trace_timestamps` 日志口径与「本地用时 / SSE接收 / Trace补齐 / 本地首正文」的展示。
- 迁移 0010 把历史数据回填为远端口径：`usage.upstream_run_ms` 存在的轮次 `latency_ms` 改为它、`ttft_ms` 置空；`adapter_snapshot.binding.id == "hiagent"`（非业务桥接）但没有远端用时的轮次置空并标 `unavailable`（“历史数据未取得 Trace”）；
  原本地值移入 `usage.local_latency_ms` / `local_ttft_ms`。受影响的评测用例按新规则重算，受影响评测的 `stats` 带 `needs_recompute`，下次启动对账时重算并清除；降级还原本地值（评测统计不回退）。
- trace 评估器的 `max_latency_ms` / `max_tokens` / `max_steps` 依赖的远端指标未取得（用时为空、HiAgent 未返回 token、Trace 不可用）时，评分记为出错（“…未取得，无法核对”），不判未通过。

## 会话页 — 默认折叠与展开时保持位置

按用户要求，会话页的轮次默认折叠，异步回放到达的轮次也遵循这一默认值；标题、输入摘要、状态和指标仍可见。
`ChatPane.defaultCollapsed` 控制默认值，手动开合按轮次保存在内存中，后续事件不会覆盖用户的选择。

手动开合轮次、工具卡片及批量展开时暂停自动贴底，并禁用浏览器的滚动锚定，避免展开、虚拟高度修正或媒体加载把视野推到末尾。
单轮开合保留其他轮次的高度缓存；批量开合重新测量后恢复当前可见轮次及其相对位置。
Trace 主动切换轮次仍会展开目标并滚到其顶部，用户滚回底部后仍可继续自动跟随新内容。

## MCP — 移出归档工具

按用户要求新增 `unarchive_version(version, agent?)`，复用 `POST /versions/{ref}/unarchive` 和已有版本引用解析。
普通归档版本只移出自身；指定阶段性成果时移出其下全部版本，并保留阶段性成果与阶段名。
未归档的普通版本、无效引用沿用 API 的中文错误并返回 MCP `isError`，版本内容、标签、会话与评测数据不变。
无需新增迁移或改变归档规则；取消阶段性成果仍使用 Web UI / CLI / API。

## 接入迁移 — 历史版本与有效接入分离

历史版本迁入统一适配器时，直接改写旧 Spec 会破坏内容 hash 与资产历史；
0013 新增 `version_adapter_routes` 保存有效平台和 major，`adapter_binding_migrations` 保存迁移审计。
版本详情与列表新增 `runtime_binding`，原 Spec、资产引用、输出、评分与评测缓存键保持不变。
会话、评测与配置存档统一为 `adapter + major`，移除 `business_bridge`，原值存入独立审计。
旧 HTTP 草稿只迁接入字段并增加 revision；从迁移版本创建草稿同样沿用原生接入。

旧版本依赖录制数据或桥内业务补丁，仅有应用／发布名称不足以证明原生入口运行的是该历史内容。
迁移后的历史版本与草稿标记需要核实原生部署，执行返回 `NATIVE_DEPLOYMENT_REQUIRED`，
避免静默使用当前生产内容。读取与按原消息 ID 重查 Trace 可继续，多个候选消息 ID 时拒绝猜测。
旧桥配置存档标为停用，不能回滚为当前环境。0013 存在迁移审计时拒绝降级丢弃数据。
新增 MCP `migrate_adapter_bindings`（默认干跑）与 `get_adapter_binding_migration`；
接口为 `POST /adapters/binding-migrations`、`GET /adapters/binding-migrations/{id}`。

## Trace 账号管理与自动重登（0014）

用户授权按讨论方案实现。0014 新增 `platform_accounts` 与 `platform_account_sessions`，
密码和完整 Cookie 属性只存 SecretStore 的加密正文，数据库保存引用、状态、配置修订及不可变登录态修订。
账号身份固定为平台、站点、租户、用户名；名称／密码／启停通过带 expected_revision 的更新接口修改。
密码留空保留原值，变更密码使旧登录态不再使用，停用保留所有历史。
存在账号数据时迁移拒绝降级丢弃；原凭据、环境存档、版本和会话快照不改写。

运行时新增 CredentialsManager：按账号互斥、定期探活、到期提前检查、认证失败后确认失效再登录，
最多重放一次只读 Observe 查询。协议独立在 runtime/hiagent_auth.py，参考 hiagentctl 的
checkLogin/GetCaptcha/AES 登录与登录后回读；OCR 懒加载，最多三次验证码尝试，不启动 CLI、不写验证码文件。
网络失败冷却一分钟；密码错误或额外验证停止自动重试，用户可修改密码或手动补充已登录 Cookie／CSRF。
后台任务随应用生命周期启动和停止，取消释放锁。新增 ddddocr 1.6.1 及其运行依赖。

HiAgent observe_account_ref 优先于旧 observe_headers，要求站点匹配；首次 Trace、旧轮次重查和认证检查
共用管理器。trace_auth 记录实际账号与登录态修订，重查审计同步保存；重查失败仍保留已取得指标。
当前配置移除账号时，重查不会继续带入旧快照中的账号引用。发布 API Key 保持独立，不自动轮换。
设置页新增账号创建／编辑／检查／重登／停用、人工登录态核验及修订历史，密码均以隐藏输入呈现。


## Skill 正负面案例收集与 MCP 闭环优化（0016）

新增 `skill_cases`（ID 前缀 `skc`）与 `skill_case_verifications`（ID 前缀 `skv`）两张表及 Alembic 迁移 `0016`，
用于为 `Asset(kind='skill')` 收集正面 / 负面案例并记录跨修订验证流水（不修改既有表结构；只读快照 Skill 同样支持收集案例与验证）。
修订可见性规则：查看修订 `rev` 时默认可见条件为 `archived=0 AND created_at_rev <= rev AND (pinned=1 OR resolved_at_rev IS NULL OR rev <= resolved_at_rev)`，
即在测试通过的当版可验收可见，从后续修订（`rev > resolved_at_rev`）起默认不可见；勾选常驻回归（`pinned=1`）或重新打开（reopen）后继续可见。
验证支持双模式：`mode='eval'` 自动将案例转为评测数据集并触发 `EvalRun`，评测终态通过 `EvalService` 钩子自动幂等回写验证流水与 `resolved_at_rev`；
`mode='report'` 支持通过 MCP / Web UI 直接上报验证结果。
新增 `/api/v1/assets/{id}/cases`、`/api/v1/assets/{id}/cases/verify`、`/api/v1/assets/{id}/skill-files` 及 `/api/v1/skill-cases/{id}` 系列接口，
并在 MCP Server 中新增 `list_skill_cases`、`get_skill_content`、`add_skill_case`、`update_skill_files`、`verify_skill_cases`、`reopen_skill_case` 6 个工具。
