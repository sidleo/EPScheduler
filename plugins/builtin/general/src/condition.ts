import type { Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { hasOwn, isPlainObject, truncate } from './util.js'

/** Operators supported by `general.condition` (legacy `key/rules` shape). */
export const CONDITION_OPERATORS = ['eq', 'ne', 'in', 'contains', 'gt', 'gte', 'lt', 'lte', 'regex', 'truthy', 'falsy'] as const
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number]

const OP_ALIASES: Record<string, ConditionOperator> = {
  '==': 'eq',
  '!=': 'ne',
  '>': 'gt',
  '>=': 'gte',
  '<': 'lt',
  '<=': 'lte',
  'not_in': 'ne',
  regexp: 'regex',
  match: 'regex',
}

export function normalizeConditionOp(op: unknown, fallback: ConditionOperator = 'eq'): string {
  if (op === undefined || op === null || op === '') return fallback
  const key = String(op).trim()
  return OP_ALIASES[key] ?? key
}

export interface ConditionRule {
  op?: string
  value?: unknown
  branch: string | null
}

export interface ConditionBranch {
  name?: string | null
  branch?: string | null
  selector?: string
  compare?: string
  value?: unknown
  output?: unknown
}

/** Legacy `key/rules` shape (also produced by older general.condition configs). */
export interface ConditionRulesConfig {
  key: string
  rules: ConditionRule[]
  default_branch?: string | null
}

/** Branch shape used by migrated/older configs: `{ selector, compare, value, branches, defaultBranch, defaultOutput }`. */
export interface ConditionBranchesConfig {
  selector?: string
  compare?: string
  value?: unknown
  branches?: ConditionBranch[]
  defaultBranch?: string | null
  defaultOutput?: unknown
}

export type ConditionConfig = Partial<ConditionRulesConfig & ConditionBranchesConfig>

export interface ConditionRulesOutput {
  _branch: string | null
  _value: unknown
}

export interface ConditionBranchesOutput {
  branch: string | null
  _branch: string | null
  data: unknown
  value: unknown
  [key: string]: unknown
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => hasOwn(b, key) && deepEqual(a[key], b[key]))
  }
  return false
}

/** Legacy eq/ne are loose: numbers and strings compare as strings; objects compare structurally. */
export function looseEqual(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return (actual === null || actual === undefined) && (expected === null || expected === undefined)
  }
  if (isPlainObject(actual) || Array.isArray(actual) || isPlainObject(expected) || Array.isArray(expected)) {
    return deepEqual(actual, expected)
  }
  return String(actual) === String(expected)
}

function numeric(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return Number.NaN
}

function testRule(op: string, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case 'eq':
      return looseEqual(actual, expected)
    case 'ne':
      return !looseEqual(actual, expected)
    case 'in':
      return Array.isArray(expected) && expected.some((item) => looseEqual(actual, item))
    case 'contains':
      if (typeof actual === 'string') return actual.includes(String(expected ?? ''))
      if (Array.isArray(actual)) return actual.some((item) => looseEqual(item, expected))
      return false
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const left = numeric(actual)
      const right = numeric(expected)
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false
      if (op === 'gt') return left > right
      if (op === 'gte') return left >= right
      if (op === 'lt') return left < right
      return left <= right
    }
    case 'regex': {
      if (typeof expected !== 'string') return false
      return new RegExp(expected).test(actual === null || actual === undefined ? '' : String(actual))
    }
    case 'truthy':
      return Boolean(actual)
    case 'falsy':
      return !actual
    default:
      return false
  }
}

function isRulesShape(config: ConditionConfig): boolean {
  return Array.isArray(config.rules) || typeof config.key === 'string'
}

function isBranchesShape(config: ConditionConfig): boolean {
  return Array.isArray(config.branches) || typeof config.selector === 'string' || typeof config.defaultBranch === 'string'
}

export function conditionOutputsFromConfig(config: unknown): string[] {
  const typed = (config ?? {}) as ConditionConfig
  if (isBranchesShape(typed) && !isRulesShape(typed)) return ['branch', '_branch', 'data', 'value']
  return ['_branch', '_value']
}

