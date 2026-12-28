import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { HookSpec, JobDraft, NodeTypeInfo } from '../src/api/types'
import {
  getMockNodeCatalogForTesting,
  setMockNodeScopesForTesting,
  validateMockJobForTesting,
} from '../src/api/mock'
import { SchemaForm } from '../src/components/SchemaForm'
import { JobSettingsForm } from '../src/features/job-editor/JobSettingsForm'
import { NodePalette } from '../src/features/job-editor/NodePalette'
import {
  appendArrayItem,
  applySchemaFieldChange,
  getSchemaProperties,
  type JsonSchema,
} from '../src/utils/schema'
import {
  changeHookType,
  defaultHookTypeCode,
  filterNodeTypesByScope,
  hookNodeTypes,
  hookTypeOptions,
  nodeScopePlacementLabel,
  nodeScopes,
  nodeSupportsScope,
  nodeTestModeLabel,
} from '../src/utils/nodeScopes'

function nodeType(overrides: Partial<NodeTypeInfo> & Pick<NodeTypeInfo, 'code'>): NodeTypeInfo {
  const { code, ...rest } = overrides
  return {
    code,
    category: '测试',
    displayName: code,
    description: '',
    version: '1.0.0',
    configSchema: { type: 'object', properties: {} },
    outputs: [],
    docs: '',
    sideEffects: false,
    scopes: ['flow', 'hook'],
    runInTestMode: false,
    available: true,
    error: null,
    plugin: null,
    ...rest,
  }
}

function alertsNotifyType(): NodeTypeInfo {
  const catalogNode = getMockNodeCatalogForTesting().find((item) => item.code === 'alerts.notify')
  if (!catalogNode) throw new Error('缺少演示节点 alerts.notify')
  return nodeType({
    code: catalogNode.code,
    category: '告警',
    displayName: catalogNode.displayName,
    description: '按固定平台文案发送多通道运行告警',
    configSchema: catalogNode.configSchema,
    outputs: ['ok', 'sent', 'failed', 'results'],
    docs: catalogNode.docs,
    sideEffects: true,
    scopes: catalogNode.scopes,
    runInTestMode: catalogNode.runInTestMode,
    available: catalogNode.available,
    plugin: { name: '@epscheduler/plugin-alerts', version: '1.0.0' },
  })
}

function channelsSchema(schema: Record<string, unknown>): JsonSchema {
  const channels = Object.fromEntries(getSchemaProperties(schema)).channels
  if (!channels) throw new Error('configSchema 缺少 channels')
  return channels
}

function draftWithHooks(hooks: HookSpec[]): JobDraft {
  return {
    name: '告警测试作业',
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    schedules: [{ kind: 'manual', timezone: 'Asia/Shanghai' }],
    concurrency: { policy: 'allow', queueLimit: 1, maxParallelNodes: 2 },
    defaultParams: {},
    variableDefs: [],
    retryNum: 1,
    nodeTimeoutSeconds: 60,
    runTimeoutSeconds: 300,
    graph: {
      nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }],
      edges: [],
      hooks,
    },
  }
}

const readSource = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')

