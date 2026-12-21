export type IssueLevel = 'error' | 'warning'

export interface ValidationIssue {
  level: IssueLevel
  code: string
  message: string
  path?: string
}

export function issue(
  level: IssueLevel,
  code: string,
  message: string,
  path?: string,
): ValidationIssue {
  return path === undefined ? { level, code, message } : { level, code, message, path }
}

export function hasErrors(issues: readonly ValidationIssue[]): boolean {
  return issues.some((item) => item.level === 'error')
}

export function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues
    .map((item) => `[${item.level}] ${item.code}${item.path ? ` (${item.path})` : ''}: ${item.message}`)
    .join('\n')
}

/** Error carrying the structured validation issues that caused a refusal. */
export class PluginKitError extends Error {
  readonly issues: ValidationIssue[]

  constructor(message: string, issues: ValidationIssue[] = []) {
    const detail = issues.length > 0 ? `\n${formatIssues(issues)}` : ''
    super(`${message}${detail}`)
    this.name = 'PluginKitError'
    this.issues = issues
  }
}

export function assertOk(issues: readonly ValidationIssue[], message: string): void {
  if (hasErrors(issues)) {
    throw new PluginKitError(message, issues.filter((item) => item.level === 'error'))
  }
}
