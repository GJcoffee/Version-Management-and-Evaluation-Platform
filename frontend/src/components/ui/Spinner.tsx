import type { HTMLAttributes } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/cn'

export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span role="status" aria-label={label ?? '加载中'} className="inline-flex items-center">
      <Loader2 className={cn('h-4 w-4 animate-spin text-muted-foreground', className)} />
    </span>
  )
}

/** 轻量骨架块：用于列表/卡片加载占位 */
export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('animate-pulse rounded-md bg-muted/80', className)} aria-hidden="true" {...props} />
}

/** 区块级加载占位 */
export function LoadingBlock({ label = '加载中…', className }: { label?: string; className?: string }) {
  return (
    <div className={cn('flex items-center justify-center gap-2.5 py-12 text-xs text-muted-foreground', className)}>
      <Spinner className="h-4 w-4 text-primary/70" />
      <span>{label}</span>
    </div>
  )
}