describe('节点放置位置与钩子节点过滤（utils/nodeScopes）', () => {
  it('旧数据缺少 scopes 时回退为流程与钩子；显式空数组保持不可放置', () => {
    expect(nodeScopes({})).toEqual(['flow', 'hook'])
    expect(nodeScopes({ scopes: undefined })).toEqual(['flow', 'hook'])
    expect(nodeScopes({ scopes: [] })).toEqual([])
    expect(nodeScopes({ scopes: ['hook'] })).toEqual(['hook'])
    expect(nodeScopes({ scopes: ['flow'] })).toEqual(['flow'])
    expect(nodeScopes({ scopes: ['hook', 'flow', 'hook'] as NodeTypeInfo['scopes'] })).toEqual(['flow', 'hook'])
    expect(nodeScopes(null)).toEqual([])
    expect(nodeSupportsScope({ scopes: ['flow'] }, 'flow')).toBe(true)
    expect(nodeSupportsScope({ scopes: ['flow'] }, 'hook')).toBe(false)
    expect(nodeSupportsScope({}, 'hook')).toBe(true)
  })

  it('按位置过滤节点类型，保留不可用节点供界面置灰展示', () => {
    const flowOnly = nodeType({ code: 'flow.only', scopes: ['flow'] })
    const hookOnly = nodeType({ code: 'hook.only', scopes: ['hook'] })
    const both = nodeType({ code: 'both.node' })
    const unavailable = nodeType({
      code: 'flow.unavailable',
      scopes: ['flow', 'hook'],
      available: false,
      error: '插件异常',
    })
    const all = [flowOnly, hookOnly, both, unavailable]
    expect(filterNodeTypesByScope(all, 'flow').map((item) => item.code)).toEqual([
      'flow.only',
      'both.node',
      'flow.unavailable',
    ])
    expect(filterNodeTypesByScope(all, 'hook').map((item) => item.code)).toEqual([
      'hook.only',
      'both.node',
      'flow.unavailable',
    ])
    expect(hookNodeTypes(all).map((item) => item.code)).toEqual(['hook.only', 'both.node', 'flow.unavailable'])
  })

  it('钩子下拉只包含钩子节点，不可用节点置灰；默认类型取过滤后的首项', () => {
    const flowOnly = nodeType({ code: 'flow.only', displayName: '仅流程', scopes: ['flow'] })
    const hookOnly = nodeType({ code: 'hook.only', displayName: '仅钩子', scopes: ['hook'] })
    const unavailable = nodeType({
      code: 'hook.unavailable',
      displayName: '不可用钩子',
      scopes: ['hook'],
      available: false,
    })
    const both = nodeType({ code: 'both.node', displayName: '两者皆可' })
    const types = [flowOnly, hookOnly, unavailable, both]
    expect(hookTypeOptions(types)).toEqual([
      { value: 'hook.only', label: '仅钩子', disabled: false },
      { value: 'hook.unavailable', label: '不可用钩子（不可用）', disabled: true },
      { value: 'both.node', label: '两者皆可', disabled: false },
    ])
    expect(hookTypeOptions(types).some((option) => option.value === 'flow.only')).toBe(false)
    expect(defaultHookTypeCode(types)).toBe('hook.only')
    expect(defaultHookTypeCode([flowOnly])).toBe('')
    expect(defaultHookTypeCode([])).toBe('')
  })

  it('切换钩子节点类型时清空旧配置；相同类型不清空、不改原对象', () => {
    const hook: HookSpec = {
      event: 'on_failure',
      typeCode: 'alerts.notify',
      title: '失败时通知',
      config: { channels: [{ type: 'webhook', target: 'https://example.com/hook' }] },
    }
    const changed = changeHookType(hook, 'notify.email')
    expect(changed).toEqual({
      event: 'on_failure',
      typeCode: 'notify.email',
      title: '失败时通知',
      config: {},
    })
    expect(changeHookType(hook, 'alerts.notify')).toBe(hook)
    expect(hook.config).toEqual({ channels: [{ type: 'webhook', target: 'https://example.com/hook' }] })
  })

  it('位置与测试运行文案', () => {
    expect(nodeScopePlacementLabel(['flow', 'hook'])).toBe('流程与钩子')
    expect(nodeScopePlacementLabel(['flow'])).toBe('流程')
    expect(nodeScopePlacementLabel(['hook'])).toBe('钩子')
    expect(nodeScopePlacementLabel([])).toBe('不可放置')
    expect(nodeTestModeLabel({ runInTestMode: true })).toBe('会实际执行')
    expect(nodeTestModeLabel({ runInTestMode: false })).toBe('仅预览或跳过，不实际执行')
    expect(nodeTestModeLabel({})).toBe('仅预览或跳过，不实际执行')
  })
})

describe('流程节点面板只展示可用于流程的节点', () => {
  it('排除仅钩子节点，保留仅流程与不可用节点（不可用节点仍渲染但禁用）', () => {
    const flowOnly = nodeType({ code: 'flow.only', displayName: '仅流程', scopes: ['flow'] })
    const hookOnly = nodeType({ code: 'hook.only', displayName: '仅钩子', scopes: ['hook'] })
    const both = nodeType({ code: 'both.node', displayName: '两者皆可' })
    const unavailable = nodeType({
      code: 'flow.unavailable',
      displayName: '不可用流程节点',
      scopes: ['flow', 'hook'],
      available: false,
      error: '插件异常',
    })
    const html = renderToStaticMarkup(
      createElement(NodePalette, {
        nodeTypes: [flowOnly, hookOnly, both, unavailable],
        loading: false,
        error: null,
        onRetry: () => {},
        onAdd: () => {},
      }),
    )
    expect(html).toContain('data-testid="palette-row-flow.only"')
    expect(html).toContain('data-testid="palette-row-both.node"')
    expect(html).toContain('data-testid="palette-row-flow.unavailable"')
    expect(html).toContain('data-testid="palette-item-flow.only"')
    expect(html).not.toContain('palette-row-hook.only')
    expect(html).not.toContain('palette-item-hook.only')
    expect(html).toContain('is-unavailable')
    expect(html).toMatch(/disabled[^>]*data-testid="palette-item-flow\.unavailable"|data-testid="palette-item-flow\.unavailable"[^>]*disabled/)
  })
})

