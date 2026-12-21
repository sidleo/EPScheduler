import type { ReactNode } from 'react'
import { Tooltip } from 'antd'
import { InfoCircleOutlined } from '@ant-design/icons'

/**
 * 字段/小节说明信息图标：说明文字放在 Tooltip（悬停 + 键盘聚焦），不在主界面内联长段落。
 * aria-label 默认为「${label}说明」，便于读屏与测试定位。
 */
export function InfoTip({
  label,
  help,
  testId,
  className,
}: {
  label: string
  help: ReactNode
  testId?: string
  className?: string
}) {
  if (help === null || help === undefined) return null
  if (typeof help === 'string' && !help.trim()) return null
  return (
    <Tooltip
      title={help}
      trigger={['hover', 'focus']}
      // 挂到图标父节点（位于主内容 landmark 内），避免 Tooltip 传送到 body 后在 axe region 规则中成为孤立内容
      getPopupContainer={(trigger) => (trigger?.parentElement as HTMLElement | null) ?? document.body}
    >
      <button
        type="button"
        className={`info-tip${className ? ` ${className}` : ''}`}
        aria-label={`${label}说明`}
        data-testid={testId}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <InfoCircleOutlined aria-hidden />
      </button>
    </Tooltip>
  )
}
