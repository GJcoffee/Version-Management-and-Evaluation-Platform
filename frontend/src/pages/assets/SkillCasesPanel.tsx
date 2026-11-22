import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  History,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Search,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { ApiError } from '@/api/client'
import { useAgents } from '@/api/queries/agents'
import {
  useCreateSkillCase,
  useDeleteSkillCase,
  useReopenSkillCase,
  useSkillCases,
  useSkillCaseVerifications,
  useUpdateSkillCase,
  useVerifySkillCases,
  type CasePolarity,
  type SkillCaseOut,
} from '@/api/queries/skillCases'
import { useVersions } from '@/api/queries/versions'
import type { Asset } from '@/api/types'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { Field, Input, Textarea } from '@/components/ui/Input'
import { FilterBar } from '@/components/ui/PageHeader'
import { RelativeTime } from '@/components/ui/RelativeTime'
import { Select } from '@/components/ui/Select'
import { LoadingBlock } from '@/components/ui/Spinner'
import { cn } from '@/lib/cn'
import { formatDatasetValue } from '@/lib/format'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { toast } from '@/stores/toast'

const VIEW_STATUS_META: Record<
  SkillCaseOut['view_status'],
  { label: (c: SkillCaseOut) => string; variant: 'warning' | 'success' | 'secondary' | 'info' }
> = {
  open: { label: () => '待处理', variant: 'warning' },
  passed_in_rev: { label: (c) => `已在 r${c.resolved_at_rev} 通过`, variant: 'success' },
  hidden_resolved: { label: (c) => `已于 r${c.resolved_at_rev} 通过（后续隐藏）`, variant: 'secondary' },
  pinned_passed: { label: (c) => `常驻回归 · 最近通过 r${c.resolved_at_rev}`, variant: 'info' },
}

const VERIFY_LABEL: Record<string, { text: string; variant: 'success' | 'danger' | 'warning' | 'secondary' }> = {
  passed: { text: '通过', variant: 'success' },
  failed: { text: '未通过', variant: 'danger' },
  error: { text: '出错', variant: 'warning' },
  reopened: { text: '重新打开', variant: 'secondary' },
}

