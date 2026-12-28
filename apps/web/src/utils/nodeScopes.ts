import type { HookSpec, NodeTypeInfo } from '../api/types'

export type NodeScope = NodeTypeInfo['scopes'][number]

const FALLBACK_SCOPES: readonly NodeScope[] = ['flow', 'hook']

export interface NodeScopeCarrier {
  scopes?: readonly NodeScope[]
}

/**
 * 节点类型的可用位置。旧接口缺少 scopes 时回退为流程与钩子均可；
 * 显式空数组（异常旧数据）视为不可放置；真实注册时 core 会拒绝空 scopes。
 */
export function nodeScopes(type: NodeScopeCarrier | null | undefined): NodeScope[] {
  if (!type) return []
  const raw: unknown = type.scopes
  if (!Array.isArray(raw)) return [...FALLBACK_SCOPES]
  return FALLBACK_SCOPES.filter((scope) => raw.includes(scope))
}

export function nodeSupportsScope(type: NodeScopeCarrier | null | undefined, scope: NodeScope): boolean {
  return nodeScopes(type).includes(scope)
}

/** 按放置位置过滤节点类型；不可用节点仍保留，由调用方置灰并说明原因。 */
export function filterNodeTypesByScope<T extends NodeScopeCarrier>(nodeTypes: readonly T[], scope: NodeScope): T[] {
  return nodeTypes.filter((type) => nodeSupportsScope(type, scope))
}

export function nodeScopePlacementLabel(scopes: readonly NodeScope[]): string {
  const hasFlow = scopes.includes('flow')
  const hasHook = scopes.includes('hook')
  if (hasFlow && hasHook) return '流程与钩子'
  if (hasFlow) return '流程'
  if (hasHook) return '钩子'
  return '不可放置'
}

export function nodeTestModeLabel(type: { runInTestMode?: boolean } | null | undefined): string {
  return type?.runInTestMode === true ? '会实际执行' : '仅预览或跳过，不实际执行'
}

export function hookNodeTypes(nodeTypes: readonly NodeTypeInfo[]): NodeTypeInfo[] {
  return filterNodeTypesByScope(nodeTypes, 'hook')
}

export function hookTypeOptions(
  nodeTypes: readonly NodeTypeInfo[],
): Array<{ value: string; label: string; disabled: boolean }> {
  return hookNodeTypes(nodeTypes).map((type) => ({
    value: type.code,
    label: `${type.displayName}${type.available ? '' : '（不可用）'}`,
    disabled: !type.available,
  }))
}

/** 新建完成后动作时的默认节点类型：取钩子节点列表首项；没有钩子节点时为空串（添加按钮禁用）。 */
export function defaultHookTypeCode(nodeTypes: readonly NodeTypeInfo[]): string {
  return hookNodeTypes(nodeTypes)[0]?.code ?? ''
}

/** 切换钩子的动作节点时重置配置，避免把上一个节点的字段带到新节点。 */
export function changeHookType(hook: HookSpec, typeCode: string): HookSpec {
  if (hook.typeCode === typeCode) return hook
  return { ...hook, typeCode, config: {} }
}