describe('完成后动作使用 SchemaForm 渲染所选节点配置', () => {
  it('alerts.notify 配置按 schema 渲染 channels 字段，并可添加、填写渠道项', () => {
    const notify = alertsNotifyType()
    const channels = channelsSchema(notify.configSchema)
    const items = channels.items as JsonSchema
    const itemProps = Object.fromEntries(getSchemaProperties(items))
    expect(itemProps.type).toMatchObject({
      type: 'string',
      title: '渠道类型',
      enum: ['feishu_group', 'feishu_user', 'webhook'],
    })
    expect(itemProps.target).toMatchObject({ type: 'string', title: '接收目标' })

    // 添加一项：对象项按 schema 默认值生成空对象，再填入渠道类型与目标
    const added = appendArrayItem([], items) as Array<Record<string, unknown>>
    expect(added).toEqual([{}])
    const filled = applySchemaFieldChange(applySchemaFieldChange(added[0], 'type', 'webhook'), 'target', 'https://example.com/hook')
    const config = applySchemaFieldChange({}, 'channels', [filled])
    expect(config).toEqual({ channels: [{ type: 'webhook', target: 'https://example.com/hook' }] })

    const emptyHtml = renderToStaticMarkup(
      createElement(SchemaForm, {
        schema: notify.configSchema,
        value: { channels: [] },
        onChange: () => {},
        idPrefix: 'hook-config-0',
        testIdPrefix: 'settings-hook-config-0',
      }),
    )
    expect(emptyHtml).toContain('通知渠道')
    expect(emptyHtml).toContain('data-testid="settings-hook-config-0-channels"')
    expect(emptyHtml).toContain('data-testid="settings-hook-config-0-channels-add"')

    const filledHtml = renderToStaticMarkup(
      createElement(SchemaForm, {
        schema: notify.configSchema,
        value: config,
        onChange: () => {},
        idPrefix: 'hook-config-0',
        testIdPrefix: 'settings-hook-config-0',
      }),
    )
    expect(filledHtml).toContain('渠道类型')
    expect(filledHtml).toContain('接收目标')
    expect(filledHtml).toContain('data-testid="settings-hook-config-0-channels-type"')
    expect(filledHtml).toContain('data-testid="settings-hook-config-0-channels-target"')
    expect(filledHtml).toContain('value="https://example.com/hook"')
  })

  it('JobSettingsForm 为每个动作渲染 SchemaForm 配置，并保留标题/事件编辑', () => {
    const notify = alertsNotifyType()
    const hook: HookSpec = {
      event: 'on_failure',
      typeCode: 'alerts.notify',
      title: '失败时通知负责人',
      config: { channels: [{ type: 'webhook', target: 'https://example.com/hook' }] },
    }
    const html = renderToStaticMarkup(
      createElement(JobSettingsForm, {
        draft: draftWithHooks([hook]),
        nodeTypes: [
          nodeType({ code: 'flow.only', displayName: '仅流程节点', scopes: ['flow'] }),
          notify,
        ],
        readOnly: false,
        onChange: () => {},
        onInvalidChange: () => {},
      }),
    )
    expect(html).toContain('data-testid="settings-hook-type-0"')
    expect(html).toContain('data-testid="settings-hook-config-0"')
    expect(html).toContain('通知渠道')
    expect(html).toContain('渠道类型')
    expect(html).toContain('接收目标')
    expect(html).toContain('data-testid="settings-hook-config-0-channels-add"')
    expect(html).toContain('失败时通知负责人')
    expect(html).not.toContain('键值对 JSON')

    const readOnlyHtml = renderToStaticMarkup(
      createElement(JobSettingsForm, {
        draft: draftWithHooks([hook]),
        nodeTypes: [notify],
        readOnly: true,
        onChange: () => {},
        onInvalidChange: () => {},
      }),
    )
    expect(readOnlyHtml).toMatch(
      /disabled[^>]*data-testid="settings-hook-config-0-channels-add"|data-testid="settings-hook-config-0-channels-add"[^>]*disabled/,
    )
  })

  it('JobSettingsForm 接线：钩子下拉使用钩子过滤后的选项，新增默认取过滤后首项，切换类型重置配置', () => {
    const source = readSource('../src/features/job-editor/JobSettingsForm.tsx')
    expect(source).toContain('hookTypeOptions(nodeTypes)')
    expect(source).toContain('hookNodeTypes(nodeTypes)')
    expect(source).toContain('defaultHookTypeCode(nodeTypes)')
    expect(source).toContain('changeHookType(hook, typeCode)')
    expect(source).toContain('disabled={selectableHookTypes.length === 0}')
    expect(source).toContain('options={selectableHookOptions}')
    expect(source).toContain('<SchemaForm')
    expect(source).toContain('schema={nodeTypes.find((type) => type.code === hook.typeCode)?.configSchema ?? {}}')
    expect(source).toContain('value={hook.config ?? {}}')
    expect(source).toContain('testIdPrefix={`settings-hook-config-${index}`}')
    expect(source).toContain('disabled={readOnly}')
    expect(source).not.toContain("reportInvalid(`hook-")
    expect(source).not.toContain("key.startsWith('hook-')")
  })

  it('节点目录详情展示可用位置与测试运行行为', () => {
    const source = readSource('../src/pages/CatalogPage.tsx')
    expect(source).toContain('nodeScopePlacementLabel(nodeScopes(selected))')
    expect(source).toContain('nodeTestModeLabel(selected)')
    expect(source).toContain('data-testid="catalog-detail-scopes"')
    expect(source).toContain('data-testid="catalog-detail-test-mode"')
    expect(source).toContain('data-testid={`catalog-card-${node.code}`}')
  })
})

