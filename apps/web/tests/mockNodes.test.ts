import { describe, expect, it } from 'vitest'
import { getMockNodeCatalogForTesting } from '../src/api/mock'
import { getSchemaProperties } from '../src/utils/schema'

function node(code: string) {
  const found = getMockNodeCatalogForTesting().find((item) => item.code === code)
  if (!found) throw new Error(`缺少演示节点 ${code}`)
  return found
}

describe('mock 节点目录：代码 / 脚本支持多语言与运行环境', () => {
  it('恢复 general.code（代码）与 general.script（脚本），不再出现 Python 专属节点名', () => {
    const catalog = getMockNodeCatalogForTesting()
    const codes = catalog.map((item) => item.code)
    expect(codes).toContain('general.code')
    expect(codes).toContain('general.script')
    expect(codes.some((code) => code.startsWith('general.python_'))).toBe(false)
    expect(node('general.code').displayName).toBe('代码')
    expect(node('general.script').displayName).toBe('脚本')
  })

  it('两个节点都声明 language（python/javascript/typescript，默认 python，带显示名）与运行环境选择器', () => {
    for (const code of ['general.code', 'general.script']) {
      const props = Object.fromEntries(getSchemaProperties(node(code).configSchema))
      expect(props.language).toMatchObject({
        type: 'string',
        title: '语言',
        enum: ['python', 'javascript', 'typescript'],
        default: 'python',
        'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
      })
      expect(props.runtime).toMatchObject({
        type: 'string',
        title: '运行环境',
        default: '',
        'x-widget': 'runtime-environment',
      })
      expect(props.python).toBeUndefined()
    }
  })

  it('文档写明三种语言能力、TS 限制与 Node 运行环境可选', () => {
    for (const code of ['general.code', 'general.script']) {
      const docs = node(code).docs
      expect(docs).toContain('Python')
      expect(docs).toContain('JavaScript')
      expect(docs).toContain('TypeScript')
      expect(docs).toContain('Node 24')
      expect(docs).toContain('interface')
      expect(docs).toContain('JSX')
      expect(docs).toContain('路径别名')
      expect(docs).toContain('运行环境')
    }
  })
})
