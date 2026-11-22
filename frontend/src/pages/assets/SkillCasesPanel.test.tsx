// Synthetic fixtures authored by hand; no recorded agent data.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SkillCaseListOut, SkillCaseOut } from '@/api/queries/skillCases'
import type { Asset } from '@/api/types'
import { mockApi, type MockCall } from '@/test/mockApi'
import { SkillCasesPanel } from './SkillCasesPanel'

afterEach(() => vi.unstubAllGlobals())

const skillAsset: Asset = {
  id: 'ast_1',
  kind: 'skill',
  name: 'refund-skill',
  display_name: 'refund-skill',
  source_id: null,
  former_names: [],
  description: '退货政策处理技能',
  latest_rev: 2,
  deleted_at: null,
  created_at: '2026-11-22T00:00:00.000Z',
  latest: {
    id: 'arv_2',
    asset_id: 'ast_1',
    rev: 2,
    blob_hash: 'h2',
    content_type: 'application/zip',
    size: 120,
    meta: { format: 'skill_package' },
    message: 'r2',
    created_at: '2026-11-22T00:00:00.000Z',
  },
}

const makeCase = (over: Partial<SkillCaseOut> = {}): SkillCaseOut => ({
  id: 'skc_1',
  asset_id: 'ast_1',
  polarity: 'negative',
  title: '退货运费口径缺失',
  input: { turns: ['七天无理由退货运费谁承担？'] },
  actual_output: '我不清楚运费政策',
  expected: '质量问题商家承担，非质量问题买家承担',
  feedback: '需要明确区分质量与非质量问题',
  rubric: null,
  tags: ['运费'],
  pinned: false,
  source: { kind: 'manual' },
  created_at_rev: 1,
  resolved_at_rev: null,
  resolved_verification_id: null,
  resolved_at: null,
  archived: false,
  created_at: '2026-11-22T00:00:00.000Z',
  updated_at: '2026-11-22T00:00:00.000Z',
  view_status: 'open',
  latest_verification: null,
  ...over,
})

function renderPanel(rev: number, handlers: Record<string, unknown>) {
  const mocked = mockApi(handlers as Parameters<typeof mockApi>[0])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <SkillCasesPanel asset={skillAsset} rev={rev} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return mocked
}

