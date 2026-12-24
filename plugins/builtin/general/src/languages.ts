/**
 * Language and runtime-environment helpers shared by the code and script
 * nodes. `language` selects how a module/script is executed; `runtime` is an
 * optional administrator-managed command/path (Python virtualenv, specific
 * Node.js, ...). Old configs without either field default to Python.
 */
export const LANGUAGES = ['python', 'javascript', 'typescript'] as const
export type Language = (typeof LANGUAGES)[number]

export const LANGUAGE_LABELS: Record<Language, string> = {
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
}

export const DEFAULT_LANGUAGE: Language = 'python'

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value)
}

/** Resolve `config.language`; missing/empty defaults to Python, unknown values throw. */
export function resolveLanguage(value: unknown): Language {
  if (value === undefined || value === null || value === '') return DEFAULT_LANGUAGE
  if (isLanguage(value)) return value
  throw new Error(`language 必须是 ${LANGUAGES.join('/')} 之一（当前: ${JSON.stringify(value)}）`)
}

export function languageLabel(language: Language): string {
  return LANGUAGE_LABELS[language]
}

export const LANGUAGE_EXTENSIONS: Record<Language, readonly string[]> = {
  python: ['.py'],
  javascript: ['.js', '.mjs', '.cjs'],
  typescript: ['.ts', '.mts', '.cts'],
}

export function extensionAllowed(filePath: string, language: Language): boolean {
  const lower = filePath.toLowerCase()
  return LANGUAGE_EXTENSIONS[language].some((extension) => lower.endsWith(extension))
}

export function allowedExtensionsText(language: Language): string {
  return LANGUAGE_EXTENSIONS[language].join('/')
}

/**
 * Resolve the runtime command for a language:
 * - Python: `config.runtime || EPS_PYTHON || (win32 ? 'python' : 'python3')`
 * - JavaScript/TypeScript: `config.runtime || EPS_NODE || process.execPath`
 */
export function resolveRuntime(language: Language, runtime: unknown): string {
  const configured = typeof runtime === 'string' ? runtime.trim() : ''
  if (configured !== '') return configured
  if (language === 'python') {
    const envPython = process.env.EPS_PYTHON
    if (typeof envPython === 'string' && envPython.trim() !== '') return envPython.trim()
    return process.platform === 'win32' ? 'python' : 'python3'
  }
  const envNode = process.env.EPS_NODE
  if (typeof envNode === 'string' && envNode.trim() !== '') return envNode.trim()
  return process.execPath
}

/** Schema properties shared by general.code and general.script. */
export function buildLanguageSchemaProperties(): Record<string, unknown> {
  return {
    language: {
      type: 'string',
      enum: [...LANGUAGES],
      default: 'python',
      title: '语言',
      description: '按所选语言运行：python（Python 模块/脚本）、javascript（Node.js ESM）、typescript（Node.js 类型转换运行，需 Node.js >= 24）',
      'x-help': '按脚本/模块扩展名选择语言；TypeScript 需 Node.js 24+，默认 Python。',
      'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
    },
    runtime: {
      type: 'string',
      default: '',
      title: '运行环境',
      description: '留空使用该语言的默认运行环境；可选择管理员配置的运行环境（如 Python 虚拟环境或指定 Node.js）',
      'x-help': '留空使用默认环境；也可选管理员配置的环境。',
      'x-widget': 'runtime-environment',
    },
  }
}
