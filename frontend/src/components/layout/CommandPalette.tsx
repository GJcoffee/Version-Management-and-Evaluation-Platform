import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  Bot,
  CornerDownLeft,
  FlaskConical,
  GitCompare,
  Home,
  Library,
  MessagesSquare,
  Moon,
  Search,
  Settings,
  Sun,
} from 'lucide-react'
import { api } from '@/api/client'
import { agentKeys } from '@/api/queries/agents'
import { sessionKeys } from '@/api/queries/sessions'
import type { Agent, Page, Session } from '@/api/types'
import { cn } from '@/lib/cn'
import { useThemeStore } from '@/stores/theme'
import { sessionTitle, versionLabel } from '@/pages/session/sessionUtils'

interface CommandItem {
  id: string
  group: string
  label: string
  hint?: string
  keywords?: string
  icon: ReactNode
  onSelect: () => void
}

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)

/** 全局命令面板触发按钮 + Ctrl/⌘+K 快捷键监听 */
export function CommandPaletteTrigger({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="打开命令面板"
      title={`快速跳转与命令（${isMac ? '⌘K' : 'Ctrl+K'}）`}
      className="inline-flex h-8 items-center gap-2 rounded-lg border border-border/85 bg-card/80 px-2.5 text-xs text-muted-foreground shadow-xs transition-all hover:border-input hover:bg-card hover:text-foreground"
    >
      <Search className="h-3.5 w-3.5 shrink-0" />
      <span className="hidden sm:inline">快速跳转…</span>
      <kbd className="hidden rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground sm:inline">
        {isMac ? '⌘K' : 'Ctrl K'}
      </kbd>
    </button>
  )
}

