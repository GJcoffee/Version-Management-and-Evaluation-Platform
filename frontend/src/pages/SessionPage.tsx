import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { BookmarkPlus, ChevronLeft, ChevronRight, PanelRightClose, PanelRightOpen, Variable, WifiOff } from 'lucide-react'
import { ApiError } from '@/api/client'
import { sessionKeys, useCancelTurn, useRefreshTrace, useRenameSession, useSendTurn, useSession, useTurn } from '@/api/queries/sessions'
import type { MiddlewareSelection } from '@/api/types'
import { useAdapters } from '@/api/queries/adapters'
import type { TraceRefreshOptions } from '@/api/queries/sessions'
import { TraceRefreshDialog } from '@/components/session/TraceRefreshDialog'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { LoadingBlock } from '@/components/ui/Spinner'
import { SessionCompareActions } from '@/components/compare/SessionCompareActions'
import { SkillCaseCollectDialog } from '@/components/SkillCaseCollectDialog'
import {
  AdapterBadge,
  ChatPane,
  EditableTitle,
  MessageInput,
  TraceViewer,
  sessionSpanMs,
  totalMetrics,
  turnInputSummary,
  turnTiming,
  useSessionStream,
  type ChatPaneHandle,
} from '@/components/session'
import { cn } from '@/lib/cn'
import { exactSeconds } from '@/components/session/upstreamTiming'
import { formatCost, formatDuration, formatTokens } from '@/lib/format'
import { safeGet, safeSet } from '@/lib/safeStorage'
import { useIsNarrow } from '@/lib/useMediaQuery'
import { toast } from '@/stores/toast'
import { MODE_LABEL, sessionTitle, versionLabel } from './session/sessionUtils'
import { SessionStatusBadge } from './session/SessionList'

const TRACE_KEY = 'evalp.session.trace-open'
const TRACE_WIDE_KEY = 'evalp.session.trace-wide'

/**
 * 会话页：左侧是对话（ChatPane + MessageInput），右侧是可收起的 Trace。
 * 对话内容完全来自 SSE（先回放历史，再接实时），所以从历史打开与实时查看走同一条路径。
 */
export default function SessionPage() {
  const { id } = useParams()
  const detail = useSession(id, '')
  if (detail.isLoading) return <LoadingBlock label="加载会话…" className="py-24" />
  if (detail.error || !detail.data) {
    const notFound = detail.error instanceof ApiError && detail.error.status === 404
    return (
      <div className="p-6 text-sm text-danger">
        {notFound ? '会话不存在' : `无法加载会话：${detail.error instanceof ApiError ? detail.error.message : '未知错误'}`}
        <Link to="/agents" className="ml-3 text-primary underline">
          返回 Agents
        </Link>
      </div>
    )
  }
  return <SessionView key={id} sessionId={id!} />
}