function CaseVerificationsHistory({ caseId }: { caseId: string }) {
  const { data, isLoading } = useSkillCaseVerifications(caseId, true)
  if (isLoading) return <LoadingBlock label="加载验证记录…" className="py-4" />
  if (!data || data.length === 0) {
    return <p className="text-xs text-muted-foreground">暂无验证记录。</p>
  }
  return (
    <ul className="space-y-1.5" data-testid="verification-history">
      {data.map((v) => {
        const meta = VERIFY_LABEL[v.status] ?? { text: v.status, variant: 'secondary' as const }
        return (
          <li
            key={v.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-1.5 text-xs"
          >
            <span className="font-mono font-medium">r{v.asset_rev}</span>
            <Badge variant={meta.variant}>{meta.text}</Badge>
            <Badge variant="outline" className="font-mono">
              {v.mode}
            </Badge>
            {v.score !== null && <span className="font-mono tabular-nums text-muted-foreground">分数 {v.score.toFixed(2)}</span>}
            {v.summary && <span className="min-w-0 flex-1 truncate text-muted-foreground" title={v.summary}>{v.summary}</span>}
            {v.eval_run_id && (
              <Link to={`/evals/${v.eval_run_id}`} className="text-primary hover:underline">
                查看评测
              </Link>
            )}
            {v.session_id && (
              <Link to={`/sessions/${v.session_id}`} className="text-primary hover:underline">
                查看会话
              </Link>
            )}
            <span className="ml-auto text-[11px] text-muted-foreground">
              <RelativeTime value={v.created_at} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function SkillCaseCard({
  item,
  rev,
  onEdit,
  onDelete,
  onMarkStatus,
  onReopen,
  onTogglePin,
  busy,
}: {
  item: SkillCaseOut
  rev: number
  onEdit: (c: SkillCaseOut) => void
  onDelete: (c: SkillCaseOut) => void
  onMarkStatus: (c: SkillCaseOut, status: 'passed' | 'failed') => void
  onReopen: (c: SkillCaseOut) => void
  onTogglePin: (c: SkillCaseOut) => void
  busy: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const isNeg = item.polarity === 'negative'
  const statusMeta = VIEW_STATUS_META[item.view_status]
  const turns = item.input?.turns ?? []
  const inputText = turns.join('\n\n')
  const isResolved = item.resolved_at_rev !== null && item.resolved_at_rev <= rev

  return (
    <div
      data-testid={`skill-case-${item.id}`}
      data-polarity={item.polarity}
      data-view-status={item.view_status}
      className={cn(
        'overflow-hidden rounded-xl border bg-card shadow-card transition-colors',
        item.view_status === 'hidden_resolved' ? 'border-border/60 opacity-75' : 'border-border/85',
      )}
    >
      <div className="flex flex-wrap items-start gap-2.5 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>

        <span
          className={cn(
            'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md ring-1 ring-inset',
            isNeg
              ? 'bg-danger/10 text-danger ring-danger/25'
              : 'bg-success/10 text-success ring-success/25',
          )}
          title={isNeg ? '负面案例' : '正面案例'}
        >
          {isNeg ? <ThumbsDown className="h-3.5 w-3.5" /> : <ThumbsUp className="h-3.5 w-3.5" />}
        </span>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-left text-sm font-semibold text-foreground hover:text-primary"
            >
              {item.title}
            </button>
            <Badge variant={statusMeta.variant}>{statusMeta.label(item)}</Badge>
            {item.pinned && (
              <Badge variant="outline" className="gap-1">
                <Pin className="h-2.5 w-2.5" />
                常驻
              </Badge>
            )}
            <span className="font-mono text-[11px] text-muted-foreground">收集于 r{item.created_at_rev}</span>
          </div>

          <p className="line-clamp-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground/80">输入：</span>
            {inputText || '-'}
          </p>
          {item.feedback && (
            <p className="line-clamp-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground/80">{isNeg ? '问题分析：' : '亮点说明：'}</span>
              {item.feedback}
            </p>
          )}
          {item.tags.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {item.tags.map((t) => (
                <Badge key={t} variant="secondary" className="font-mono">
                  {t}
                </Badge>
              ))}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {!isResolved || item.pinned ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onMarkStatus(item, 'passed')}
                title={`标记该案例在 r${rev} 测试通过（后续版本将默认不可见）`}
                data-testid={`mark-pass-${item.id}`}
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                r{rev} 通过
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onMarkStatus(item, 'failed')}
                title={`记录在 r${rev} 测试未通过`}
              >
                <XCircle className="h-3.5 w-3.5 text-danger" />
                未通过
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onReopen(item)}
              data-testid={`reopen-${item.id}`}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重新打开
            </Button>
          )}
          <Button
            size="icon"
            variant="ghost"
            className={cn('h-7 w-7', item.pinned && 'text-primary')}
            disabled={busy}
            aria-label={item.pinned ? '取消常驻回归' : '设为常驻回归'}
            title={item.pinned ? '取消常驻回归' : '设为常驻回归（测通后仍在后续版本保留）'}
            onClick={() => onTogglePin(item)}
          >
            <Pin className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7"
            disabled={busy}
            aria-label="编辑案例"
            onClick={() => onEdit(item)}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-danger hover:bg-danger/10 hover:text-danger"
            disabled={busy}
            aria-label="删除案例"
            onClick={() => onDelete(item)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-border/80 bg-muted/15 px-5 py-3.5 text-xs">
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                用户输入{turns.length > 1 ? `（${turns.length} 轮）` : ''}
              </div>
              <pre className="whitespace-pre-wrap rounded-lg border border-border/70 bg-card p-2.5 font-sans text-xs leading-relaxed">
                {inputText}
              </pre>
            </div>
            {item.expected != null && (
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">期望输出 / 行为</div>
                <pre className="whitespace-pre-wrap rounded-lg border border-border/70 bg-card p-2.5 font-sans text-xs leading-relaxed">
                  {formatDatasetValue(item.expected, true)}
                </pre>
              </div>
            )}
          </div>

          {item.actual_output && (
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">收集时的实际输出</div>
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-card p-2.5 font-sans text-xs leading-relaxed">
                {item.actual_output}
              </pre>
            </div>
          )}

          {item.feedback && (
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {isNeg ? '问题分析与优化建议' : '正面亮点说明'}
              </div>
              <div className="whitespace-pre-wrap rounded-lg border border-border/70 bg-card p-2.5 leading-relaxed">
                {item.feedback}
              </div>
            </div>
          )}

          {item.rubric != null && (
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">评分标准（rubric）</div>
              <pre className="whitespace-pre-wrap rounded-lg border border-border/70 bg-card p-2.5 font-sans text-xs leading-relaxed">
                {formatDatasetValue(item.rubric, true)}
              </pre>
            </div>
          )}

          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              <History className="h-3.5 w-3.5" />
              跨版本验证历史
            </div>
            <CaseVerificationsHistory caseId={item.id} />
          </div>
        </div>
      )}
    </div>
  )
}

function SkillCaseEditorDialog({
  open,
  onOpenChange,
  assetId,
  rev,
  editing,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  assetId: string
  rev: number
  editing: SkillCaseOut | null
}) {
  const create = useCreateSkillCase()
  const update = useUpdateSkillCase()
  const [polarity, setPolarity] = useState<CasePolarity>(editing?.polarity ?? 'negative')
  const [title, setTitle] = useState(editing?.title ?? '')
  const [input, setInput] = useState((editing?.input?.turns ?? []).join('\n---\n'))
  const [actualOutput, setActualOutput] = useState(editing?.actual_output ?? '')
  const [expected, setExpected] = useState(
    editing?.expected != null ? formatDatasetValue(editing.expected, true) : '',
  )
  const [feedback, setFeedback] = useState(editing?.feedback ?? '')
  const [rubric, setRubric] = useState(editing?.rubric != null ? formatDatasetValue(editing.rubric, true) : '')
  const [tagsText, setTagsText] = useState((editing?.tags ?? []).join(', '))
  const [pinned, setPinned] = useState(editing?.pinned ?? false)

  const busy = create.isPending || update.isPending
  const submit = async () => {
    if (!title.trim() || !input.trim()) {
      toast.error('请填写标题和用户输入')
      return
    }
    const turns = input
      .split(/\r?\n---\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const tags = tagsText
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    try {
      if (editing) {
        await update.mutateAsync({
          caseId: editing.id,
          body: {
            polarity,
            title: title.trim(),
            input: turns.length > 1 ? turns : turns[0],
            actual_output: actualOutput.trim() || null,
            expected: expected.trim() || null,
            feedback: feedback.trim() || null,
            rubric: rubric.trim() || null,
            tags,
            pinned,
          },
        })
        toast.success('案例已更新')
      } else {
        await create.mutateAsync({
          assetId,
          body: {
            polarity,
            title: title.trim(),
            input: turns.length > 1 ? turns : turns[0],
            actual_output: actualOutput.trim() || null,
            expected: expected.trim() || null,
            feedback: feedback.trim() || null,
            rubric: rubric.trim() || null,
            tags,
            pinned,
            rev,
            source: { kind: 'manual' },
          },
        })
        toast.success('案例已收集')
      }
      onOpenChange(false)
    } catch (e) {
      toast.error('保存失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={editing ? '编辑 Skill 案例' : `收集 Skill 案例（关联 r${rev}）`}
      description="外部 Agent 可通过 MCP（list_skill_cases）读取这些案例来优化 Skill；测试通过后将在后续版本自动隐藏。"
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button onClick={() => void submit()} loading={busy}>
            {editing ? '保存修改' : '保存案例'}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <div className="flex items-center gap-3">
          <div className="inline-flex rounded-lg border border-border/90 bg-muted/60 p-0.5" role="radiogroup" aria-label="案例类型">
            {(
              [
                ['negative', '负面案例（需修复）'],
                ['positive', '正面案例（好样本）'],
              ] as const
            ).map(([p, label]) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={polarity === p}
                onClick={() => setPolarity(p)}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium transition-all',
                  polarity === p
                    ? 'bg-card text-foreground shadow-xs ring-1 ring-border/70'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" className="h-3.5 w-3.5 rounded accent-primary" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            常驻回归（测通后仍在后续版本保留）
          </label>
        </div>

        <Field label="案例标题" required htmlFor="skc-title">
          <Input id="skc-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：退货运费口径未区分质量问题" />
        </Field>

        <Field label="用户输入" required htmlFor="skc-input" hint="多轮对话可用独立一行 --- 分隔">
          <Textarea id="skc-input" rows={3} value={input} onChange={(e) => setInput(e.target.value)} placeholder="用户的原始提问或指令…" />
        </Field>

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="实际输出（可选）" htmlFor="skc-actual">
            <Textarea id="skc-actual" rows={3} value={actualOutput} onChange={(e) => setActualOutput(e.target.value)} placeholder="当前版本生成的回答…" />
          </Field>
          <Field label="期望输出 / 关键词（可选）" htmlFor="skc-expected" hint="填写后发起评测默认用 contains 自动判定">
            <Textarea id="skc-expected" rows={3} value={expected} onChange={(e) => setExpected(e.target.value)} placeholder="理想回复或必须包含的关键口径…" />
          </Field>
        </div>

        <Field label={polarity === 'negative' ? '问题分析 / 给优化 Agent 的指导意见' : '正面亮点说明'} htmlFor="skc-feedback">
          <Textarea
            id="skc-feedback"
            rows={2}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="说明哪里不对、或应该在 SKILL.md 中如何调整…"
          />
        </Field>

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="评分标准 rubric（可选）" htmlFor="skc-rubric">
            <Input id="skc-rubric" value={rubric} onChange={(e) => setRubric(e.target.value)} placeholder="给 LLM Judge / 人工评审的判定标准" />
          </Field>
          <Field label="标签（逗号分隔）" htmlFor="skc-tags">
            <Input id="skc-tags" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="例如：退货, 边界条件" />
          </Field>
        </div>
      </div>
    </Dialog>
  )
}

function VerifyEvalDialog({
  open,
  onOpenChange,
  asset,
  rev,
  openCount,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  asset: Asset
  rev: number
  openCount: number
}) {
  const navigate = useNavigate()
  const agents = useAgents({ limit: 100 })
  const [agentId, setAgentId] = useState('')
  const versions = useVersions(agentId || undefined, 50)
  const versionList = versions.data?.pages.flatMap((p) => p.items) ?? []
  const [versionId, setVersionId] = useState('')
  const [repeats, setRepeats] = useState('1')
  const verify = useVerifySkillCases()

  const chosenVersion = versionId || versionList[0]?.id || ''

  const run = async () => {
    if (!chosenVersion) {
      toast.error('请选择要评测的 Agent 版本')
      return
    }
    try {
      const res = await verify.mutateAsync({
        assetId: asset.id,
        body: {
          mode: 'eval',
          target_rev: rev,
          version: chosenVersion,
          repeats: Math.max(1, Number(repeats) || 1),
        },
      })
      toast.success('已发起案例验证评测', { description: `包含 ${res.case_count} 条案例，完成后将自动回写通过状态` })
      onOpenChange(false)
      if (res.eval_run_id) navigate(`/evals/${res.eval_run_id}`)
    } catch (e) {
      toast.error('发起验证评测失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={`用 r${rev} 案例发起评测验证`}
      description={`将自动把当前 r${rev} 下 ${openCount} 条待处理（含常驻）案例生成数据集并发起评测；评测通过的案例将自动标记为在 r${rev} 解决，后续版本不可见。`}
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={verify.isPending}>
            取消
          </Button>
          <Button onClick={() => void run()} loading={verify.isPending} disabled={!chosenVersion}>
            <FlaskConical className="h-3.5 w-3.5" />
            发起评测
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="选择 Agent" required htmlFor="ver-agent">
          <Select
            id="ver-agent"
            value={agentId}
            onChange={(e) => {
              setAgentId(e.target.value)
              setVersionId('')
            }}
          >
            <option value="">请选择绑定该 Skill 的 Agent…</option>
            {(agents.data?.items ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="选择已发布版本" required htmlFor="ver-version">
          <Select id="ver-version" value={chosenVersion} onChange={(e) => setVersionId(e.target.value)} disabled={!agentId}>
            {versionList.length === 0 ? (
              <option value="">{agentId ? '该 Agent 尚无已发布版本' : '请先选择 Agent'}</option>
            ) : (
              versionList.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.seq}
                  {v.tags.length ? ` · ${v.tags.join(',')}` : ''}
                  {v.notes ? ` · ${v.notes.slice(0, 20)}` : ''}
                </option>
              ))
            )}
          </Select>
        </Field>
        <Field label="每条案例重复次数" htmlFor="ver-repeats">
          <Input id="ver-repeats" type="number" min={1} max={10} value={repeats} onChange={(e) => setRepeats(e.target.value)} className="w-28" />
        </Field>
      </div>
    </Dialog>
  )
}

/** Skill 详情页「案例」Tab：随左侧修订历史联动展示可见正负面案例 */
export function SkillCasesPanel({ asset, rev }: { asset: Asset; rev: number }) {
  const [polarity, setPolarity] = useState<CasePolarity | ''>('')
  const [showResolved, setShowResolved] = useState(false)
  const [q, setQ] = useState('')
  const dq = useDebouncedValue(q.trim(), 250)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<SkillCaseOut | null>(null)
  const [deleting, setDeleting] = useState<SkillCaseOut | null>(null)
  const [verifyOpen, setVerifyOpen] = useState(false)

  const query = useSkillCases(asset.id, {
    rev,
    polarity,
    visibility: showResolved ? 'all' : 'active',
    q: dq,
  })
  const verify = useVerifySkillCases()
  const reopen = useReopenSkillCase()
  const update = useUpdateSkillCase()
  const del = useDeleteSkillCase()

  const data = query.data
  const items = data?.items ?? []
  const counts = data?.counts
  const busy = verify.isPending || reopen.isPending || update.isPending || del.isPending

  const markStatus = async (c: SkillCaseOut, status: 'passed' | 'failed') => {
    try {
      await verify.mutateAsync({
        assetId: asset.id,
        body: {
          mode: 'report',
          target_rev: rev,
          source: 'manual',
          results: [{ case_id: c.id, status, summary: status === 'passed' ? `人工确认在 r${rev} 通过` : `人工标记在 r${rev} 未通过` }],
        },
      })
      toast.success(
        status === 'passed' ? `已标记在 r${rev} 通过` : `已记录在 r${rev} 未通过`,
        status === 'passed' && !c.pinned ? { description: `该案例在 r${rev + 1} 及后续版本中将默认不可见` } : undefined,
      )
    } catch (e) {
      toast.error('操作失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  const onReopen = async (c: SkillCaseOut) => {
    try {
      await reopen.mutateAsync({ caseId: c.id, rev })
      toast.success('已重新打开案例', { description: '该案例已恢复对当前及后续版本可见' })
    } catch (e) {
      toast.error('重新打开失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  const onTogglePin = async (c: SkillCaseOut) => {
    try {
      await update.mutateAsync({ caseId: c.id, body: { pinned: !c.pinned } })
      toast.success(!c.pinned ? '已设为常驻回归案例' : '已取消常驻回归')
    } catch (e) {
      toast.error('更新失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  return (
    <div className="space-y-3.5" data-testid="skill-cases-panel">
      {/* 修订视角摘要提示 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-surface/60 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>
            当前视角：<span className="font-mono font-semibold text-foreground">r{rev}</span>
          </span>
          {counts && (
            <>
              <span>·</span>
              <span>
                可见 <span className="font-mono font-semibold text-foreground">{counts.active}</span>
                （负面 <span className="font-mono text-danger">{counts.negative}</span> / 正面{' '}
                <span className="font-mono text-success">{counts.positive}</span>）
              </span>
              {counts.passed_in_rev > 0 && (
                <Badge variant="success">本版已通过 {counts.passed_in_rev}</Badge>
              )}
              {counts.hidden_resolved > 0 && (
                <Badge variant="secondary" data-testid="hidden-resolved-count">
                  更早版本已通过隐藏 {counts.hidden_resolved}
                </Badge>
              )}
            </>
          )}
        </div>
        <span className="text-[11px] text-muted-foreground">
          MCP 工具：<code className="rounded bg-muted px-1 py-0.5 font-mono">list_skill_cases</code> /{' '}
          <code className="rounded bg-muted px-1 py-0.5 font-mono">update_skill_files</code> /{' '}
          <code className="rounded bg-muted px-1 py-0.5 font-mono">verify_skill_cases</code>
        </span>
      </div>

      {/* 工具栏 */}
      <FilterBar>
        <div className="inline-flex rounded-lg border border-border/90 bg-muted/60 p-0.5 shadow-xs" role="group" aria-label="极性筛选">
          {(
            [
              ['', '全部'],
              ['negative', '负面'],
              ['positive', '正面'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val || 'all'}
              type="button"
              aria-pressed={polarity === val}
              onClick={() => setPolarity(val)}
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-all',
                polarity === val ? 'bg-card text-foreground shadow-xs ring-1 ring-border/70' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-56">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-8 pr-7"
            placeholder="搜索标题、输入或反馈…"
            aria-label="搜索案例"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {q && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQ('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <label className="flex cursor-pointer select-none items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground">
          <input
            type="checkbox"
            className="h-3.5 w-3.5 rounded accent-primary"
            checked={showResolved}
            onChange={(e) => setShowResolved(e.target.checked)}
            data-testid="toggle-show-resolved"
          />
          显示历史已通过案例
        </label>

        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!counts || (counts.open === 0 && counts.pinned === 0)}
            onClick={() => setVerifyOpen(true)}
            data-testid="verify-cases-eval"
          >
            <FlaskConical className="h-3.5 w-3.5" />
            评测验证
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setEditing(null)
              setEditorOpen(true)
            }}
            data-testid="add-skill-case"
          >
            <Plus className="h-3.5 w-3.5" />
            收集案例
          </Button>
        </div>
      </FilterBar>

      {/* 列表 */}
      {query.isLoading ? (
        <LoadingBlock label="加载案例…" />
      ) : query.error ? (
        <p className="py-6 text-sm text-danger">
          加载失败：{query.error instanceof ApiError ? query.error.message : String(query.error)}
        </p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={ThumbsDown}
          title={
            dq || polarity
              ? '没有符合条件的案例'
              : counts && counts.hidden_resolved > 0 && !showResolved
                ? `r${rev} 没有待处理的案例（${counts.hidden_resolved} 条早期已通过案例已自动隐藏）`
                : `r${rev} 还没有收集案例`
          }
          description="收集正面或负面案例后，外部 Agent 可通过 MCP 拉取并针对性优化 Skill；测试通过后将在后续版本自动隐藏。"
          action={
            counts && counts.hidden_resolved > 0 && !showResolved ? (
              <Button size="sm" variant="outline" onClick={() => setShowResolved(true)}>
                查看历史已通过案例
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => {
                  setEditing(null)
                  setEditorOpen(true)
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                收集首条案例
              </Button>
            )
          }
        />
      ) : (
        <div className="space-y-2.5">
          {items.map((item) => (
            <SkillCaseCard
              key={item.id}
              item={item}
              rev={rev}
              busy={busy}
              onEdit={(c) => {
                setEditing(c)
                setEditorOpen(true)
              }}
              onDelete={setDeleting}
              onMarkStatus={markStatus}
              onReopen={onReopen}
              onTogglePin={onTogglePin}
            />
          ))}
        </div>
      )}

      {editorOpen && (
        <SkillCaseEditorDialog
          key={editing?.id ?? 'new'}
          open={editorOpen}
          onOpenChange={setEditorOpen}
          assetId={asset.id}
          rev={rev}
          editing={editing}
        />
      )}

      {verifyOpen && (
        <VerifyEvalDialog
          open={verifyOpen}
          onOpenChange={setVerifyOpen}
          asset={asset}
          rev={rev}
          openCount={(counts?.open ?? 0) + (counts?.pinned ?? 0)}
        />
      )}

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(v) => !v && setDeleting(null)}
        danger
        title={`删除案例「${deleting?.title ?? ''}」？`}
        description="案例及其跨版本验证记录将被永久删除。"
        confirmText="删除"
        onConfirm={async () => {
          if (!deleting) return
          try {
            await del.mutateAsync({ caseId: deleting.id, assetId: asset.id })
            toast.success('已删除案例')
          } catch (e) {
            toast.error('删除失败', { description: e instanceof ApiError ? e.message : undefined })
            throw e
          }
        }}
      />
    </div>
  )
}
