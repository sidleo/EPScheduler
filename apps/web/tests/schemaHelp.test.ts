import { describe, expect, it } from 'vitest'
import { schemaFieldHelp } from '../src/utils/schema'

describe('schemaFieldHelp：仅 x-help 作为人类 Tooltip 提示（description 是 API 文档，不内联也不进 Tooltip）', () => {
  it('x-help 非空字符串优先并 trim 后作为提示', () => {
    expect(schemaFieldHelp({ 'x-help': '留空使用默认环境', description: '非常长的 API 文档…' })).toBe('留空使用默认环境')
    expect(schemaFieldHelp({ 'x-help': '  0 表示沿用作业超时  ' })).toBe('0 表示沿用作业超时')
    expect(schemaFieldHelp({ 'x-help': '较长的简短人类提示也可以自定义' })).toBe('较长的简短人类提示也可以自定义')
  })

  it('没有 x-help 时永不回退到 description（短的、长的、多行都不展示），也不展示 default', () => {
    expect(schemaFieldHelp({ description: '仅写入节点日志，便于识别流程。' })).toBeNull()
    expect(schemaFieldHelp({ description: '完整的 http(s) 地址，例如 https://api.example.com/orders' })).toBeNull()
    expect(schemaFieldHelp({ description: '第一行\n第二行' })).toBeNull()
    expect(schemaFieldHelp({ description: '很长的说明'.repeat(50) })).toBeNull()
    expect(schemaFieldHelp({ default: 'main', description: '入口函数' })).toBeNull()
    expect(schemaFieldHelp({})).toBeNull()
  })

  it('x-help 为空串/纯空白/非字符串时视为未提供（不回退 description）', () => {
    expect(schemaFieldHelp({ 'x-help': '', description: '短说明' })).toBeNull()
    expect(schemaFieldHelp({ 'x-help': '   ', description: '短说明' })).toBeNull()
    expect(schemaFieldHelp({ 'x-help': 123, description: '短说明' })).toBeNull()
    expect(schemaFieldHelp({ 'x-help': ['a'], description: '短说明' })).toBeNull()
    expect(schemaFieldHelp({ 'x-help': null })).toBeNull()
  })
})
