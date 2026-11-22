import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Sparkles } from 'lucide-react'
import { bootstrap, ApiError } from '@/api/client'
import { Button } from '@/components/ui/Button'
import { Spinner } from '@/components/ui/Spinner'

type State = { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; message: string }

/** 应用启动时先请求 GET /auth/bootstrap（服务端下发 Cookie），成功后再渲染子树（路由） */
export function BootstrapGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ kind: 'loading' })

  const run = useCallback((signal?: AbortSignal) => {
    setState({ kind: 'loading' })
    bootstrap(signal).then(
      () => setState({ kind: 'ready' }),
      (e: unknown) => {
        if (signal?.aborted) return
        setState({ kind: 'error', message: e instanceof ApiError ? e.message : '初始化失败' })
      },
    )
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    run(ac.signal)
    return () => ac.abort()
  }, [run])

  if (state.kind === 'ready') return <>{children}</>
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 bg-background px-6 text-foreground">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-primary/75 text-primary-foreground shadow-elevated ring-1 ring-inset ring-white/20">
        <Sparkles className="h-5 w-5" />
      </div>
      {state.kind === 'loading' ? (
        <div className="flex flex-col items-center gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Spinner className="h-4 w-4 text-primary" />
            <span>正在连接 EvalP 服务…</span>
          </div>
          <p className="text-xs text-muted-foreground">正在初始化会话与工作空间</p>
        </div>
      ) : (
        <div className="flex max-w-md flex-col items-center gap-2.5 rounded-xl border border-border bg-card p-6 text-center shadow-card">
          <p className="text-sm font-semibold">无法连接到 EvalP 服务</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{state.message}</p>
          <Button className="mt-1" onClick={() => run()}>
            重试
          </Button>
        </div>
      )}
    </div>
  )
}
