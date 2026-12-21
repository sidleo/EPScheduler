/** 把插件声明的原始权限标识翻译成用户能看懂的中文（保留原始标识在括号里，便于管理员核对）。 */
const PERMISSION_RULES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^network$/, label: '访问网络' },
  { pattern: /^subprocess$/, label: '运行子进程' },
  { pattern: /^secrets(:|$)/, label: '使用平台保存的密钥' },
  { pattern: /^filesystem(:write)?$/, label: '写入文件' },
  { pattern: /^filesystem:read$/, label: '读取文件' },
  { pattern: /^(command|process|exec)$/, label: '执行系统命令' },
  { pattern: /^(env|environment)$/, label: '读取运行环境配置' },
]

export function describePermission(code: string): string {
  const raw = String(code ?? '').trim()
  if (!raw) return '未说明'
  const hit = PERMISSION_RULES.find((rule) => rule.pattern.test(raw))
  return hit ? `${hit.label}（${raw}）` : raw
}

export function describePermissionShort(code: string): string {
  const raw = String(code ?? '').trim()
  if (!raw) return '未说明'
  const hit = PERMISSION_RULES.find((rule) => rule.pattern.test(raw))
  return hit ? hit.label : raw
}