function validateOpAndValue(
  opRaw: unknown,
  value: unknown,
  field: string,
  push: (message: string, field?: string) => void,
): void {
  const op = normalizeConditionOp(opRaw)
  if (!(CONDITION_OPERATORS as readonly string[]).includes(op)) {
    push(`不支持的比较运算符: ${String(opRaw)}`, `${field}.op`)
    return
  }
  if (op === 'in' && !Array.isArray(value)) push('in 运算的 value 必须是数组', `${field}.value`)
  if (op === 'regex') {
    if (typeof value !== 'string' || value === '') push('regex 运算的 value 必须是非空正则字符串', `${field}.value`)
    else {
      try {
        new RegExp(value)
      } catch {
        push(`regex 的 value 不是合法正则表达式: ${value}`, `${field}.value`)
      }
    }
  }
  if (['gt', 'gte', 'lt', 'lte'].includes(op) && (typeof value !== 'number' || !Number.isFinite(value))) {
    push(`${op} 运算的 value 必须是数字`, `${field}.value`)
  }
}

export const conditionNode: NodeDefinition<ConditionConfig, ConditionRulesOutput | ConditionBranchesOutput> = {
  code: 'general.condition',
  category: CATEGORY,
  displayName: '条件判断',
  description: '按变量路径取值并匹配规则，输出分支名供下游边条件路由；兼容 key/rules 与 selector/branches 两种旧配置形状',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: conditionOutputsFromConfig,
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '条件判断配置',
    description: '支持两种形状：{ key, rules, default_branch? } 或 { selector, compare?, value?, branches?, defaultBranch?, defaultOutput? }',
    properties: {
      // ---- key/rules shape ----
      key: {
        type: 'string',
        minLength: 1,
        title: '取值路径（key/rules 形状）',
        description: '在运行时变量 scope 上按点路径取值（如 params.env、A._result.status、data.items.0.id，支持数组下标）',
        'x-help': '从哪里取值（点路径），如 data.status 或 params.env。',
      },
      rules: {
        type: 'array',
        title: '规则列表（key/rules 形状）',
        description: '按顺序匹配，命中第一条即输出其 branch；op 默认 eq',
        'x-help': '规则数组，如 [{"op":"eq","value":"prod","branch":"prod"}]；按序命中首个。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: {
              type: 'string',
              title: '比较运算',
              description: 'eq（默认，宽松等值）、ne、in（value 为数组）、contains、gt/gte/lt/lte（按数值）、regex（search）、truthy、falsy',
              'x-help': '比较方式，默认 eq；可选 ne、in、contains、regex 等。',
              default: 'eq',
            },
            value: {
              title: '比较值',
              description: '与 key 取到的值比较的右操作数',
              'x-help': '比较目标值；op=in 用数组，regex 用正则字符串。',
            },
            branch: {
              type: ['string', 'null'],
              title: '分支名',
              description: '命中后输出到 _branch，可为字符串、空串或 null',
              'x-help': '命中后输出到 _branch 的分支名，如 "yes"。',
            },
          },
          required: ['branch'],
        },
      },
      default_branch: {
        type: ['string', 'null'],
        title: '默认分支（key/rules 形状）',
        description: '所有规则都未命中时输出的 _branch；为空时输出 null',
        'x-help': '可选：所有规则都未命中时输出的分支名，留空则输出 null。',
      },
      // ---- selector/branches shape ----
      selector: {
        type: 'string',
        title: '取值路径（selector/branches 形状）',
        description: '在运行时变量 scope 上按点路径取值，如 params.send_card；每条分支可用自己的 selector 覆盖',
        'x-help': '从哪里取值（点路径），如 data.status 或 params.send_card。',
      },
      compare: {
        type: 'string',
        title: '比较运算（selector/branches 形状）',
        description: 'eq（默认）、ne、in、contains、gt/gte/lt/lte、regex、truthy、falsy 及 == != > >= < <= 别名',
        'x-help': '比较方式：eq 等于、ne 不等于、contains 包含、regex 正则。',
        default: 'eq',
      },
      value: {
        title: '比较值（selector/branches 形状）',
        description: '顶层比较右操作数；分支可用自己的 value 覆盖',
        'x-help': '与取值比较的目标值；如 op=in 时填数组。',
      },
      branches: {
        type: 'array',
        title: '分支规则（selector/branches 形状）',
        description: '按顺序求值，命中第一条匹配的规则；输出顶层 branch 为其 name',
        'x-help': '分支数组，如 [{"name":"ok","value":"成功"}]；按序命中首个。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: {
              type: ['string', 'null'],
              title: '分支名',
              description: '命中后输出到顶层 branch（及 _branch 别名）',
              'x-help': '命中后输出的分支名，如 "ok"。',
            },
            branch: {
              type: ['string', 'null'],
              title: '分支名别名',
              description: 'name 的兼容别名',
              'x-help': 'name 的兼容别名，建议优先填写 name。',
            },
            selector: {
              type: 'string',
              title: '取值路径',
              description: '覆盖顶层 selector',
              'x-help': '可选：覆盖顶层取值路径，如 A.status。',
            },
            compare: {
              type: 'string',
              title: '比较运算',
              description: '覆盖顶层 compare',
              'x-help': '可选：覆盖顶层比较方式，如 eq。',
            },
            value: { title: '比较值', description: '覆盖顶层 value', 'x-help': '可选：覆盖顶层比较值。' },
            output: {
              title: '分支输出',
              description: '命中后作为节点输出（对象字段会展开到顶层，并放入 data/value）',
              'x-help': '命中后作为节点输出，如 {"result":"ok"}；字段会展开。',
            },
          },
        },
      },
      defaultBranch: {
        type: ['string', 'null'],
        title: '默认分支（selector/branches 形状）',
        description: '全部未命中时的顶层 branch；为空则 null',
        'x-help': '可选：全部分支未命中时输出的分支名，留空则输出 null。',
      },
      defaultOutput: {
        title: '默认输出（selector/branches 形状）',
        description: '全部未命中时作为节点输出（对象字段会展开到顶层，并放入 data/value）',
        'x-help': '可选：全部未命中时使用的输出，如 {"status":"fallback"}。',
      },
    },
  },
  docs: [
    '## 条件判断（general.condition）',
    '',
    '同时兼容两种旧配置形状（不能混用）：',
    '',
    '### 形状一：key / rules（旧 `_branch`/`_value` 语义）',
    '- `key`（必填）是在运行时变量 scope 上按点路径取值（支持数组下标），如 `params.env`、`A._result.status`、`A.data.items.0.id`。',
    '- `rules`（必填）每项 `{ op?, value?, branch }`，按顺序匹配命中第一条。`op` 默认 `eq`，支持 eq/ne（宽松等值：数字与字符串按 str 比较；对象/数组结构比较）、in（value 为数组）、contains、gt/gte/lt/lte（按数值）、regex（search）、truthy、falsy。',
    '- 输出**仅** `_branch`（命中规则的 branch，可为空串/null；未命中为 `default_branch`，为空则 null）与 `_value`（key 在 scope 中取到的实际值）。',
    '- 校验：无规则且无默认分支 warning；重复 branch、in 非数组、大小比较非数字、regex 非法、未知 op error。',
    '',
    '### 形状二：selector / branches',
    '- `selector` 是变量路径；`compare` 默认 `eq`；`value` 为顶层比较值；`branches` 每项 `{ name?, branch?, selector?, compare?, value?, output? }`（未写的字段回退到顶层）。',
    '- 按顺序匹配，命中第一条：顶层 `branch` 与 `_branch` 为分支名；`output` 为对象时其字段展开到输出顶层，同时 `data`/`value` 等于 `output`（未提供 `output` 时为 null）。',
    '- 全部未命中：`branch`/`_branch` 为 `defaultBranch`（为空则 null）；`defaultOutput` 按同样规则展开为输出、`data`/`value`。',
    '',
    '边条件可直接写分支名（如 `send`），运行器读取源节点输出顶层的 `branch`（否则 `_branch`）做严格相等匹配。',
    '纯计算节点（`sideEffects: false`）：测试通道正常执行并返回真实结果。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string, level: Issue['level'] = 'error'): void => {
      issues.push({
        level,
        code: 'invalid-condition-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    const typed = (config ?? {}) as ConditionConfig
    const rulesShape = isRulesShape(typed)
    const branchesShape = isBranchesShape(typed)
    if (rulesShape && branchesShape) {
      push('不能同时混用 key/rules 与 selector/branches 两种配置形状')
      return issues
    }
    if (!rulesShape && !branchesShape) {
      push('必须提供 key+rules 或 selector+branches 之一')
      return issues
    }

    if (rulesShape) {
      if (typeof typed.key !== 'string' || typed.key.trim() === '') push('必须提供 key（变量路径）', 'key')
      const rules = Array.isArray(typed.rules) ? typed.rules : null
      if (rules === null) push('rules 必须是数组', 'rules')
      const defaultBranch = typed.default_branch
      if (defaultBranch !== undefined && defaultBranch !== null && typeof defaultBranch !== 'string') {
        push('default_branch 必须是字符串或 null', 'default_branch')
      }
      if (rules !== null) {
        if (rules.length === 0 && (defaultBranch === undefined || defaultBranch === null || defaultBranch === '')) {
          issues.push({
            level: 'warning',
            code: 'condition-no-branch',
            message: 'rules 为空且未设置 default_branch，该节点永远输出 _branch=null',
            nodeKey: ctx.nodeKey,
            scope: 'node',
          })
        }
        const seenBranches = new Map<string, number>()
        rules.forEach((rule, index) => {
          const field = `rules[${index}]`
          if (!isPlainObject(rule)) {
            push('每条规则必须是对象', field)
            return
          }
          if (!hasOwn(rule, 'branch')) push('规则缺少 branch', `${field}.branch`)
          else if (rule.branch !== null && typeof rule.branch !== 'string') push('branch 必须是字符串或 null', `${field}.branch`)
          validateOpAndValue(rule.op, rule.value, field, push)
          if (typeof rule.branch === 'string' && rule.branch !== '') {
            const previous = seenBranches.get(rule.branch)
            if (previous !== undefined) push(`branch "${rule.branch}" 重复（与 rules[${previous}] 冲突）`, `${field}.branch`)
            else seenBranches.set(rule.branch, index)
          }
        })
      }
      return issues
    }

    // selector/branches shape
    if (typeof typed.selector !== 'string' || typed.selector.trim() === '') push('必须提供 selector（变量路径）', 'selector')
    if (typed.defaultBranch !== undefined && typed.defaultBranch !== null && typeof typed.defaultBranch !== 'string') {
      push('defaultBranch 必须是字符串或 null', 'defaultBranch')
    }
    const branches = typed.branches
    if (branches !== undefined && !Array.isArray(branches)) push('branches 必须是数组', 'branches')
    const list = Array.isArray(branches) ? branches : []
    if (list.length === 0 && (typed.defaultBranch === undefined || typed.defaultBranch === null || typed.defaultBranch === '')) {
      issues.push({
        level: 'warning',
        code: 'condition-no-branch',
        message: 'branches 为空且未设置 defaultBranch，该节点永远输出 branch=null',
        nodeKey: ctx.nodeKey,
        scope: 'node',
      })
    }
    const seenNames = new Map<string, number>()
    list.forEach((branch, index) => {
      const field = `branches[${index}]`
      if (!isPlainObject(branch)) {
        push('每条分支必须是对象', field)
        return
      }
      const name = branch.name ?? branch.branch
      if (typeof name !== 'string' || name === '') push('分支必须提供非空 name（或 branch 别名）', `${field}.name`)
      else {
        const previous = seenNames.get(name)
        if (previous !== undefined) push(`branch "${name}" 重复（与 branches[${previous}] 冲突）`, `${field}.name`)
        else seenNames.set(name, index)
      }
      if (branch.selector !== undefined && (typeof branch.selector !== 'string' || branch.selector.trim() === '')) {
        push('selector 必须是非空字符串', `${field}.selector`)
      }
      const effectiveValue = hasOwn(branch, 'value') ? branch.value : typed.value
      validateOpAndValue(branch.compare ?? typed.compare, effectiveValue, field, push)
    })
    validateOpAndValue(typed.compare, typed.value, 'config', push)
    return issues
  },
  execute(input, ctx) {
    const config = (input.config ?? {}) as ConditionConfig
    const rulesShape = isRulesShape(config)
    const branchesShape = isBranchesShape(config)

    if (rulesShape && !branchesShape) {
      const key = typeof config.key === 'string' ? config.key.trim() : ''
      if (key === '') throw new Error('general.condition 需要 key（变量路径）')
      const actual = input.resolveVariable(key.replace(/^\$\./, ''))
      const rules = Array.isArray(config.rules) ? config.rules : []
      for (const rule of rules) {
        const op = normalizeConditionOp(rule?.op)
        if (!(CONDITION_OPERATORS as readonly string[]).includes(op)) {
          throw new Error(`general.condition 不支持的比较运算符: ${String(rule?.op)}`)
        }
        if (testRule(op, actual, rule?.value)) {
          const branch = rule?.branch === undefined ? null : rule.branch
          ctx.logger.info(`条件命中 ${key}（op=${op}）→ _branch=${JSON.stringify(branch)}`)
          return { _branch: branch, _value: actual === undefined ? null : actual }
        }
      }
      const fallback = typeof config.default_branch === 'string' ? config.default_branch : null
      ctx.logger.info(`条件未命中 ${key} → 默认分支 ${JSON.stringify(fallback)}（值: ${truncate(JSON.stringify(actual ?? null), 120)}）`)
      return { _branch: fallback, _value: actual === undefined ? null : actual }
    }

    // selector/branches shape: branch (top-level) + _branch alias + expanded output/data/value.
    const resolveSelector = (selector: string | undefined): unknown => {
      if (typeof selector !== 'string' || selector.trim() === '') {
        throw new Error('general.condition 需要 selector（变量路径）')
      }
      return input.resolveVariable(selector.trim().replace(/^\$\./, ''))
    }
    const branches = Array.isArray(config.branches) ? config.branches : []
    const buildOutput = (branchName: string | null, payload: unknown): ConditionBranchesOutput => {
      const expanded = isPlainObject(payload) ? payload : {}
      const value = payload === undefined ? null : payload
      return { ...expanded, branch: branchName, _branch: branchName, data: value, value }
    }
    for (const branch of branches) {
      if (typeof branch !== 'object' || branch === null || Array.isArray(branch)) continue
      const typedBranch = branch as ConditionBranch
      const selector = typedBranch.selector ?? config.selector
      const actual = resolveSelector(selector)
      const op = normalizeConditionOp(typedBranch.compare ?? config.compare)
      if (!(CONDITION_OPERATORS as readonly string[]).includes(op)) {
        throw new Error(`general.condition 不支持的比较运算符: ${String(typedBranch.compare ?? config.compare)}`)
      }
      const expected = hasOwn(typedBranch, 'value') ? typedBranch.value : config.value
      if (testRule(op, actual, expected)) {
        const branchName = (typedBranch.name ?? typedBranch.branch ?? null) as string | null
        ctx.logger.info(`条件命中分支 ${JSON.stringify(branchName)}（selector=${selector ?? ''}）`)
        return buildOutput(branchName === undefined ? null : branchName, typedBranch.output)
      }
    }
    const fallback = typeof config.defaultBranch === 'string' ? config.defaultBranch : null
    ctx.logger.info(`条件未命中任何分支 → 默认分支 ${JSON.stringify(fallback)}`)
    return buildOutput(fallback, config.defaultOutput)
  },
}
