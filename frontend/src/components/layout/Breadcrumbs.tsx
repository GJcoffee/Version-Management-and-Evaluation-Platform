import { Fragment, useEffect, useState } from 'react'
import { Link, useMatches, type Params, type UIMatch } from 'react-router-dom'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { agentKeys } from '@/api/queries/agents'
import { assetKeys } from '@/api/queries/assets'
import { compareKeys } from '@/api/queries/compare'
import { evalKeys } from '@/api/queries/evals'
import { sessionKeys } from '@/api/queries/sessions'
import type { CompareGroup } from '@/api/compareTypes'
import type { EvalRunDetailOut } from '@/api/evalTypes'
import type { Agent, Asset, SessionDetail } from '@/api/types'
import { runTitle } from '@/components/eval/evalUtils'
import { assetTitle } from '@/lib/assetRef'
import { sessionTitle } from '@/pages/session/sessionUtils'

/** 路由 handle：crumb 为固定文案，或根据路由参数生成 */
export interface RouteHandle {
  crumb?: string | ((params: Params<string>) => string)
}

/** 优先从 React Query 缓存解析真实实体名称（不触发额外网络请求），缓存未命中则回退到默认文案 */
function resolveCachedLabel(qc: QueryClient, pathname: string, params: Params<string>, fallback: string): string {
  const id = params.id
  if (!id) return fallback
  if (pathname === `/agents/${id}`) {
    const a = qc.getQueryData<Agent>(agentKeys.detail(id))
    if (a?.name) return a.name
  } else if (pathname === `/assets/${id}`) {
    const a = qc.getQueryData<Asset>(assetKeys.detail(id))
    if (a) return assetTitle(a)
  } else if (pathname === `/sessions/${id}`) {
    const s = qc.getQueryData<SessionDetail>(sessionKeys.detail(id, ''))
    if (s?.session) return sessionTitle(s.session)
  } else if (pathname === `/evals/${id}`) {
    const r = qc.getQueryData<EvalRunDetailOut>(evalKeys.detail(id))
    if (r) return runTitle(r)
  } else if (pathname === `/compare/${id}`) {
    const g = qc.getQueryData<CompareGroup>(compareKeys.detail(id))
    if (g?.title?.trim()) return g.title.trim()
  }
  return fallback
}

export function Breadcrumbs() {
  const qc = useQueryClient()
  const matches = useMatches() as UIMatch<unknown, RouteHandle | undefined>[]
  const [, bump] = useState(0)

  // 当详情页查询回填缓存时同步刷新面包屑名称
  useEffect(() => {
    return qc.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'success') {
        bump((n) => n + 1)
      }
    })
  }, [qc])

  const crumbs = matches
    .filter((m) => m.handle?.crumb)
    .map((m) => {
      const c = m.handle!.crumb!
      const fallback = typeof c === 'function' ? c(m.params) : c
      return { path: m.pathname, label: resolveCachedLabel(qc, m.pathname, m.params, fallback) }
    })

  return (
    <nav aria-label="面包屑" className="flex min-w-0 items-center gap-1.5 text-[13px]">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1
        return (
          <Fragment key={c.path}>
            {i > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />}
            {last ? (
              <span className="max-w-[260px] truncate font-medium text-foreground" aria-current="page" title={c.label}>
                {c.label}
              </span>
            ) : (
              <Link
                to={c.path}
                title={c.label}
                className="max-w-[200px] truncate rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
              >
                {c.label}
              </Link>
            )}
          </Fragment>
        )
      })}
    </nav>
  )
}
