export const name = 'alpha'
export const inject = ['nodes']

const definition = {
  code: 'alpha.hello',
  category: 'demo',
  displayName: 'Alpha 问候',
  description: '返回一句问候文本，演示多插件仓库中的纯计算节点',
  version: '0.1.0',
  plugin: { name: '@example/eps-plugin-alpha', version: '0.1.0' },
  outputs: ['data', 'value'],
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: 'Alpha 问候配置',
    properties: {
      who: {
        type: 'string',
        title: '称呼',
        description: '问候对象，默认 world',
        default: 'world',
      },
    },
  },
  docs: '## Alpha 问候（alpha.hello）\n\n配置 `who`（默认 `world`），输出 `{ data: { text }, value }`，其中 `text = "hello, <who>!"`。',
  execute(input) {
    const who = typeof input.config?.who === 'string' && input.config.who !== '' ? input.config.who : 'world'
    const text = `hello, ${who}!`
    return { data: { text }, value: text }
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.nodes.register(definition), 'alpha:alpha.hello')
}

export default { name, inject, apply }
