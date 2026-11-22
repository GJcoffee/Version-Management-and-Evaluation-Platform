import type { ReactNode } from 'react'
import { Inbox, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/cn'

export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon
  title: string
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center', className)}>
      <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-border/80 bg-muted/50 text-muted-foreground shadow-xs">
        <Icon className="h-5 w-5" strokeWidth={1.6} />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {description && <p className="max-w-md text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="mt-1.5">{action}</div>}
    </div>
  )
}
