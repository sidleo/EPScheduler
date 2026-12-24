import type { NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { isPlainObject, sleep } from './util.js'

export interface NoopConfig {
  message?: string
  sleep_seconds?: number
  output?: unknown
}

/**
 * Legacy `general.noop` returns the configured `output` object directly, so
 * its produced keys are dynamic. Non-object outputs are wrapped as `{ value }`.
 */
export function noopOutputsFromConfig(config: unknown): string[] {
  const output = (config as NoopConfig | undefined)?.output
  if (isPlainObject(output)) {
    const keys = Object.keys(output)
    if (keys.length > 0) return keys
  }
  return ['value']
}

export const noopNode: NodeDefinition<NoopConfig, Record<string, unknown>> = {
  code: 'general.noop',
  category: CATEGORY,
  displayName: '空操作',
  description: '等待指定秒数并把 output 原样输出；message 写入日志。常用于调试、占位或连接上下游',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: noopOutputsFromConfig,
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '空操作配置',
    properties: {
      message: {
        type: 'string',
        title: '消息',
        description: '写入节点运行日志的消息',
        default: '',
      },
      sleep_seconds: {
        type: 'number',
        minimum: 0,
        title: '休眠秒数',
        description: '等待时长（秒），可被停止/超时信号取消；默认 0',
        'x-help': '等待秒数；运行被停止时会提前结束。',
        default: 0,
      },
      output: {
        title: '输出',
        description:
          '原样作为节点输出。为 JSON 对象时其字段就是输出字段（outputs 动态取字段名）；其他类型包装为 { value: output }。省略时输出 { value: message 或 null }',
        'x-help': '输出内容：对象会展开为多个字段，其他值放在 value 中。',
      },
    },
  },
  docs: [
    '## 空操作（general.noop）',
    '',
    '兼容旧版配置字段：`message`、`sleep_seconds`、`output`（均可选）。',
    '',
    '- 先把 `message` 写入日志（非空时），再可取消地等待 `sleep_seconds` 秒（默认 0）。',
    '- `output` 为 JSON 对象时，节点输出就是该对象（浅拷贝），输出字段随配置动态变化（`outputsFromConfig` 返回其键）。',
    '- `output` 为数组/字符串/数字/布尔/null 或省略时，输出 `{ value: output }`（省略时 `value` 为 `message`，空消息为 `null`）。',
    '- 纯计算节点（`sideEffects: false`）：测试通道与真实通道都正常执行并返回真实结果。',
  ].join('\n'),
  async execute(input, ctx) {
    const config = input.config ?? {}
    const message = typeof config.message === 'string' ? config.message : ''
    const seconds =
      typeof config.sleep_seconds === 'number' && Number.isFinite(config.sleep_seconds) && config.sleep_seconds > 0
        ? config.sleep_seconds
        : 0
    if (message !== '') ctx.logger.info(message)
    if (seconds > 0) await sleep(seconds * 1000, ctx.signal)
    const output = config.output
    if (isPlainObject(output)) {
      const keys = Object.keys(output)
      if (keys.length > 0) return { ...output }
    }
    return { value: output === undefined ? (message === '' ? null : message) : output }
  },
}
