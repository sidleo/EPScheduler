import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Switch } from 'antd'
import { CheckOutlined, CopyOutlined, VerticalAlignBottomOutlined } from '@ant-design/icons'
import { copyText } from '../../utils/clipboard'

const ERROR_LINE = /(\bERROR\b|\bFATAL\b|\bfail(ed|ure)?\b|异常|失败|错误|超时|Traceback|Exception)/i

export function LogViewer({
  text,
  nodeTitle,
  nodeStatusLabel,
  loading,
  error,
  onRetry,
}: {
  text: string
  nodeTitle: string
  nodeStatusLabel: string
  loading: boolean
  error: unknown
  onRetry: () => void
}) {
  const [follow, setFollow] = useState(true)
  const [copied, setCopied] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const lines = useMemo(() => (text ? text.replace(/\r\n/g, '\n').split('\n') : []), [text])

  useEffect(() => {
    if (!follow) return
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text, follow])

  const handleScroll = (): void => {
    const el = bodyRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28
    if (nearBottom !== follow) setFollow(nearBottom)
  }

  const scrollToLatest = (): void => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
    setFollow(true)
  }

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(text)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }

  const errorMessageText = error instanceof Error ? error.message : error ? String(error) : ''

  return (
    <div className="log-viewer">
      <div className="log-viewer__bar">
        <div className="log-viewer__meta">
          <span className="log-viewer__title" title={nodeTitle}>
            {nodeTitle}
          </span>
          <span className="muted small-text">{nodeStatusLabel}</span>
        </div>
        <div className="log-viewer__actions">
          <label className="switch-field switch-field--compact">
            <Switch
              size="small"
              checked={follow}
              onChange={(checked) => {
                setFollow(checked)
                if (checked) scrollToLatest()
              }}
              aria-label="跟随最新日志"
              data-testid="run-log-follow"
            />
            <span>跟随最新</span>
          </label>
          <Button
            size="small"
            type="text"
            icon={<VerticalAlignBottomOutlined />}
            onClick={scrollToLatest}
            disabled={lines.length === 0}
            aria-label="滚动到最新日志"
            title="滚动到最新日志"
          />
          <Button
            size="small"
            type="text"
            icon={copied ? <CheckOutlined /> : <CopyOutlined />}
            onClick={() => void handleCopy()}
            disabled={!text}
            data-testid="run-log-copy"
          >
            {copied ? '已复制' : '复制'}
          </Button>
        </div>
      </div>
      {error ? (
        <div className="log-viewer__notice inline-error" role="alert">
          <span>
            日志加载失败：{errorMessageText}
            {text ? '（当前显示的是上次加载的日志）' : ''}
          </span>
          <Button size="small" onClick={onRetry}>
            重试
          </Button>
        </div>
      ) : null}
      <div
        className="log-viewer__body"
        ref={bodyRef}
        onScroll={handleScroll}
        tabIndex={0}
        role="log"
        aria-label={`节点 ${nodeTitle} 的日志`}
        aria-live="off"
        data-testid="run-log"
      >
        {loading && lines.length === 0 ? (
          <div className="log-viewer__placeholder">正在读取日志…</div>
        ) : lines.length === 0 ? (
          <div className="log-viewer__placeholder">该节点尚未产生日志。</div>
        ) : (
          lines.map((line, index) => (
            <div
              key={index}
              className={`log-line${ERROR_LINE.test(line) ? ' log-line--error' : ''}`}
            >
              <span className="log-line__no" aria-hidden>
                {index + 1}
              </span>
              <span className="log-line__text">{line || ' '}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
