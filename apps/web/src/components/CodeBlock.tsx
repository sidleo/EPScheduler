import { useState } from 'react'
import { Button } from 'antd'
import { CheckOutlined, CopyOutlined } from '@ant-design/icons'
import { copyText } from '../utils/clipboard'

export function CodeBlock({
  text,
  language,
  copyable = false,
  maxHeight,
  ariaLabel,
  placeholder = '（无内容）',
  testId,
  className,
}: {
  text: string
  language?: string
  copyable?: boolean
  maxHeight?: number
  ariaLabel?: string
  placeholder?: string
  testId?: string
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(text)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }
  const empty = !text
  return (
    <div className={`code-block${className ? ` ${className}` : ''}`}>
      {(language || copyable) && (
        <div className="code-block__bar">
          <span className="code-block__lang">{language ?? '文本'}</span>
          {copyable && (
            <Button
              size="small"
              type="text"
              icon={copied ? <CheckOutlined /> : <CopyOutlined />}
              onClick={() => void handleCopy()}
              disabled={empty}
              aria-label={copied ? '已复制' : '复制内容'}
            >
              {copied ? '已复制' : '复制'}
            </Button>
          )}
        </div>
      )}
      <pre
        className="code-block__pre"
        style={maxHeight ? { maxHeight } : undefined}
        tabIndex={0}
        aria-label={ariaLabel ?? language ?? '代码内容'}
        data-testid={testId}
      >
        {empty ? <span className="code-block__placeholder">{placeholder}</span> : text}
      </pre>
    </div>
  )
}