describe('SkillCasesPanel', () => {
  it('展示当前修订案例、支持收集新案例与标记当前修订通过', async () => {
    const items: SkillCaseOut[] = [makeCase()]
    const mocked = renderPanel(1, {
      'GET /api/v1/assets/ast_1/cases': (): SkillCaseListOut => ({
        asset_id: 'ast_1',
        asset_name: 'refund-skill',
        rev: 1,
        latest_rev: 2,
        counts: {
          active: items.length,
          open: items.filter((c) => c.view_status === 'open').length,
          positive: items.filter((c) => c.polarity === 'positive').length,
          negative: items.filter((c) => c.polarity === 'negative').length,
          passed_in_rev: items.filter((c) => c.view_status === 'passed_in_rev').length,
          hidden_resolved: 0,
          pinned: 0,
          total: items.length,
        },
        items,
      }),
      'POST /api/v1/assets/ast_1/cases': ({ body }: MockCall) => {
        const b = body as { title: string; polarity: 'positive' | 'negative'; input: string }
        const created = makeCase({
          id: 'skc_2',
          polarity: b.polarity,
          title: b.title,
          input: { turns: [b.input] },
        })
        items.unshift(created)
        return created
      },
      'POST /api/v1/assets/ast_1/cases/verify': () => {
        items[items.length - 1] = makeCase({
          resolved_at_rev: 1,
          view_status: 'passed_in_rev',
        })
        return {
          mode: 'report',
          asset_id: 'ast_1',
          target_rev: 1,
          passed: 1,
          failed: 0,
          errors: 0,
          verifications: [],
          eval_run_id: null,
          dataset_ref: null,
          case_count: 1,
        }
      },
    })

    expect(await screen.findByText('退货运费口径缺失')).toBeInTheDocument()

    // 收集新案例
    await userEvent.click(screen.getByTestId('add-skill-case'))
    await userEvent.type(screen.getByLabelText(/案例标题/), '生鲜拒收场景处理规范')
    await userEvent.type(screen.getByLabelText(/用户输入/), '生鲜腐烂拒收怎么赔？')
    await userEvent.click(screen.getByRole('button', { name: '保存案例' }))

    expect(await screen.findByText('生鲜拒收场景处理规范')).toBeInTheDocument()

    // 标记 r1 通过
    await userEvent.click(screen.getByTestId('mark-pass-skc_1'))
    await waitFor(() => {
      const verifyCall = mocked.calls.find(
        (c) => c.method === 'POST' && c.url.split('?')[0] === '/api/v1/assets/ast_1/cases/verify',
      )
      expect(verifyCall).toBeTruthy()
      expect(verifyCall?.body).toMatchObject({
        mode: 'report',
        target_rev: 1,
        source: 'manual',
        results: [{ case_id: 'skc_1', status: 'passed' }],
      })
    })
  })

  it('在后续修订默认隐藏已通过案例，勾选显示历史后可见并支持重新打开与查看验证历史', async () => {
    let reopened = false
    const resolvedCase = makeCase({
      id: 'skc_old',
      title: 'r1 已通过的案例',
      resolved_at_rev: 1,
      view_status: 'hidden_resolved',
    })

    const mocked = renderPanel(2, {
      'GET /api/v1/assets/ast_1/cases': ({ url }: MockCall): SkillCaseListOut => {
        const vis = new URL(url, 'http://localhost').searchParams.get('visibility') ?? 'active'
        const current = reopened
          ? { ...resolvedCase, resolved_at_rev: null, view_status: 'open' as const }
          : resolvedCase
        const visibleItems = vis === 'all' || reopened ? [current] : []
        return {
          asset_id: 'ast_1',
          asset_name: 'refund-skill',
          rev: 2,
          latest_rev: 2,
          counts: {
            active: reopened ? 1 : 0,
            open: reopened ? 1 : 0,
            positive: 0,
            negative: reopened ? 1 : 0,
            passed_in_rev: 0,
            hidden_resolved: reopened ? 0 : 1,
            pinned: 0,
            total: 1,
          },
          items: visibleItems,
        }
      },
      'GET /api/v1/skill-cases/skc_old/verifications': [
        {
          id: 'skv_1',
          case_id: 'skc_old',
          asset_rev_id: 'arv_1',
          asset_rev: 1,
          status: 'passed',
          mode: 'mcp_report',
          eval_run_id: null,
          eval_item_id: null,
          session_id: null,
          score: 1.0,
          summary: 'r1 验证通过',
          created_at: '2026-11-22T01:00:00.000Z',
        },
      ],
      'POST /api/v1/skill-cases/skc_old/reopen': () => {
        reopened = true
        return { ...resolvedCase, resolved_at_rev: null, view_status: 'open' }
      },
    })

    // 默认在 r2 下隐藏，提示隐藏数量
    expect(await screen.findByTestId('hidden-resolved-count')).toHaveTextContent('更早版本已通过隐藏 1')
    expect(screen.queryByText('r1 已通过的案例')).not.toBeInTheDocument()

    // 勾选“显示历史已通过案例”
    await userEvent.click(screen.getByTestId('toggle-show-resolved'))
    expect(await screen.findByText('r1 已通过的案例')).toBeInTheDocument()

    // 展开查看验证历史
    await userEvent.click(screen.getByRole('button', { name: 'r1 已通过的案例' }))
    expect(await screen.findByText('r1 验证通过')).toBeInTheDocument()

    // 重新打开
    await userEvent.click(screen.getByTestId('reopen-skc_old'))
    await waitFor(() => {
      const call = mocked.calls.find(
        (c) => c.method === 'POST' && c.url.split('?')[0] === '/api/v1/skill-cases/skc_old/reopen',
      )
      expect(call).toBeTruthy()
    })
  })
})
