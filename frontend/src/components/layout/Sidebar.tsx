import { useState } from 'react'
import { NavLink } from 'react-router-dom'
import {
  Bot,
  FlaskConical,
  Home,
  Library,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { useHealth } from '@/api/queries/health'
import { safeGet, safeSet } from '@/lib/safeStorage'

const COLLAPSE_KEY = 'evalp.sidebar.collapsed'

interface NavItem {
  to: string
  label: string
  icon: LucideIcon
  end?: boolean
  group: 'workspace' | 'system'
}

export const NAV_ITEMS: NavItem[] = [
  { to: '/', label: '首页', icon: Home, end: true, group: 'workspace' },
  { to: '/agents', label: 'Agents', icon: Bot, group: 'workspace' },
  { to: '/assets', label: '资产库', icon: Library, group: 'workspace' },
  { to: '/evals', label: '评测', icon: FlaskConical, group: 'workspace' },
  { to: '/settings', label: '设置', icon: Settings, group: 'system' },
]

function NavLinkItem({ to, label, icon: Icon, end, collapsed }: NavItem & { collapsed: boolean }) {
  return (
    <NavLink
      to={to}
      title={label}
      end={end}
      className={({ isActive }) =>
        cn(
          'group relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition-all duration-150 narrow:justify-center narrow:px-0',
          collapsed && 'justify-center px-0',
          isActive
            ? 'bg-card font-medium text-foreground shadow-xs ring-1 ring-border/80'
            : 'text-sidebar-foreground hover:bg-accent/60 hover:text-foreground',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && !collapsed && (
            <span
              className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-primary narrow:hidden"
              aria-hidden="true"
            />
          )}
          <Icon
            className={cn(
              'h-4 w-4 shrink-0 transition-colors',
              isActive ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
            )}
          />
          <span className={cn('truncate narrow:sr-only', collapsed && 'sr-only')}>{label}</span>
        </>
      )}
    </NavLink>
  )
}

export function Sidebar() {
  const [collapsed, setCollapsedState] = useState(() => safeGet(COLLAPSE_KEY) === '1')
  const toggleCollapsed = () => {
    setCollapsedState((v) => {
      const next = !v
      safeSet(COLLAPSE_KEY, next ? '1' : '0')
      return next
    })
  }

  const { data, isError } = useHealth()
  const state = isError ? 'down' : data?.ok ? 'ok' : data ? 'warn' : 'unknown'
  const dot = { ok: 'bg-success', warn: 'bg-warning', down: 'bg-danger', unknown: 'bg-muted-foreground/40' }[state]
  const text = { ok: '服务正常', warn: '服务异常', down: '无法连接', unknown: '检测中…' }[state]

  const workspaceItems = NAV_ITEMS.filter((i) => i.group === 'workspace')
  const systemItems = NAV_ITEMS.filter((i) => i.group === 'system')

  return (
    <aside
      className={cn(
        'flex shrink-0 flex-col border-r border-border/80 bg-sidebar text-sidebar-foreground transition-[width] duration-200 narrow:w-14',
        collapsed ? 'w-14' : 'w-56',
      )}
    >
      {/* 品牌区 */}
      <div
        className={cn(
          'flex h-12 items-center gap-2.5 border-b border-border/80 px-4 narrow:justify-center narrow:px-0',
          collapsed && 'justify-center px-0',
        )}
      >
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-primary/75 text-primary-foreground shadow-xs ring-1 ring-inset ring-white/20">
          <Sparkles className="h-3.5 w-3.5" />
        </div>
        {!collapsed && (
          <div className="min-w-0 leading-tight narrow:hidden">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-foreground">EvalP</span>
              {data?.version && (
                <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                  v{data.version}
                </span>
              )}
            </div>
            <div className="truncate text-[11px] text-muted-foreground">版本管理与评测</div>
          </div>
        )}
      </div>

      {/* 主导航 */}
      <nav className="flex-1 space-y-5 overflow-y-auto px-2.5 py-3" aria-label="主导航">
        <div className="space-y-0.5">
          {!collapsed && (
            <p className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 narrow:hidden">
              工作台
            </p>
          )}
          {workspaceItems.map((item) => (
            <NavLinkItem key={item.to} {...item} collapsed={collapsed} />
          ))}
        </div>

        <div className="space-y-0.5">
          {!collapsed && (
            <p className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 narrow:hidden">
              系统
            </p>
          )}
          {systemItems.map((item) => (
            <NavLinkItem key={item.to} {...item} collapsed={collapsed} />
          ))}
        </div>
      </nav>

      {/* 底部：服务健康状态 + 桌面端收起开关 */}
      <div className="space-y-1.5 border-t border-border/80 p-2.5 narrow:px-0 narrow:py-2.5">
        <div
          title={text}
          className={cn(
            'flex items-center gap-2 rounded-lg bg-card/70 px-2.5 py-2 text-xs text-muted-foreground ring-1 ring-border/70 narrow:justify-center narrow:bg-transparent narrow:px-0 narrow:py-0 narrow:ring-0',
            collapsed && 'justify-center bg-transparent px-0 py-1 ring-0',
          )}
        >
          <span className="relative flex h-2 w-2 shrink-0">
            {state === 'ok' && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success/50" />
            )}
            <span className={cn('relative inline-flex h-2 w-2 rounded-full', dot)} />
          </span>
          <span className={cn('truncate font-medium text-foreground/85 narrow:sr-only', collapsed && 'sr-only')}>
            {text}
          </span>
          {data && !collapsed && (
            <span className="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground narrow:hidden">
              {data.workers.busy}/{data.workers.total}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
          title={collapsed ? '展开侧边栏' : '收起侧边栏'}
          className={cn(
            'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground narrow:hidden',
            collapsed && 'justify-center px-0',
          )}
        >
          {collapsed ? <PanelLeftOpen className="h-3.5 w-3.5 shrink-0" /> : <PanelLeftClose className="h-3.5 w-3.5 shrink-0" />}
          {!collapsed && <span>收起侧边栏</span>}
        </button>
      </div>
    </aside>
  )
}