describe('mock：新字段、alerts.notify 与放置位置校验', () => {
  it('演示节点默认声明 both scopes 与 runInTestMode=false；alerts.notify 为两者皆可且测试运行会执行', () => {
    const catalog = getMockNodeCatalogForTesting()
    for (const node of catalog) {
      expect(Array.isArray(node.scopes)).toBe(true)
      expect(node.scopes.length).toBeGreaterThan(0)
      expect(typeof node.runInTestMode).toBe('boolean')
    }
    const notify = catalog.find((item) => item.code === 'alerts.notify')
    expect(notify).toMatchObject({
      displayName: '告警',
      scopes: ['flow', 'hook'],
      runInTestMode: true,
      available: true,
    })
    expect(catalog.filter((item) => item.runInTestMode).map((item) => item.code)).toEqual(['alerts.notify'])
    for (const node of catalog.filter((item) => item.code !== 'alerts.notify')) {
      expect(node.scopes).toEqual(['flow', 'hook'])
      expect(node.runInTestMode).toBe(false)
    }
    const channels = channelsSchema(notify!.configSchema)
    expect(channels).toMatchObject({ type: 'array', title: '通知渠道' })
    expect(channels.items).toMatchObject({ type: 'object', required: ['type', 'target'] })
  })

  it('mock 校验：流程节点拒绝仅钩子节点（node_scope_invalid），钩子拒绝仅流程节点（hook_scope_invalid）', () => {
    const original = setMockNodeScopesForTesting('general.noop', ['hook'])
    try {
      const issues = validateMockJobForTesting('webhook-sync', {
        graph: {
          nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }],
          edges: [],
          hooks: [],
        },
      })
      const scopeIssue = issues.find((issue) => issue.code === 'node_scope_invalid')
      expect(scopeIssue).toMatchObject({ level: 'error', scope: 'node', field: 'typeCode', nodeKey: 'n1' })
      expect(scopeIssue?.message).toContain('空操作')
      expect(scopeIssue?.message).toContain('流程')
      expect(scopeIssue?.message).toContain('钩子')
    } finally {
      setMockNodeScopesForTesting('general.noop', original)
    }

    const originalFlow = setMockNodeScopesForTesting('general.noop', ['flow'])
    try {
      const issues = validateMockJobForTesting('webhook-sync', {
        graph: {
          nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }],
          edges: [],
          hooks: [{ event: 'on_failure', typeCode: 'general.noop', config: {} }],
        },
      })
      const scopeIssue = issues.find((issue) => issue.code === 'hook_scope_invalid')
      expect(scopeIssue).toMatchObject({ level: 'error', scope: 'hook', field: 'graph.hooks' })
      expect(scopeIssue?.message).toContain('空操作')
      expect(scopeIssue?.message).toContain('钩子')
      expect(scopeIssue?.message).toContain('流程')
    } finally {
      setMockNodeScopesForTesting('general.noop', originalFlow)
    }
  })

  it('alerts.notify 流程节点与钩子均通过位置校验，channels 配置满足必填校验', () => {
    const config = { channels: [{ type: 'webhook', target: 'https://example.com/hook' }] }
    const issues = validateMockJobForTesting('webhook-sync', {
      graph: {
        nodes: [{ nodeKey: 'alert_node', typeCode: 'alerts.notify', config }],
        edges: [],
        hooks: [{ event: 'on_failure', typeCode: 'alerts.notify', config }],
      },
    })
    expect(issues.filter((issue) => issue.code === 'node_scope_invalid' || issue.code === 'hook_scope_invalid')).toEqual([])
    expect(issues.filter((issue) => issue.code === 'node_config_required')).toEqual([])
  })
})
