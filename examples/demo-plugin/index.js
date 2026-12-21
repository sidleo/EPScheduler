// Single-package plugin template. The default export is a Cordis plugin:
// `inject` waits for the host `nodes` service and `ctx.effect` guarantees the
// registration is removed when the plugin fiber unloads.

export const name = 'demo'
export const inject = ['nodes']

const PLUGIN = { name: '@example/eps-plugin-demo', version: '0.1.0' }

const definition = {
  code: 'demo.echo',
  category: 'demo',
  displayName: '回显示例',
  description: '把 config.message 与运行参数 params.name 拼接后输出，演示纯计算节点的测试通道行为',
  version: '0.1.0',
  plugin: PLUGIN,
  outputs: ['data', 'value'],
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '回显配置',
    properties: {
      message: {
        type: 'string',
        title: '问候语',
        description: '输出文本的前半部分，默认 "hello"',
        default: 'hello',
      },
    },
  },
  docs: [
    '## 回显示例（demo.echo）',
    '',
    '把 `config.message`（默认 `hello`）与参数 `params.name`（默认 `world`）拼成 `"<message>, <name>!"`。',
    '',
    '- 输出 `{ data: { text, mode }, value: text }`：`data.text` / `value` 是拼接后的文本，`data.mode` 是 `test` 或 `real`。',
    '- 纯计算节点（`sideEffects: false`）：测试通道正常执行并返回真实结果。',
    '- 配置：`message`（可选，默认 `hello`）；运行参数 `params.name`（可选，默认 `world`）。',
  ].join('\n'),
  execute(input) {
    const config = input.config ?? {}
    const message = typeof config.message === 'string' && config.message !== '' ? config.message : 'hello'
    const name = typeof input.params?.name === 'string' && input.params.name !== '' ? input.params.name : 'world'
    const text = `${message}, ${name}!`
    return { data: { text, mode: input.mode }, value: text }
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.nodes.register(definition), 'demo:demo.echo')
}

export default { name, inject, apply }
