import { useState } from 'react'
import { Alert, Button, Drawer, Tooltip } from 'antd'
import { HistoryOutlined, ReloadOutlined, RollbackOutlined } from '@ant-design/icons'
import { api } from '../../api/client'
import type { JobRevision } from '../../api/types'
import { CodeBlock } from '../../components/CodeBlock'
import { EmptyState, ErrorState, LoadingBlock } from '../../components/StateBlocks'
import { ToneTag } from '../../components/StatusTag'
import { useResource } from '../../hooks/useResource'
import { formatDateTime, formatJson } from '../../utils/format'

export interface RevisionsDrawerProps {
  open: boolean
  jobCode: string
  jobName: string
  currentRevisionNo: number | null
  readOnly: boolean
  onClose: () => void
  onRestore: (revNo: number) => void
}

export function RevisionsDrawer({
  open,
  jobCode,
  jobName,
  currentRevisionNo,
  readOnly,
  onClose,
  onRestore,
}: RevisionsDrawerProps) {
  const [tick, setTick] = useState(0)
  const [expanded, setExpanded] = useState<number | null>(null)
  const revisionsRes = useResource<JobRevision[]>(
    async (signal) => {
      if (!open) return []
      const res = await api.listRevisions(jobCode, signal)
      return res.items
    },
    [open, jobCode, tick],
  )
  const items = revisionsRes.data ?? []

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={`修订记录 · ${jobName}`}
      size={540}
      rootClassName="responsive-drawer revisions-drawer"
      footer={
        <div className="drawer-footer">
          <Button
            icon={<ReloadOutlined />}
            onClick={() => setTick((t) => t + 1)}
            loading={revisionsRes.loading && !!revisionsRes.data}
          >
            刷新
          </Button>
          <Button type="primary" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="revisions-drawer__body">
        <Alert
          type="info"
          showIcon
          title="已发布的修订不会被修改"
          description="每次发布会保存一份完整修订记录。「恢复为草稿」会把该修订内容放回编辑器，不会自动生效，还需要再点「发布」。每个修订会记录当时使用的插件版本，正式运行前会确认这些版本仍一致。"
        />
        {readOnly && (
          <div className="inline-note" role="note">
            你当前只能查看修订记录，不能把修订恢复为草稿。
          </div>
        )}
        {revisionsRes.loading && !revisionsRes.data ? (
          <LoadingBlock label="正在加载修订记录…" rows={5} />
        ) : revisionsRes.error && !revisionsRes.data ? (
          <ErrorState
            title="加载修订记录失败"
            error={revisionsRes.error}
            onRetry={() => setTick((t) => t + 1)}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<HistoryOutlined />}
            title="还没有发布记录"
            description="在编辑器中点击「发布」后，会生成第一次正式修订。"
          />
        ) : (
          <ol className="revision-list" aria-label="修订列表">
            {items.map((rev) => {
              const isLatest = rev.revNo === currentRevisionNo
              const pins = Object.entries(rev.pluginPins ?? {})
              const isExpanded = expanded === rev.revNo
              return (
                <li key={rev.id} className="revision-card">
                  <div className="revision-card__head">
                    <div className="revision-card__title-row">
                      <span className="revision-card__no mono">第 {rev.revNo} 次修订</span>
                      <span className="revision-card__message" title={rev.message}>
                        {rev.message || '（没有填写修订说明）'}
                      </span>
                      {isLatest && (
                        <ToneTag tone="success" icon={<HistoryOutlined aria-hidden />}>
                          当前最新
                        </ToneTag>
                      )}
                    </div>
                    <div className="revision-card__meta">
                      <span className="mono-soft">{formatDateTime(rev.createdAt)}</span>
                      <span>·</span>
                      <span>发布人 {rev.createdBy || '—'}</span>
                    </div>
                  </div>
                  <div className="revision-card__pins">
                    <span className="revision-card__pins-label">使用的插件版本：</span>
                    {pins.length === 0 ? (
                      <span className="muted">仅使用系统自带的节点</span>
                    ) : (
                      <span className="chip-list chip-list--inline">
                        {pins.map(([name, pin]) => (
                          <code key={name} className="code-chip">
                            {name}@{pin?.version ?? '?'}
                          </code>
                        ))}
                      </span>
                    )}
                  </div>
                  <div className="revision-card__actions">
                    <Button
                      size="small"
                      type="text"
                      onClick={() => setExpanded(isExpanded ? null : rev.revNo)}
                      aria-expanded={isExpanded}
                      data-testid={`revision-toggle-${rev.revNo}`}
                    >
                      {isExpanded ? '收起技术详情' : '查看技术详情'}
                    </Button>
                    <Tooltip title={readOnly ? '当前角色不能把修订恢复为草稿' : undefined}>
                      <span>
                        <Button
                          size="small"
                          icon={<RollbackOutlined />}
                          onClick={() => onRestore(rev.revNo)}
                          disabled={readOnly}
                          data-testid={`revision-restore-${rev.revNo}`}
                        >
                          恢复为草稿
                        </Button>
                      </span>
                    </Tooltip>
                  </div>
                  {isExpanded && (
                    <div className="revision-card__definition">
                      <details className="tech-details" open>
                        <summary>技术信息（供管理员核对）</summary>
                        <dl className="summary-list summary-list--compact">
                          <div className="summary-list__row">
                            <dt>平台版本</dt>
                            <dd className="mono">{rev.hostVersion || '—'}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>插件版本与校验值</dt>
                            <dd>
                              {pins.length === 0 ? (
                                <span className="muted">仅使用系统自带的节点</span>
                              ) : (
                                <ul className="mini-list">
                                  {pins.map(([name, pin]) => (
                                    <li key={name}>
                                      <span className="mono wrap-anywhere">
                                        {name}@{pin?.version ?? '?'}
                                      </span>
                                      {pin?.sha256 && (
                                        <span className="mono muted wrap-anywhere">
                                          校验值 {pin.sha256}
                                        </span>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </dd>
                          </div>
                        </dl>
                        <p className="hint-text">这一版的完整内容如下，仅供查看，不能直接修改：</p>
                        <CodeBlock
                          text={formatJson(rev.definition)}
                          language="修订内容"
                          copyable
                          maxHeight={320}
                          ariaLabel={`第 ${rev.revNo} 版的完整内容`}
                        />
                      </details>
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
        )}
        <p className="hint-text revisions-drawer__foot">
          共 {items.length} 个修订，按发布时间从新到旧显示。正式运行使用最新已发布的修订，试运行使用当前草稿。
        </p>
      </div>
    </Drawer>
  )
}
