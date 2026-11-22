import { useState } from 'react'
import { Link } from 'react-router-dom'
import { FlaskConical } from 'lucide-react'
import { useEvals } from '@/api/queries/evals'
import { IncludeArchivedToggle } from '@/components/IncludeArchivedToggle'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { LoadingBlock } from '@/components/ui/Spinner'
import { EvalProgressBar, EvalStatusBadge } from './EvalStatus'
import { runDatasetLabel, runTitle, runVersionLabel } from './evalUtils'

/** 首页卡片：正在运行的评测及其进度（每 2 秒刷新） */
export function RunningEvalsCard() {
  const [includeArchived, setIncludeArchived] = useState(false)
  const { data, isLoading } = useEvals({ status: 'queued,running,paused', limit: 8, include_archived: includeArchived }, { autoRefresh: 2000 })
  const runs = data?.pages[0]?.items ?? []
  return (
    <Card data-testid="running-evals">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-muted/80 text-muted-foreground ring-1 ring-inset ring-border/70">
            <FlaskConical className="h-3.5 w-3.5" />
          </span>
          正在运行的评测
        </CardTitle>
        <div className="flex items-center gap-3">
          <IncludeArchivedToggle includeArchived={includeArchived} setIncludeArchived={setIncludeArchived} label="包括已归档评测" />
          <Link to="/evals" className="text-xs font-medium text-primary hover:underline">
            全部评测
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <LoadingBlock className="py-6" />
        ) : runs.length === 0 ? (
          <EmptyState icon={FlaskConical} title="没有正在运行的评测" description="在 Agent 的版本列表中点击“评测”即可发起。" className="py-6" />
        ) : (
          <ul className="-mx-2 divide-y divide-border/60">
            {runs.map((r) => (
              <li key={r.id}>
                <Link
                  to={`/evals/${r.id}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-2.5 py-2.5 text-sm transition-colors hover:bg-muted/50"
                >
                  <span className="min-w-0 max-w-64 truncate font-medium">{runTitle(r)}</span>
                  <EvalStatusBadge status={r.status} />
                  <span className="font-mono text-xs text-muted-foreground">
                    {r.agent_name} {runVersionLabel(r)} · {runDatasetLabel(r)}
                  </span>
                  <EvalProgressBar progress={r.progress} className="ml-auto w-56" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
