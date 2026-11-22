import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

/** 全站统一的页面头部：标题、徽标/元信息、副标题说明、右侧操作区 */
export function PageHeader({
  title,
  description,
  badge,
  actions,
  meta,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  meta?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-4 pb-1', className)}>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
          {badge}
        </div>
        {description && <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">{description}</p>}
        {meta && <div className="pt-0.5">{meta}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

/** 全站统一的筛选工具栏容器 */
export function FilterBar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2.5 rounded-xl border border-border/80 bg-card/70 px-3 py-2 shadow-xs',
        className,
      )}
    >
      {children}
    </div>
  )
}
