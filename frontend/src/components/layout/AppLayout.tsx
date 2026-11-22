import { Suspense, useEffect, useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { Breadcrumbs } from './Breadcrumbs'
import { CommandPalette, CommandPaletteTrigger } from './CommandPalette'
import { ThemeToggle } from './ThemeToggle'
import { LoadingBlock } from '@/components/ui/Spinner'
import { Toaster } from '@/components/ui/Toast'

/** 应用外壳：可收起侧边栏 + 毛玻璃顶栏（智能面包屑、命令面板 Ctrl/⌘+K、主题切换）+ 内容区 */
export function AppLayout() {
  const [cmdOpen, setCmdOpen] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="flex h-full bg-background text-foreground">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between gap-4 border-b border-border/80 bg-background/85 px-6 backdrop-blur-md narrow:px-3">
          <Breadcrumbs />
          <div className="flex items-center gap-2">
            <CommandPaletteTrigger onOpen={() => setCmdOpen(true)} />
            <ThemeToggle />
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">
          <Suspense fallback={<LoadingBlock label="加载页面…" className="py-24" />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
      <Toaster />
    </div>
  )
}
