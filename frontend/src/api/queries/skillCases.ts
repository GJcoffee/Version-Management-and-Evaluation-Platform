import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../client'
import { assetKeys } from './assets'

export type CasePolarity = 'positive' | 'negative'
export type CaseVisibility = 'active' | 'unresolved' | 'resolved' | 'all'
export type VerificationStatus = 'passed' | 'failed' | 'error' | 'reopened'
export type VerificationMode = 'eval_run' | 'mcp' | 'manual'
export type CaseViewStatus = 'open' | 'passed_in_rev' | 'hidden_resolved' | 'pinned_passed'

export interface SkillCaseVerificationOut {
  id: string
  case_id: string
  asset_rev_id: string
  asset_rev: number
  status: VerificationStatus
  mode: VerificationMode
  eval_run_id: string | null
  eval_item_id: string | null
  session_id: string | null
  score: number | null
  summary: string | null
  created_at: string
}

export interface SkillCaseOut {
  id: string
  asset_id: string
  polarity: CasePolarity
  title: string
  input: { turns: string[]; [k: string]: unknown }
  actual_output: string | null
  expected: unknown
  feedback: string | null
  rubric: unknown
  tags: string[]
  pinned: boolean
  source: Record<string, unknown>
  created_at_rev: number
  resolved_at_rev: number | null
  resolved_verification_id: string | null
  resolved_at: string | null
  archived: boolean
  created_at: string
  updated_at: string
  view_status: CaseViewStatus
  latest_verification: SkillCaseVerificationOut | null
}

export interface SkillCaseListOut {
  asset_id: string
  asset_name: string
  rev: number
  latest_rev: number
  counts: {
    active: number
    open: number
    positive: number
    negative: number
    passed_in_rev: number
    hidden_resolved: number
    pinned: number
    total: number
  }
  items: SkillCaseOut[]
}

export interface SkillCaseListParams {
  rev?: number
  polarity?: CasePolarity | ''
  visibility?: CaseVisibility
  q?: string
  tag?: string
  include_archived?: boolean
}

export interface SkillCaseCreateIn {
  polarity: CasePolarity
  title: string
  input: string | string[] | { turns: string[] }
  actual_output?: string | null
  expected?: unknown
  feedback?: string | null
  rubric?: unknown
  tags?: string[]
  pinned?: boolean
  rev?: number
  source?: Record<string, unknown>
}

export interface SkillCaseUpdateIn {
  polarity?: CasePolarity
  title?: string
  input?: string | string[] | { turns: string[] }
  actual_output?: string | null
  expected?: unknown
  feedback?: string | null
  rubric?: unknown
  tags?: string[]
  pinned?: boolean
  archived?: boolean
}

export interface SkillCaseVerifyReportIn {
  mode: 'report'
  target_rev?: number
  source?: 'manual' | 'mcp'
  results: Array<{
    case_id: string
    status: 'passed' | 'failed' | 'error'
    score?: number | null
    summary?: string | null
    session_id?: string | null
  }>
}

export interface SkillCaseVerifyEvalIn {
  mode: 'eval'
  target_rev?: number
  case_ids?: string[]
  version: string
  evaluators?: Array<Record<string, unknown>>
  repeats?: number
  concurrency?: number
  environment?: 'production' | 'test'
  name?: string
}

export interface SkillCaseVerifyOut {
  mode: 'report' | 'eval'
  target_rev: number
  asset_rev_id: string
  passed: number
  failed: number
  errors: number
  verifications: SkillCaseVerificationOut[]
  eval_run_id: string | null
  dataset_ref: string | null
  case_count: number
}

export const skillCaseKeys = {
  all: ['skill-cases'] as const,
  list: (assetId: string, params: SkillCaseListParams) => [...skillCaseKeys.all, 'list', assetId, params] as const,
  asset: (assetId: string) => [...skillCaseKeys.all, 'list', assetId] as const,
  verifications: (caseId: string) => [...skillCaseKeys.all, 'verifications', caseId] as const,
}

export function useSkillCases(assetId: string | undefined, params: SkillCaseListParams = {}, enabled = true) {
  return useQuery({
    queryKey: skillCaseKeys.list(assetId ?? '', params),
    queryFn: () =>
      api.get<SkillCaseListOut>(`/assets/${assetId}/cases`, {
        query: {
          rev: params.rev,
          polarity: params.polarity || undefined,
          visibility: params.visibility ?? 'active',
          q: params.q || undefined,
          tag: params.tag || undefined,
          include_archived: params.include_archived || undefined,
        },
      }),
    enabled: !!assetId && enabled,
  })
}

export function useSkillCaseVerifications(caseId: string | undefined, enabled = false) {
  return useQuery({
    queryKey: skillCaseKeys.verifications(caseId ?? ''),
    queryFn: () => api.get<SkillCaseVerificationOut[]>(`/skill-cases/${caseId}/verifications`),
    enabled: !!caseId && enabled,
  })
}

export function useCreateSkillCase() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ assetId, body }: { assetId: string; body: SkillCaseCreateIn }) =>
      api.post<SkillCaseOut>(`/assets/${assetId}/cases`, { body }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: skillCaseKeys.asset(vars.assetId) })
    },
  })
}

export function useUpdateSkillCase() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ caseId, body }: { caseId: string; body: SkillCaseUpdateIn }) =>
      api.patch<SkillCaseOut>(`/skill-cases/${caseId}`, { body }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: skillCaseKeys.asset(data.asset_id) })
    },
  })
}

export function useDeleteSkillCase() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ caseId }: { caseId: string; assetId: string }) => api.delete(`/skill-cases/${caseId}`),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: skillCaseKeys.asset(vars.assetId) })
    },
  })
}

export function useVerifySkillCases() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ assetId, body }: { assetId: string; body: SkillCaseVerifyReportIn | SkillCaseVerifyEvalIn }) =>
      api.post<SkillCaseVerifyOut>(`/assets/${assetId}/cases/verify`, { body }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: skillCaseKeys.asset(vars.assetId) })
      void qc.invalidateQueries({ queryKey: skillCaseKeys.all })
      void qc.invalidateQueries({ queryKey: assetKeys.all })
    },
  })
}

export function useReopenSkillCase() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ caseId, rev, reason }: { caseId: string; rev?: number; reason?: string }) =>
      api.post<SkillCaseOut>(`/skill-cases/${caseId}/reopen`, { body: { rev, reason, mode: 'manual' } }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: skillCaseKeys.asset(data.asset_id) })
      void qc.invalidateQueries({ queryKey: skillCaseKeys.verifications(data.id) })
    },
  })
}
