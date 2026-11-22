import { useState } from 'react'
import { ApiError } from '@/api/client'
import { useAssets } from '@/api/queries/assets'
import { useCreateSkillCase, type CasePolarity } from '@/api/queries/skillCases'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Field, Input, Textarea } from '@/components/ui/Input'
import { Select } from '@/components/ui/Select'
import { assetTitle } from '@/lib/assetRef'
import { cn } from '@/lib/cn'
import { toast } from '@/stores/toast'

export interface SkillCaseCollectPreset {
  defaultPolarity?: CasePolarity
  title?: string
  input: string | string[]
  actualOutput?: string | null
  expected?: string | null
  feedback?: string | null
  rubric?: string | null
  tags?: string[]
  source: Record<string, unknown>
}

/** 通用一键收集弹窗：从会话轮次或评测报告用例快速沉淀为指定 Skill 的正/负面案例 */
export function SkillCaseCollectDialog({
  open,
  onOpenChange,
  preset,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  preset: SkillCaseCollectPreset
}) {
  const skillsQ = useAssets({ kind: 'skill', limit: 100 }, open)
  const skills = skillsQ.data?.pages.flatMap((p) => p.items) ?? []
  const create = useCreateSkillCase()

  const [skillId, setSkillId] = useState('')
  const [polarity, setPolarity] = useState<CasePolarity>(preset.defaultPolarity ?? 'negative')
  const [title, setTitle] = useState(preset.title ?? '')
  const [feedback, setFeedback] = useState(preset.feedback ?? '')
  const [expected, setExpected] = useState(preset.expected ?? '')
  const [pinned, setPinned] = useState(false)

  const chosenSkillId = skillId || skills[0]?.id || ''

  const submit = async () => {
    if (!chosenSkillId) {
      toast.error('请先选择目标 Skill')
      return
    }
    if (!title.trim()) {
      toast.error('请填写案例标题')
      return
    }
    try {
      const out = await create.mutateAsync({
        assetId: chosenSkillId,
        body: {
          polarity,
          title: title.trim(),
          input: preset.input,
          actual_output: preset.actualOutput ?? null,
          expected: expected.trim() || null,
          feedback: feedback.trim() || null,
          rubric: preset.rubric ?? null,
          tags: preset.tags ?? [],
          pinned,
          source: preset.source,
        },
      })
      toast.success('已收集到 Skill 案例库', { description: `编号 ${out.id}，关联 r${out.created_at_rev}` })
      onOpenChange(false)
    } catch (e) {
      toast.error('收集失败', { description: e instanceof ApiError ? e.message : undefined })
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title="收集为 Skill 案例"
      description="沉淀为正/负面案例后，外部 Agent 可通过 MCP 拉取并优化该 Skill；测试通过后后续版本自动隐藏。"
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={create.isPending}>
            取消
          </Button>
          <Button onClick={() => void submit()} loading={create.isPending} disabled={!chosenSkillId}>
            保存案例
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="目标 Skill" required htmlFor="collect-skill">
          <Select id="collect-skill" value={chosenSkillId} onChange={(e) => setSkillId(e.target.value)}>
            {skills.length === 0 ? (
              <option value="">{skillsQ.isLoading ? '加载 Skill 列表…' : '暂无可用 Skill，请先在资产库创建'}</option>
            ) : (
              skills.map((s) => (
                <option key={s.id} value={s.id}>
                  {assetTitle(s)}（r{s.latest_rev}）
                </option>
              ))
            )}
          </Select>
        </Field>

        <div className="flex items-center gap-3">
          <div className="inline-flex rounded-lg border border-border/90 bg-muted/60 p-0.5" role="radiogroup" aria-label="案例极性">
            {(
              [
                ['negative', '负面案例'],
                ['positive', '正面案例'],
              ] as const
            ).map(([p, label]) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={polarity === p}
                onClick={() => setPolarity(p)}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium transition-all',
                  polarity === p ? 'bg-card text-foreground shadow-xs ring-1 ring-border/70' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" className="h-3.5 w-3.5 rounded accent-primary" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            常驻回归
          </label>
        </div>

        <Field label="案例标题" required htmlFor="collect-title">
          <Input id="collect-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="简述该场景或问题…" />
        </Field>

        <Field label="期望输出 / 行为（可选）" htmlFor="collect-expected">
          <Textarea id="collect-expected" rows={2} value={expected} onChange={(e) => setExpected(e.target.value)} />
        </Field>

        <Field label={polarity === 'negative' ? '问题分析 / 优化建议' : '正面亮点说明'} htmlFor="collect-feedback">
          <Textarea id="collect-feedback" rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="写明需要优化的要点…" />
        </Field>
      </div>
    </Dialog>
  )
}
