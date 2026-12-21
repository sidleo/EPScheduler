import { describe, expect, it } from 'vitest'
import { compareSemver, parseSemver, satisfiesRange } from '../src/utils/semver'
import { describePluginError, evaluateCompatibility } from '../src/utils/pluginErrors'

describe('semver 轻量判定', () => {
  it('解析与比较版本', () => {
    expect(parseSemver('1.2.3')).toEqual([1, 2, 3])
    expect(parseSemver('v2.0.0-rc.1')).toEqual([2, 0, 0])
    expect(parseSemver('abc')).toBeNull()
    expect(compareSemver([1, 2, 3], [1, 3, 0])).toBe(-1)
    expect(compareSemver([2, 0, 0], [1, 9, 9])).toBe(1)
    expect(compareSemver([1, 0, 0], [1, 0, 0])).toBe(0)
  })

  it('判断常见兼容范围', () => {
    expect(satisfiesRange('1.0.0', '>=1.0.0 <2')).toBe(true)
    expect(satisfiesRange('1.9.9', '>=1.0.0 <2')).toBe(true)
    expect(satisfiesRange('2.0.0', '>=1.0.0 <2')).toBe(false)
    expect(satisfiesRange('0.9.9', '>=1.0.0 <2')).toBe(false)
    expect(satisfiesRange('1.5.0', '>=1.0.0 || >=2.5.0')).toBe(true)
    expect(satisfiesRange('2.5.0', '>=1.0.0 || >=2.5.0')).toBe(true)
    expect(satisfiesRange('1.2.5', '^1.2.3')).toBe(true)
    expect(satisfiesRange('2.0.0', '^1.2.3')).toBe(false)
    expect(satisfiesRange('1.2.9', '~1.2.3')).toBe(true)
    expect(satisfiesRange('1.3.0', '~1.2.3')).toBe(false)
    expect(satisfiesRange('1.0.0', '')).toBe(false)
    expect(satisfiesRange('1.0.0', 'not-a-range')).toBe(false)
  })
})

describe('插件错误分类', () => {
  it('按稳定错误码给出可理解的中文标题与阶段', () => {
    expect(describePluginError({ code: 'plugin.unsupported_url' }).title).toContain('不支持')
    expect(describePluginError({ code: 'plugin.private_repository' }).title).toContain('私有仓库')
    expect(describePluginError({ code: 'plugin.no_release' }).title).toContain('没有找到可安装的版本')
    expect(describePluginError({ code: 'plugin.invalid_index' }).stage).toBe('检查插件文件')
    expect(describePluginError({ code: 'plugin.digest_mismatch' }).stage).toBe('核对文件校验值')
    expect(describePluginError({ code: 'plugin.release_mismatch' }).title).toContain('变化')
    expect(describePluginError({ code: 'plugin.incompatible' }).stage).toBe('检查是否兼容')
    expect(describePluginError({ code: 'plugin.activation_failed' }).stage).toBe('启用插件')
    expect(describePluginError({ code: 'plugin.active_runs' }).title).toContain('运行中')
    expect(describePluginError({ code: 'plugin.referenced_by_revision' }).title).toContain('使用')
    expect(describePluginError({ code: 'plugin.upload_expired' }).title).toContain('过期')
    expect(describePluginError({ code: 'plugin.unsupported_archive' }).title).toContain('不支持')
    expect(describePluginError({ code: 'plugin.upload_too_large' }).stage).toBe('读取来源')
    expect(describePluginError({ code: 'plugin.already_installed' }).title).toContain('已经安装')
  })

  it('未分类错误保留原始 message 且不裸露堆栈', () => {
    const info = describePluginError({ code: 'weird', message: '磁盘已满', status: 500 })
    expect(info.title).toBe('安装插件失败')
    expect(info.description).toBe('磁盘已满')
    expect(info.suggestion.length).toBeGreaterThan(0)
  })
})

describe('安装前兼容性结论', () => {
  const candidate = { engines: { epscheduler: '>=1.0.0 <2' }, apiVersion: 1 }
  it('引擎与 API 版本都满足时兼容', () => {
    const result = evaluateCompatibility(candidate, '1.0.0')
    expect(result).toEqual({ engineOk: true, apiOk: true, compatible: true, reasons: [] })
  })

  it('引擎版本不在范围或 API 版本不匹配时不兼容并说明原因', () => {
    const engineBad = evaluateCompatibility(candidate, '2.1.0')
    expect(engineBad.compatible).toBe(false)
    expect(engineBad.engineOk).toBe(false)
    expect(engineBad.reasons.join('')).toContain('2.1.0')
    const apiBad = evaluateCompatibility({ engines: { epscheduler: '>=1.0.0 <2' }, apiVersion: 2 }, '1.0.0')
    expect(apiBad.apiOk).toBe(false)
    expect(apiBad.compatible).toBe(false)
    const unknown = evaluateCompatibility(candidate, null)
    expect(unknown.compatible).toBe(false)
    expect(unknown.reasons.join('')).toContain('无法确认')
    const missingRange = evaluateCompatibility({ engines: { epscheduler: '' }, apiVersion: 1 }, '1.0.0')
    expect(missingRange.compatible).toBe(false)
  })
})
