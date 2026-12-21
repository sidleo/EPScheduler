export const name = 'beta'
export const inject = ['nodes']

const definition = {
  code: 'beta.bye',
  category: 'demo',
  displayName: 'Beta 告别',
  description: '返回一句告别文本，演示多插件仓库中的纯计算节点',
  version: '0.2.0',
  plugin: { name: '@example/eps-plugin-beta', version: '0.2.0' },
  outputs: ['data', 'value'],
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: 'Beta 告别配置',
    properties: {
      who: {
        type: 'string',
        title: '称呼',
        description: '告别对象，默认 world',
        default: 'world',
      },
    },
  },
  docs: '## Beta 告别（beta.bye）\n\n配置 `who`（默认 `world`），输出 `{ data: { text }, value }`，其中 `text = "bye, <who>!"`。',
  execute(input) {
    const who = typeof input.config?.who === 'string' && input.config.who !== '' ? input.config.who : 'world'
    const text = `bye, ${who}!`
    return { data: { text }, value: text }
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.nodes.register(definition), 'beta:beta.bye')
}

export default { name, inject, apply }