function SessionView({ sessionId }: { sessionId: string }) {
  const qc = useQueryClient()
  const detail = useSession(sessionId, '')
  const session = detail.data!.session
  const stream = useSessionStream(sessionId)
  const sendTurn = useSendTurn(sessionId)
  const cancel = useCancelTurn()
  const refreshTrace = useRefreshTrace()
  const rename = useRenameSession(sessionId)
  const onRename = async (title: string) => {
    try {
      await rename.mutateAsync(title)
    } catch (e) {
      toast.error('修改标题失败', { description: e instanceof ApiError ? e.message : undefined })
      throw e
    }
  }

  // 刚发出的轮次：POST 返回到 SSE 送来 turn.start 之间的空档里，也要显示为运行中
  const [awaitingTurnId, setAwaitingTurnId] = useState<string | null>(null)
  const awaitingTurn = awaitingTurnId ? stream.turns.find((t) => t.id === awaitingTurnId) : undefined
  useEffect(() => {
    if (!awaitingTurnId) return
    if (awaitingTurn?.ended) setAwaitingTurnId(null)
  }, [awaitingTurnId, awaitingTurn?.ended])
  useEffect(() => {
    if (!awaitingTurnId || awaitingTurn) return
    const t = setTimeout(() => setAwaitingTurnId(null), 15_000) // 事件始终没到：不要一直卡在运行中
    return () => clearTimeout(t)
  }, [awaitingTurnId, awaitingTurn])

  const running = stream.running || (awaitingTurnId !== null && !awaitingTurn?.ended)
  const runningTurnId = stream.runningTurn?.id ?? awaitingTurnId

  // 轮次结束后刷新会话信息（标题、累计指标、状态）
  // 远端指标（Trace）补齐完成后也要刷新：会话累计的 token / 调用次数此时才完整
  const endedCount = stream.turns.filter((t) => t.ended).length
  const syncedCount = stream.turns.filter((t) => t.trace && t.trace.status !== 'pending').length
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: sessionKeys.session(sessionId) })
    void qc.invalidateQueries({ queryKey: [...sessionKeys.all, 'list'] })
  }, [endedCount, syncedCount, qc, sessionId])

  // Trace：默认显示最新一轮；点击某一轮后固定到那一轮，发送新消息后重新跟随
  const [pinnedTurnId, setPinnedTurnId] = useState<string | null>(null)
  const [selectedStep, setSelectedStep] = useState<string | null>(null)
  const lastTurn = stream.turns[stream.turns.length - 1]
  const traceTurn = stream.turns.find((t) => t.id === pinnedTurnId) ?? lastTurn
  const traceTurnIndex = traceTurn ? stream.turns.indexOf(traceTurn) + 1 : 0
  const [refreshDialogOpen, setRefreshDialogOpen] = useState(false)
  const [collectOpen, setCollectOpen] = useState(false)
  const traceRecord = useTurn(traceTurn?.id, !!traceTurn?.ended)
  const adapterDefinitions = useAdapters()
  const rawBinding = session.adapter_snapshot?.binding
  const platform = rawBinding ? ('adapter' in rawBinding ? rawBinding.adapter : rawBinding.id) : undefined
  const traceAdapter = adapterDefinitions.data?.find((item) => item.adapter === platform)
  const hasMessageId = !!traceRecord.data?.usage.upstream_message_id || !!traceTurn?.events.some((event) => {
    if (event.type !== 'metrics') return false
    return !!(event.payload.upstream as Record<string, unknown> | undefined)?.message_id
  })
  const refreshUnavailableReason = !platform ? undefined : running ? '会话结束后可重新获取 Trace'
    : !hasMessageId ? '本轮没有上游消息 ID，无法重查 Trace'
      : traceAdapter && !traceAdapter.capabilities.includes('refresh_trace') ? '该平台不支持重查 Trace' : undefined
  const canRefresh = !!platform && !!traceAdapter?.capabilities.includes('refresh_trace') && hasMessageId && !running

  // 窄屏（≤800px）：Trace 改为从底部弹出的抽屉，默认收起，开合状态不写入偏好（偏好只属于宽屏的侧栏）
  const narrow = useIsNarrow()
  const [sideOpen, setSideOpen] = useState(() => safeGet(TRACE_KEY) !== '0')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const traceOpen = narrow ? drawerOpen : sideOpen
  const [wide, setWideState] = useState(() => safeGet(TRACE_WIDE_KEY) === '1')
  const setTraceOpen = (v: boolean) => {
    if (narrow) {
      setDrawerOpen(v)
      return
    }
    setSideOpen(v)
    safeSet(TRACE_KEY, v ? '1' : '0')
  }
  const setWide = (v: boolean) => {
    setWideState(v)
    safeSet(TRACE_WIDE_KEY, v ? '1' : '0')
  }

  const selectTurn = useCallback((turnId: string) => {
    setPinnedTurnId(turnId)
    setSelectedStep(null)
  }, [])

  // 从 Trace 面板切换轮次：对话区跟着滚到那一轮（已折叠则先展开）；在对话区点「查看 Trace」不滚动
  const chatRef = useRef<ChatPaneHandle>(null)
  const switchTraceTurn = (turnId: string) => {
    selectTurn(turnId)
    chatRef.current!.scrollToTurn(turnId)
  }

  const [middlewareAttemptId, setMiddlewareAttemptId] = useState<string>()
  const attempt = useTurn(middlewareAttemptId)
  const failedFromHistory = useTurn(lastTurn?.id, !!lastTurn?.ended && !!lastTurn?.middlewareSnapshot)
  const restoreTurn = [attempt.data, failedFromHistory.data].find((turn) =>
    turn && turn.status !== 'running' && !turn.effective_input && turn.middleware_snapshot)

  const onSend = async (text: string, opts: { variables?: Record<string, string>; middlewares?: MiddlewareSelection[] }) => {
    try {
      const r = await sendTurn.mutateAsync({ input: text, variables: opts.variables, middlewares: opts.middlewares })
      setMiddlewareAttemptId(opts.middlewares?.length ? r.turn_id : undefined)
      setPinnedTurnId(null)
      setSelectedStep(null)
      setAwaitingTurnId(r.turn_id)
      stream.reopen() // 连接在上一轮 idle 后已关闭，从已收到的最大 seq 继续订阅
    } catch (e) {
      if (e instanceof ApiError && e.code === 'SESSION_BUSY') toast.warning('会话正在执行上一轮，请稍候或先停止')
      else toast.error('发送失败', { description: e instanceof ApiError ? e.message : undefined })
      throw e
    }
  }

  const onStop = async () => {
    if (!runningTurnId) return
    try {
      await cancel.mutateAsync(runningTurnId)
    } catch (e) {
      toast.error('停止失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  const totals = useMemo(() => totalMetrics(stream.turns), [stream.turns])
  const hasTurns = stream.turns.length > 0
  // 回放期间用服务端累计值；有事件后用实时累计（运行中也在涨）
  const stats = session.stats
  const metrics = {
    turns: hasTurns ? stream.turns.length : (stats.turns ?? 0),
    tokens: hasTurns ? totals.totalTokens : (stats.prompt_tokens ?? 0) + (stats.completion_tokens ?? 0),
    cost: hasTurns ? totals.cost : (stats.cost ?? 0),
    llm: hasTurns ? totals.llmCalls : (stats.llm_calls ?? 0),
    tools: hasTurns ? totals.toolCalls : (stats.tool_calls ?? 0),
    // 会话统计里没有用时：回放期间不显示
    latencyMs: hasTurns ? totals.latencyMs : null,
  }
  const llmMissing = stream.turns.flatMap((turn, i) =>
    turn.trace?.status === 'unavailable' ? [`第 ${i + 1} 轮：${turn.trace.note ?? '未知原因'}`] : [])
  const spanMs = sessionSpanMs(stream.turns)
  const traceTiming = traceTurn ? turnTiming(traceTurn) : null
  const onRefreshTrace = async (options: TraceRefreshOptions) => {
    if (!traceTurn) return
    try {
      const turn = await refreshTrace.mutateAsync({ turnId: traceTurn.id, options })
      stream.reopen() // 补齐事件已落库：从最大 seq 继续订阅，指标条与会话累计随之更新
      if (turn.usage.trace_refresh?.result_status === 'unavailable' || turn.usage.trace_status === 'unavailable') {
        toast.warning('仍未取得远端 Trace', { description: turn.usage.trace_note })
      } else {
        toast.success(turn.usage.trace_status === 'complete' ? 'Trace 已获取完整' : 'Trace 已更新，部分明细仍缺失')
      }
      setRefreshDialogOpen(false)
    } catch (e) {
      toast.error('重新查询 Trace 失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }
  const varCount = Object.keys(session.variables ?? {}).length

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="session-page" data-running={running || undefined}>
      {/* 顶部：标题、绑定的 agent 版本、模式、累计指标 */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/80 bg-card/85 px-5 py-2.5 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2">
          <EditableTitle value={sessionTitle(session)} onSave={onRename} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Link
            to={`/agents/${session.agent_id}`}
            className="font-medium text-primary hover:underline"
            data-testid="agent-link"
          >
            {session.agent_name ?? session.agent_id}
          </Link>
          <Link
            to={`/agents/${session.agent_id}?tab=versions`}
            className="rounded-md border border-border/70 bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] transition-colors hover:bg-accent"
            title={`版本 ${session.version_id}`}
            data-testid="version-link"
          >
            {versionLabel(session)}
          </Link>
          <Badge variant="outline">{MODE_LABEL[session.mode]}</Badge>
          {session.adapter_snapshot?.binding && (
            <AdapterBadge snapshot={session.adapter_snapshot} />
          )}
          {session.replay_mode && <Badge variant="outline">{session.replay_mode === 'anchored' ? '锚定重放' : '自由重放'}</Badge>}
          <SessionStatusBadge status={running ? 'running' : session.status} />
          {varCount > 0 && (
            <Badge variant="secondary" title={JSON.stringify(session.variables)}>
              <Variable className="h-3 w-3" />
              变量 {varCount}
            </Badge>
          )}
          {session.source_session_id && (
            <Link to={`/sessions/${session.source_session_id}`} className="text-muted-foreground underline">
              来源会话
            </Link>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground" data-testid="session-metrics">
          <span title="轮数">{metrics.turns} 轮</span>
          <span title="累计 tokens">{formatTokens(metrics.tokens)} tokens</span>
          {totals.remote ? (
            <span
              title={totals.syncing ? 'HiAgent Trace 正在后台补齐，到达后自动刷新'
                : totals.missing ? `有轮次的 HiAgent 用时未取得：${llmMissing.join('；')}`
                : '各轮 HiAgent Trace 记录的运行时长（远端用时）之和'}
              data-testid="session-latency"
            >
              HiAgent 用时 {totals.syncing ? '同步中' : totals.missing ? '未取得' : (metrics.latencyMs === null ? '—' : exactSeconds(metrics.latencyMs))}
            </span>
          ) : (
            <span
              title={`各轮用时之和${spanMs === null ? '（进行中的轮次不计）' : `；首轮开始到末轮结束共 ${formatDuration(spanMs)}`}`}
              data-testid="session-latency"
            >
              总用时 {formatDuration(metrics.latencyMs)}
            </span>
          )}
          {!totals.remote && <span title="累计成本">{formatCost(metrics.cost)}</span>}
          <span
            title={llmMissing.length ? `Trace 未取得：${llmMissing.join('；')}` : 'LLM 调用 / 工具调用'}
            data-testid="session-calls"
          >
            {totals.syncing ? 'LLM 同步中' : `LLM ×${metrics.llm}`}
            {llmMissing.length > 0 && `（${llmMissing.length} 轮未取得）`} · 工具 ×{metrics.tools}
          </span>
          <SessionCompareActions session={session} />
          {traceTurn && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCollectOpen(true)}
              title="将当前选中轮次收集为 Skill 正/负面案例"
              data-testid="session-collect-case"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              收集案例
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => setTraceOpen(!traceOpen)}
            aria-pressed={traceOpen}
            data-testid="toggle-trace"
          >
            {traceOpen ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
            Trace
          </Button>
        </div>
      </div>

      {stream.status === 'reconnecting' && (
        <div role="status" className="flex items-center gap-2 border-b border-warning/40 bg-warning/10 px-4 py-1 text-xs text-warning">
          <WifiOff className="h-3.5 w-3.5" />
          实时连接中断，正在重连…
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        {/* 左：对话 */}
        <div className="flex min-w-0 flex-1 flex-col">
          <ChatPane
            ref={chatRef}
            className="flex-1"
            turns={stream.turns}
            sessionId={sessionId}
            loading={stream.loading}
            defaultCollapsed
            selectedTurnId={traceTurn?.id ?? null}
            onSelectTurn={selectTurn}
            onOpenTrace={(turnId) => {
              selectTurn(turnId)
              if (narrow) setTraceOpen(true)
            }}
            onSelectStep={(turnId, stepId) => {
              setPinnedTurnId(turnId)
              setSelectedStep(stepId)
              setTraceOpen(true)
            }}
          />
          <div className="shrink-0 border-t border-border/80 bg-background/95 px-4 py-3 backdrop-blur-sm">
            <MessageInput
              className="mx-auto max-w-3xl"
              running={running}
              stopping={cancel.isPending}
              onSend={onSend}
              onStop={onStop}
              restoreTurn={restoreTurn}
              autoFocus
            />
          </div>
        </div>

        {/* 右：Trace */}
        {traceOpen && (
          <aside
            className={cn(
              'flex min-h-0 flex-col bg-card',
              narrow
                ? 'absolute inset-x-0 bottom-0 z-20 h-[70%] border-t border-border shadow-elevated'
                : cn('shrink-0 border-l border-border/80', wide ? 'w-[min(60%,860px)]' : 'w-[min(42%,560px)]'),
            )}
            aria-label="Trace"
            data-testid="trace-panel"
            data-layout={narrow ? 'drawer' : 'side'}
          >
            <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/80 bg-muted/25 px-3.5 py-2">
              <span className="text-xs font-semibold">Trace</span>
              {traceTurn ? (
                <>
                  <span className="text-xs text-muted-foreground" data-testid="trace-turn">
                    第 {traceTurnIndex} / {stream.turns.length} 轮
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label="上一轮"
                    disabled={traceTurnIndex === 1}
                    onClick={() => switchTraceTurn(stream.turns[traceTurnIndex - 2].id)}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label="下一轮"
                    disabled={traceTurnIndex === stream.turns.length}
                    onClick={() => switchTraceTurn(stream.turns[traceTurnIndex].id)}
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                  <Select
                    aria-label="跳到指定轮次"
                    className="w-44"
                    value={traceTurn.id}
                    onChange={(e) => switchTraceTurn(e.target.value)}
                  >
                    {stream.turns.map((t, i) => (
                      <option key={t.id} value={t.id}>
                        {`第 ${i + 1} 轮 · ${turnInputSummary(t).slice(0, 16)}`}
                      </option>
                    ))}
                  </Select>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">暂无轮次</span>
              )}
              <div className="ml-auto flex items-center gap-1">
                {!narrow && (
                  <Button size="sm" variant="ghost" onClick={() => setWide(!wide)}>
                    {wide ? '收窄' : '加宽'}
                  </Button>
                )}
                <Button size="icon" variant="ghost" aria-label="收起 Trace" onClick={() => setTraceOpen(false)} className="h-7 w-7">
                  <PanelRightClose className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            {traceTurn ? (
              <TraceViewer
                key={traceTurn.id}
                className="flex-1"
                steps={traceTurn.steps}
                turnId={traceTurn.id}
                sessionId={sessionId}
                startedAt={traceTiming?.startedAt}
                endedAt={traceTiming?.endedAt}
                durationMs={traceTiming?.durationMs}
                trace={traceTurn.trace}
                onRefreshTrace={canRefresh ? () => setRefreshDialogOpen(true) : undefined}
                refreshUnavailableReason={refreshUnavailableReason}
                refreshingTrace={refreshTrace.isPending}
                running={!traceTurn.ended}
                selectedStepId={selectedStep}
                onSelectStep={setSelectedStep}
              />
            ) : (
              <p className="p-6 text-center text-xs text-muted-foreground">发送消息后，这里会显示每一轮的执行步骤。</p>
            )}
          </aside>
        )}
      </div>
      {refreshDialogOpen && platform && <TraceRefreshDialog platform={platform}
        environment={session.adapter_snapshot?.environment ?? 'production'}
        pending={refreshTrace.isPending} onSubmit={(options) => void onRefreshTrace(options)} onClose={() => setRefreshDialogOpen(false)} />}
      {collectOpen && traceTurn && (
        <SkillCaseCollectDialog
          open={collectOpen}
          onOpenChange={setCollectOpen}
          preset={{
            defaultPolarity: traceTurn.status === 'ok' ? 'negative' : 'negative',
            title: `${sessionTitle(session)} · 第 ${traceTurnIndex} 轮`,
            input: turnInputSummary(traceTurn) || '',
            actualOutput: traceTurn.messages[traceTurn.messages.length - 1]?.content ?? null,
            source: {
              kind: 'session',
              session_id: session.id,
              turn_id: traceTurn.id,
              agent_id: session.agent_id,
              version_id: session.version_id,
            },
          }}
        />
      )}
    </div>
  )
}
