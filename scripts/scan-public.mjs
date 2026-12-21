#!/usr/bin/env node
/**
 * Release hygiene scan for the public repository.
 *
 * Always checks the working tree (tracked + non-ignored untracked files) for
 * high-confidence credential patterns and personal absolute paths. A private
 * denylist of organization/project terms can be supplied without committing
 * those terms here:
 *
 *   EPS_DENYLIST_FILE=/secure/path/denylist.txt node scripts/scan-public.mjs
 *   EPS_DENYLIST="term-a,term-b" node scripts/scan-public.mjs
 *   node scripts/scan-public.mjs --history
 *
 * --history scans every commit diff in all refs as well. Reports only paths
 * and line numbers/matches; never prints full secret-like values.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const args = new Set(process.argv.slice(2))
const history = args.has('--history')

const credentialRules = [
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
  ['generic-sk-token', /\bsk-[A-Za-z0-9_-]{24,}\b/],
  ['private-home-path', /(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[^\\\s]+\\)/],
]

const denyTerms = []
for (const raw of (process.env.EPS_DENYLIST ?? '').split(',')) {
  const term = raw.trim()
  if (term) denyTerms.push(term)
}
const denyFile = process.env.EPS_DENYLIST_FILE
if (denyFile && existsSync(denyFile)) {
  for (const line of readFileSync(denyFile, 'utf8').split(/\r?\n/)) {
    const term = line.trim()
    if (term && !term.startsWith('#')) denyTerms.push(term)
  }
}

function redact(rule, text) {
  if (rule === 'private-home-path') return text.replace(/[A-Za-z0-9._-]+/g, '<redacted>')
  return text.slice(0, 12) + '…<redacted>'
}

function scanText(text, label, findings) {
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const where = `${label}:${index + 1}`
    for (const [name, pattern] of credentialRules) {
      const match = line.match(pattern)
      if (match) findings.push(`${where} [${name}] ${redact(name, match[0])}`)
    }
    for (const term of denyTerms) {
      const lowerTerm = term.toLowerCase()
      const lowerLine = line.toLowerCase()
      const shortAscii = /^[a-z0-9]{1,3}$/i.test(term)
      const matched = shortAscii
        ? new RegExp(`(^|[^a-z0-9])${lowerTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(lowerLine)
        : lowerLine.includes(lowerTerm)
      if (matched) {
        findings.push(`${where} [denylist] term length ${term.length} matched`)
      }
    }
  }
}

function git(...gitArgs) {
  return execFileSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 })
}

const findings = []
const files = git('ls-files', '-co', '--exclude-standard').split(/\r?\n/).filter(Boolean)
for (const file of files) {
  if (file === 'pnpm-lock.yaml') continue
  if (/^(?:\.env(?:\.(?!example$).*)?|secret\.key|.*\.(?:db|sqlite3?|pem|key))$/.test(file)) {
    findings.push(`${file} [forbidden-file] sensitive/local artifact is not ignored`)
    continue
  }
  if (!existsSync(file)) continue
  const buffer = readFileSync(file)
  if (buffer.includes(0)) continue // skip binary attachments
  scanText(buffer.toString('utf8'), file, findings)
}

if (history) {
  const commits = git('rev-list', '--all').split(/\r?\n/).filter(Boolean)
  for (const commit of commits) {
    const diff = git('show', '--format=', '--no-ext-diff', '--unified=0', commit)
    // Only scan added lines; deleted secrets existed in earlier commits and are
    // reported by the commit that added them.
    const added = diff
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1))
      .join('\n')
    scanText(added, `commit ${commit.slice(0, 12)}`, findings)
  }
}

if (!denyTerms.length) {
  console.error('note: no private denylist supplied (EPS_DENYLIST / EPS_DENYLIST_FILE); skipped org-term scan')
}

if (findings.length) {
  console.error(`public scan failed: ${findings.length} finding(s)`)
  for (const finding of [...new Set(findings)].slice(0, 200)) console.error('  ' + finding)
  process.exit(1)
}
console.log(`public scan passed (${files.length} files${history ? ', full history' : ''})`)
