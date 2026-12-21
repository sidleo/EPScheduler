import { Fragment, type ReactNode } from 'react'

/** 行内格式：`code`、**bold**、[text](https://...)；不解析或执行任何 HTML。 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let idx = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index))
    const token = match[0]
    const key = `${keyPrefix}-i${idx}`
    if (token.startsWith('`')) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token)
      if (linkMatch) {
        nodes.push(
          <a key={key} href={linkMatch[2]} target="_blank" rel="noopener noreferrer">
            {linkMatch[1]}
          </a>,
        )
      } else {
        nodes.push(token)
      }
    }
    lastIndex = match.index + token.length
    idx += 1
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex))
  return nodes
}

const BLOCK_START = /^(```|#{1,6}\s|>\s?|\s*[-*]\s+|\s*\d+\.\s+|-{3,}$|\*{3,}$)/

/**
 * 轻量、安全的 Markdown 渲染：标题、段落、列表、引用、代码块、分隔线、行内代码/粗体/链接。
 * 仅生成 React 元素，不使用 dangerouslySetInnerHTML。
 */
export function Markdown({ text, className }: { text: string | null | undefined; className?: string }) {
  const source = (text ?? '').replace(/\r\n/g, '\n')
  if (!source.trim()) {
    return <p className="md-empty">暂无文档说明</p>
  }
  const lines = source.split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    const fence = /^```([\w.+-]*)\s*$/.exec(line.trim())
    if (fence) {
      const lang = fence[1]
      const code: string[] = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        code.push(lines[i])
        i += 1
      }
      i += 1 // 跳过结束围栏
      blocks.push(
        <div className="md-code" key={`b${key}`}>
          {lang && <div className="md-code__lang">{lang}</div>}
          <pre tabIndex={0} aria-label={lang ? `${lang} 代码块` : '代码块'}>
            {code.join('\n')}
          </pre>
        </div>,
      )
      key += 1
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const level = Math.min(6, heading[1].length + 2)
      const tag = `h${level}` as 'h3' | 'h4' | 'h5' | 'h6'
      const Tag = tag
      blocks.push(
        <Tag key={`b${key}`} className={`md-heading md-heading--${level}`}>
          {renderInline(heading[2].trim(), `h${key}`)}
        </Tag>,
      )
      key += 1
      i += 1
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
        i += 1
      }
      blocks.push(
        <ul key={`b${key}`} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ul${key}-${idx}`)}</li>
          ))}
        </ul>,
      )
      key += 1
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      blocks.push(
        <ol key={`b${key}`} className="md-list md-list--ordered">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ol${key}-${idx}`)}</li>
          ))}
        </ol>,
      )
      key += 1
      continue
    }
    if (/^>\s?/.test(line)) {
      const quoted: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(
        <blockquote key={`b${key}`} className="md-quote">
          {renderInline(quoted.join(' '), `q${key}`)}
        </blockquote>,
      )
      key += 1
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      blocks.push(<hr key={`b${key}`} className="md-hr" />)
      key += 1
      i += 1
      continue
    }
    // 段落：收集到空行或下一个块起始
    const paragraph: string[] = []
    while (i < lines.length && lines[i].trim() && !(paragraph.length > 0 && BLOCK_START.test(lines[i]))) {
      paragraph.push(lines[i].trim())
      i += 1
    }
    blocks.push(
      <p key={`b${key}`} className="md-paragraph">
        {paragraph.map((seg, idx) => (
          <Fragment key={idx}>
            {idx > 0 && ' '}
            {renderInline(seg, `p${key}-${idx}`)}
          </Fragment>
        ))}
      </p>,
    )
    key += 1
  }

  return <div className={`markdown${className ? ` ${className}` : ''}`}>{blocks}</div>
}
