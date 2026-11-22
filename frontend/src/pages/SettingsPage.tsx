import { useEffect, useState } from 'react'
import { HardDrive, Plug, Server, SlidersHorizontal } from 'lucide-react'
import { PageHeader } from '@/components/ui/PageHeader'
import { cn } from '@/lib/cn'
import { AdapterSection } from './settings/AdapterSection'
import { MaintenanceSection } from './settings/MaintenanceSection'
import { ProvidersSection } from './settings/ProvidersSection'
import { SchedulerSection } from './settings/SchedulerSection'

const SECTIONS = [
  { id: 'providers', label: '模型服务', icon: Server },
  { id: 'adapters', label: '适配器与账号', icon: Plug },
  { id: 'scheduler', label: '调度与保留', icon: SlidersHorizontal },
  { id: 'maintenance', label: '数据清理', icon: HardDrive },
] as const

type SectionId = (typeof SECTIONS)[number]['id']

/** 设置：Provider、适配器环境、调度设置、数据清理；左侧带滚动联动锚点导航 */
export default function SettingsPage() {
  const [active, setActive] = useState<SectionId>('providers')

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const visible = new Map<SectionId, IntersectionObserverEntry>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const sid = e.target.id.replace('settings-', '') as SectionId
          visible.set(sid, e)
        }
        const top = SECTIONS.find((s) => visible.get(s.id)?.isIntersecting)
        if (top) setActive(top.id)
      },
      { rootMargin: '-12% 0px -60% 0px', threshold: 0.05 },
    )
    for (const s of SECTIONS) {
      const el = document.getElementById(`settings-${s.id}`)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [])

  const scrollTo = (id: SectionId) => {
    setActive(id)
    document.getElementById(`settings-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <PageHeader
        title="系统设置"
        description="统一管理模型服务（Provider）、外部平台适配器环境与账号凭据、任务调度并发策略及存储清理。"
      />
      <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="设置分组" className="hidden lg:block">
          <ul className="sticky top-16 space-y-1">
            {SECTIONS.map(({ id, label, icon: Icon }) => {
              const isActive = active === id
              return (
                <li key={id}>
                  <button
                    type="button"
                    onClick={() => scrollTo(id)}
                    aria-current={isActive ? 'location' : undefined}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-all',
                      isActive
                        ? 'bg-card font-medium text-foreground shadow-xs ring-1 ring-border/80'
                        : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
                    )}
                  >
                    <Icon className={cn('h-4 w-4 shrink-0', isActive ? 'text-primary' : 'text-muted-foreground')} />
                    <span>{label}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>
        <div className="min-w-0 space-y-5">
          <section id="settings-providers" className="scroll-mt-16">
            <ProvidersSection />
          </section>
          <section id="settings-adapters" className="scroll-mt-16">
            <AdapterSection />
          </section>
          <section id="settings-scheduler" className="scroll-mt-16">
            <SchedulerSection />
          </section>
          <section id="settings-maintenance" className="scroll-mt-16">
            <MaintenanceSection />
          </section>
        </div>
      </div>
    </div>
  )
}
