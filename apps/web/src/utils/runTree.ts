import type { RunSummary } from '../api/types'

export interface RunParentRef {
  jobCode: string
  runSeq: number
  nodeKey: string | null
}

/** 取运行的父运行引用；字段缺失、为空或 runSeq 非法时返回 null（兼容旧版响应）。 */
export function runParentOf(
  run: Pick<RunSummary, 'parentJobCode' | 'parentRunSeq' | 'parentNodeKey'> | null | undefined,
): RunParentRef | null {
  if (!run) return null
  const parentJobCode = run.parentJobCode
  const parentRunSeq = run.parentRunSeq
  if (typeof parentJobCode !== 'string' || parentJobCode.trim() === '') return null
  if (typeof parentRunSeq !== 'number' || !Number.isInteger(parentRunSeq) || parentRunSeq < 1) return null
  const nodeKey = typeof run.parentNodeKey === 'string' && run.parentNodeKey.trim() !== '' ? run.parentNodeKey : null
  return { jobCode: parentJobCode, runSeq: parentRunSeq, nodeKey }
}

/** 运行详情的路由路径（jobCode 与 runSeq 统一编码）。 */
export function runPath(jobCode: string, runSeq: number): string {
  return `/runs/${encodeURIComponent(jobCode)}/${runSeq}`
}