/** 全局命令面板：页面直达、实时搜索 Agent 与最近会话、主题切换，全程支持键盘导航 */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate()
  const theme = useThemeStore((s) => s.theme)
  const toggleTheme = useThemeStore((s) => s.toggle)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // 仅在打开时拉取最近 Agents 与最近会话（复用 React Query 缓存，不增加首屏请求）
  const agentsQ = useQuery({
    queryKey: agentKeys.list({ limit: 30 }),
    queryFn: () => api.get<Page<Agent>>('/agents', { query: { limit: 30 } }),
    enabled: open,
    staleTime: 15_000,
  })
  const sessionsQ = useQuery({
    queryKey: sessionKeys.list({ limit: 15 }),
    queryFn: () => api.get<Page<Session>>('/sessions', { query: { limit: 15, include_archived: false } }),
    enabled: open,
    staleTime: 15_000,
  })

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIdx(0)
    const id = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [open])

  const items = useMemo<CommandItem[]>(() => {
    const go = (to: string) => () => {
      onClose()
      navigate(to)
    }
    const base: CommandItem[] = [
      { id: 'nav-home', group: '导航', label: '工作台概览', hint: '首页', keywords: 'home dashboard 首页 概览', icon: <Home className="h-4 w-4" />, onSelect: go('/') },
      { id: 'nav-agents', group: '导航', label: 'Agents 列表', hint: '/agents', keywords: 'agent 智能体 列表', icon: <Bot className="h-4 w-4" />, onSelect: go('/agents') },
      { id: 'nav-assets', group: '导航', label: '资产库', hint: '/assets', keywords: 'asset prompt skill dataset 工具 提示词 数据集', icon: <Library className="h-4 w-4" />, onSelect: go('/assets') },
      { id: 'nav-evals', group: '导航', label: '评测列表', hint: '/evals', keywords: 'eval 评测 跑分', icon: <FlaskConical className="h-4 w-4" />, onSelect: go('/evals') },
      { id: 'nav-eval-compare', group: '导航', label: '评测对比', hint: '/evals/compare', keywords: 'compare 对比 退化 改善', icon: <GitCompare className="h-4 w-4" />, onSelect: go('/evals/compare') },
      { id: 'nav-settings', group: '导航', label: '系统设置', hint: '/settings', keywords: 'settings provider adapter 模型 服务 适配器 调度', icon: <Settings className="h-4 w-4" />, onSelect: go('/settings') },
      {
        id: 'act-theme',
        group: '快捷操作',
        label: theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
        hint: '外观',
        keywords: 'theme dark light 深色 浅色 暗黑 主题',
        icon: theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />,
        onSelect: () => {
          toggleTheme()
          onClose()
        },
      },
    ]

    const agentItems: CommandItem[] = (agentsQ.data?.items ?? []).map((a) => ({
      id: `agent-${a.id}`,
      group: 'Agents',
      label: a.name,
      hint: a.latest_version ? `v${a.latest_version.seq}` : '未发布',
      keywords: `${a.name} ${a.description ?? ''} ${(a.tags ?? []).join(' ')}`,
      icon: <Bot className="h-4 w-4 text-primary" />,
      onSelect: go(`/agents/${a.id}`),
    }))

    const sessionItems: CommandItem[] = (sessionsQ.data?.items ?? []).map((s) => ({
      id: `session-${s.id}`,
      group: '最近会话',
      label: sessionTitle(s),
      hint: `${s.agent_name ?? ''} ${versionLabel(s)}`.trim(),
      keywords: `${sessionTitle(s)} ${s.agent_name ?? ''}`,
      icon: <MessagesSquare className="h-4 w-4 text-muted-foreground" />,
      onSelect: go(`/sessions/${s.id}`),
    }))

    const all = [...base, ...agentItems, ...sessionItems]
    const kw = query.trim().toLowerCase()
    if (!kw) return all.slice(0, 18)
    return all.filter((it) => `${it.label} ${it.hint ?? ''} ${it.keywords ?? ''}`.toLowerCase().includes(kw))
  }, [agentsQ.data, sessionsQ.data, query, theme, toggleTheme, navigate, onClose])

  const safeIdx = Math.min(activeIdx, Math.max(0, items.length - 1))

  // 将当前键盘选中的条目滚入视野
  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cmd-idx="${safeIdx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [safeIdx, open])

  // 按分组归类保留顺序
  const grouped = useMemo(() => {
    const map = new Map<string, Array<{ item: CommandItem; index: number }>>()
    items.forEach((item, index) => {
      const list = map.get(item.group) ?? []
      list.push({ item, index })
      map.set(item.group, list)
    })
    return [...map.entries()]
  }, [items])

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12vh]">
      <div className="fixed inset-0 bg-black/45 backdrop-blur-[2px] animate-fade-in" aria-hidden="true" onMouseDown={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="relative flex max-h-[68vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border/90 bg-card shadow-elevated animate-panel-in"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0))
          } else if (e.key === 'Enter' && items[safeIdx]) {
            e.preventDefault()
            items[safeIdx].onSelect()
          }
        }}
      >
        <div className="flex items-center gap-2.5 border-b border-border/80 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIdx(0)
            }}
            placeholder="搜索页面、Agent、会话或操作…"
            aria-label="搜索命令"
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/75"
          />
          <kbd className="rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {items.length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">没有找到匹配的页面或实体</p>
          ) : (
            grouped.map(([group, entries]) => (
              <div key={group} className="mb-2 last:mb-0">
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/75">
                  {group}
                </div>
                {entries.map(({ item, index }) => {
                  const active = index === safeIdx
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-cmd-idx={index}
                      onMouseEnter={() => setActiveIdx(index)}
                      onClick={item.onSelect}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors',
                        active ? 'bg-accent text-foreground' : 'text-foreground/85 hover:bg-accent/60',
                      )}
                    >
                      <span className="shrink-0 text-muted-foreground">{item.icon}</span>
                      <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                      {item.hint && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{item.hint}</span>}
                      {active && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border/80 bg-muted/25 px-4 py-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span>↑↓ 移动</span>
            <span>↵ 打开</span>
            <span>ESC 关闭</span>
          </div>
          <span className="font-mono">{items.length} 项</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
