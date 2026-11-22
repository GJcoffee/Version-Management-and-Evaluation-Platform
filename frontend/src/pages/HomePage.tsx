import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  ArrowUpRight,
  Bot,
  Cpu,
  Database,
  FlaskConical,
  Library,
  ListChecks,
  MessagesSquare,
} from 'lucide-react'
import { useAgents } from '@/api/queries/agents'
import { useSessions } from '@/api/queries/sessions'
import { useHealth } from '@/api/queries/health'
import { ApiError } from '@/api/client'
import { RunningEvalsCard } from '@/components/eval/RunningEvalsCard'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { RelativeTime } from '@/components/ui/RelativeTime'
import { LoadingBlock, Skeleton } from '@/components/ui/Spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/Table'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import type { HealthOut } from '@/api/types'
import { RecentComparesCard } from '@/components/compare/RecentComparesCard'
import { IncludeArchivedToggle } from '@/components/IncludeArchivedToggle'
import { KIND_LABEL } from './AgentsPage'
import { RecentSessionList } from './session/SessionList'

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div>
      <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-1 font-mono text-2xl font-semibold tracking-tight tabular-nums text-foreground">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </div>
  )
}

function CardTitleRow({ icon: Icon, children }: { icon: typeof Activity; children: ReactNode }) {
  return (
    <CardTitle className="flex items-center gap-2">
      <span className="flex h-6 w-6 items-center justify-center rounded-md bg-muted/80 text-muted-foreground ring-1 ring-inset ring-border/70">
        <Icon className="h-3.5 w-3.5" />
      </span>
      {children}
    </CardTitle>
  )
}

const limit = (v: number | null | undefined) => (v === null || v === undefined ? '不限' : v.toLocaleString())

function HealthCards({ h }: { h: HealthOut }) {
  const busyPct = h.workers.total > 0 ? Math.min(100, (h.workers.busy / h.workers.total) * 100) : 0
  return (
    <div className="grid gap-4 md:grid-cols-3">
      <Card>
        <CardHeader>
          <CardTitleRow icon={ListChecks}>任务队列</CardTitleRow>
          <Badge variant={h.queue.running > 0 ? 'info' : 'secondary'}>
            {h.queue.running > 0 ? '运行中' : '空闲'}
          </Badge>
        </CardHeader>
        <CardContent className="flex gap-10">
          <Stat label="排队中" value={h.queue.pending} />
          <Stat label="执行中" value={h.queue.running} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitleRow icon={Cpu}>Worker 负载</CardTitleRow>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">{Math.round(busyPct)}%</span>
        </CardHeader>
        <CardContent>
          <Stat
            label="忙碌 / 总数"
            value={
              <>
                {h.workers.busy}
                <span className="text-base font-normal text-muted-foreground"> / {h.workers.total}</span>
              </>
            }
          />
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
            <div
              className={cn(
                'h-full rounded-full transition-all duration-300',
                busyPct >= 90 ? 'bg-warning' : 'bg-primary',
              )}
              style={{ width: `${busyPct}%` }}
            />
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitleRow icon={Database}>系统状态</CardTitleRow>
          <Badge variant={h.ok ? 'success' : 'danger'}>{h.ok ? '正常' : '异常'}</Badge>
        </CardHeader>
        <CardContent className="flex gap-10">
          <Stat label="版本" value={<span className="text-lg">v{h.version}</span>} />
          <Stat label="数据库" value={<span className="text-lg">{formatBytes(h.db_size)}</span>} />
        </CardContent>
      </Card>
    </div>
  )
}

function ProvidersStatusCard({ h }: { h: HealthOut }) {
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitleRow icon={Activity}>Provider 状态</CardTitleRow>
          <CardDescription>实时并发与限流余量（每 5 秒刷新）</CardDescription>
        </div>
        <Link to="/settings" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
          管理配置
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Link>
      </CardHeader>
      <CardContent>
        {h.providers.length === 0 ? (
          <EmptyState
            title="尚未配置 Provider"
            description="前往「设置」添加模型服务后，这里会显示并发和限流余量。"
            className="py-8"
          />
        ) : (
          <Table containerClassName="shadow-none">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>名称</TableHead>
                <TableHead className="text-right">进行中</TableHead>
                <TableHead className="text-right">RPM 余量</TableHead>
                <TableHead className="text-right">TPM 余量</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {h.providers.map((p) => (
                <TableRow key={p.name}>
                  <TableCell className="font-mono text-xs font-medium">{p.name}</TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">{p.inflight}</TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">{limit(p.rpm_left)}</TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">{limit(p.tpm_left)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}

function RecentAgentsCard() {
  const { data, isLoading, error } = useAgents({ limit: 6 })
  const items = data?.items ?? []
  return (
    <Card>
      <CardHeader>
        <CardTitleRow icon={Bot}>最近 Agents</CardTitleRow>
        <Link to="/agents" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
          全部 Agents
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Link>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="space-y-2.5 py-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-4/5" />
          </div>
        ) : error ? (
          <p className="py-4 text-sm text-danger">加载失败：{error instanceof ApiError ? error.message : String(error)}</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Bot}
            title="还没有 Agent"
            description="创建一个配置型或代码型 Agent，发布版本后即可开始对话与评测。"
            action={
              <Link to="/agents">
                <Button size="sm" variant="outline">
                  前往创建
                </Button>
              </Link>
            }
            className="py-6"
          />
        ) : (
          <ul className="-mx-2 divide-y divide-border/60">
            {items.map((a) => (
              <li key={a.id}>
                <Link
                  to={`/agents/${a.id}`}
                  className="flex items-center gap-3 rounded-lg px-2.5 py-2.5 text-sm transition-colors hover:bg-muted/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-foreground">{a.name}</span>
                      <Badge variant={a.kind === 'config' ? 'info' : 'warning'}>{KIND_LABEL[a.kind]}</Badge>
                    </div>
                    {a.description && <p className="mt-0.5 truncate text-xs text-muted-foreground">{a.description}</p>}
                  </div>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {a.latest_version ? `v${a.latest_version.seq}` : '未发布'}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <RelativeTime value={a.updated_at} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

function RecentSessionsCard() {
  const [includeArchived, setIncludeArchived] = useState(false)
  const { data, isLoading, error } = useSessions({ limit: 6, include_archived: includeArchived })
  const items = data?.items ?? []
  return (
    <Card>
      <CardHeader>
        <CardTitleRow icon={MessagesSquare}>最近会话</CardTitleRow>
        <IncludeArchivedToggle includeArchived={includeArchived} setIncludeArchived={setIncludeArchived} label="包括已归档会话" />
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <LoadingBlock className="py-6" />
        ) : error ? (
          <p className="py-4 text-sm text-danger">加载失败：{error instanceof ApiError ? error.message : String(error)}</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={MessagesSquare}
            title="还没有会话"
            description={
              <>
                在 <Link to="/agents" className="text-primary underline">Agent</Link> 的版本列表中点击“对话”即可开始。
              </>
            }
            className="py-6"
          />
        ) : (
          <RecentSessionList sessions={items} />
        )}
      </CardContent>
    </Card>
  )
}

/** 首页工作台：系统健康、运行中评测、最近 Agents、最近会话与对比、Provider 实时状态 */
export default function HomePage() {
  const { data, error, isLoading } = useHealth()
  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <PageHeader
        title="工作台概览"
        description="实时监控任务队列、Provider 限流与正在进行的评测，快速回到最近的智能体与调试会话。"
        actions={
          <>
            <Link to="/agents">
              <Button variant="outline" size="sm">
                <Bot className="h-3.5 w-3.5" />
                管理 Agents
              </Button>
            </Link>
            <Link to="/assets">
              <Button variant="outline" size="sm">
                <Library className="h-3.5 w-3.5" />
                资产库
              </Button>
            </Link>
            <Link to="/evals">
              <Button size="sm">
                <FlaskConical className="h-3.5 w-3.5" />
                进入评测
              </Button>
            </Link>
          </>
        }
      />

      {isLoading && (
        <div className="grid gap-4 md:grid-cols-3">
          <Skeleton className="h-32 rounded-xl" />
          <Skeleton className="h-32 rounded-xl" />
          <Skeleton className="h-32 rounded-xl" />
        </div>
      )}
      {error && !data && (
        <Card className="border-danger/40 bg-danger/5">
          <CardContent className="pt-4 text-sm text-danger">
            无法获取服务状态：{error instanceof ApiError ? error.message : String(error)}
          </CardContent>
        </Card>
      )}
      {data && data.providers.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/5 px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5 text-foreground">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary">
              <Activity className="h-3.5 w-3.5" />
            </span>
            <span>
              <strong className="font-semibold">快速开始：</strong>
              尚未配置模型 Provider，添加首个 OpenAI 兼容服务后即可调试 Agent 与发起批量评测。
            </span>
          </div>
          <Link to="/settings">
            <Button size="sm" variant="outline">
              前往配置 Provider
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
          </Link>
        </div>
      )}

      {data && <HealthCards h={data} />}

      <RunningEvalsCard />

      <div className="grid gap-4 lg:grid-cols-2">
        <RecentAgentsCard />
        <RecentSessionsCard />
      </div>

      <RecentComparesCard />

      {data && <ProvidersStatusCard h={data} />}
    </div>
  )
}
