import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button } from 'antd'
import { BellOutlined, ReloadOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage } from '../api/client'
import type { AlertEntry, AlertsResponse } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { ToneTag } from '../components/StatusTag'
import { useResource } from '../hooks/useResource'
import { alertAckOf, alertKindLabel, alertKindTone, alertRunPath, alertSourceLabel, normalizeAlertsResponse } from '../utils/alerts'
import { formatDateTime } from '../utils/format'
import { ALERTS_POLL_INTERVAL_MS, startVisibilityPolling } from '../utils/polling'
import { safeTestId } from '../utils/plugins'

function AlertList({
  alerts,
  acked,
  canRun,
  ackingKey,
  onAck,
  history = false,
}: {
  alerts: AlertEntry[]
  acked: AlertsResponse['acked']
  canRun: boolean
  ackingKey: string | null
  onAck: (key: string) => void
  history?: boolean
}) {
  return (
    <div className="alert-list" role="list">
      {alerts.map((alert) => {
        const key = alert.key
        const slug = safeTestId(key) || 'alert'
        const ack = alertAckOf(acked, key)
        const runLink = alertRunPath(alert)
        return (
          <article
            key={key}
            role="listitem"
            className={`alert-item${history ? ' alert-item--history' : ''}`}
            data-testid={`alert-item-${slug}`}
          >
            <header className="alert-item__head">
              <div className="alert-item__tags">
                <ToneTag tone={alertKindTone(alert.kind)}>{alertKindLabel(alert.kind)}</ToneTag>
                {ack ? (
                  <span className="alert-item__acked" data-testid={`alert-acked-${slug}`}>
                    已确认 · {ack.by} · {formatDateTime(ack.at)}
                  </span>
                ) : (
                  <span className="alert-item__unacked">未确认</span>
                )}
              </div>
              <span className="mono alert-item__key" title={key}>
                {key}
              </span>
            </header>
            <p className="alert-item__issue" data-testid={`alert-issue-${slug}`}>
              {alert.issue?.trim() || '（无补充说明）'}
            </p>
            <dl className="alert-item__meta">
              <div>
                <dt>作业</dt>
                <dd className="mono">{alert.job || '—'}</dd>
              </div>
              <div>
                <dt>档位</dt>
                <dd className="mono">{alert.slot || '—'}</dd>
              </div>
              <div>
                <dt>运行</dt>
                <dd className="mono">
                  {typeof alert.runSeq === 'number' ? `#${alert.runSeq}` : '—'}
                </dd>
              </div>
              <div>
                <dt>首次发生</dt>
                <dd className="mono-soft">{formatDateTime(alert.firstAt ?? null)}</dd>
              </div>
              <div>
                <dt>最近发生</dt>
                <dd className="mono-soft">{formatDateTime(alert.lastAt ?? null)}</dd>
              </div>
              {history && (
                <div>
                  <dt>已恢复</dt>
                  <dd className="mono-soft">{formatDateTime(alert.resolvedAt ?? null)}</dd>
                </div>
              )}
            </dl>
            <div className="alert-item__actions">
              {runLink && (
                <Link
                  to={runLink}
                  className="row-link"
                  data-testid={`alert-run-link-${slug}`}
                >
                  查看运行
                </Link>
              )}
              {canRun && !ack && (
                <Button
                  size="small"
                  loading={ackingKey === key}
                  onClick={() => onAck(key)}
                  data-testid={`alert-ack-${slug}`}
                >
                  确认
                </Button>
              )}
            </div>
          </article>
        )
      })}
    </div>
  )
}

/**
 * 告警中心（/alerts，独立 alerts 内置插件页）：
 * - 展示 watchdog / provider 上报的 active 告警与最近 history；
 * - stale=true 时展示数据可能过期的提示（含 lastTickAt）；并展示当前聚合来源；
 * - 有 job + runSeq 的告警提供「查看运行」链接（不提供未经确认的直接重试，重试在运行详情页）；
 * - 操作员及以上角色可「确认」告警（POST /api/alerts/:key/ack），写后更新 acked 显示并支持刷新；
 * - available=false 时显示未配置 watchdog 状态文件的空态。
 */
export function AlertsPage() {
  const auth = useAuth()
  const canRun = auth.can('operator')
  const { message } = App.useApp()
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null)
  const alertsRes = useResource(
    async (signal) => {
      const normalized = normalizeAlertsResponse(await api.getAlerts(signal))
      if (!signal.aborted) setLastRefreshedAt(new Date().toISOString())
      return normalized
    },
    [],
    { keepPreviousData: true },
  )
  const [ackingKey, setAckingKey] = useState<string | null>(null)
  const [ackError, setAckError] = useState<string | null>(null)
  const ackingRef = useRef<string | null>(null)
  ackingRef.current = ackingKey

  // 页面可见时每 15 秒静默刷新；页面隐藏暂停，卸载清理；ack 进行中跳过自动刷新以免打断操作
  const reloadAlerts = alertsRes.reload
  useEffect(
    () =>
      startVisibilityPolling({
        intervalMs: ALERTS_POLL_INTERVAL_MS,
        onTick: () => {
          if (ackingRef.current === null) reloadAlerts()
        },
      }),
    [reloadAlerts],
  )

  const data = alertsRes.data
  const active = data?.active ?? []
  const history = data?.history ?? []
  const acked = data?.acked ?? {}
  const initialLoading = alertsRes.loading && !data
  const hasUnacked = useMemo(
    () => active.some((alert) => !alertAckOf(acked, alert.key)),
    [active, acked],
  )

  const handleAck = async (key: string): Promise<void> => {
    if (!canRun || ackingKey) return
    setAckingKey(key)
    setAckError(null)
    try {
      const ack = await api.ackAlert(key)
      alertsRes.setData((prev) => {
        const normalized = normalizeAlertsResponse(prev)
        return { ...normalized, acked: { ...normalized.acked, [key]: ack } }
      })
      message.success('已确认该告警')
    } catch (err) {
      const text = errorMessage(err)
      setAckError(text)
      message.error(text)
    } finally {
      setAckingKey(null)
    }
  }

  return (
    <div className="page alerts-page">
      <PageHeader
        title="告警中心"
        description="查看调度与运行的异常告警并确认处理；运行失败可在运行详情页重试。"
        extra={
          <div className="page-header__actions">
            <Button
              icon={<ReloadOutlined />}
              onClick={() => alertsRes.reload()}
              loading={alertsRes.loading && !!data}
              data-testid="alerts-refresh"
            >
              刷新
            </Button>
          </div>
        }
      />

      <div className="inline-note alerts-refresh-meta" role="note" data-testid="alerts-refresh-meta">
        <span>每 15 秒自动刷新（页面隐藏时暂停）</span>
        <span data-testid="alerts-last-refreshed">
          {lastRefreshedAt ? `最后刷新：${formatDateTime(lastRefreshedAt)}` : '最后刷新：尚未完成'}
        </span>
      </div>
      {data?.available && data.source && data.source !== 'none' && (
        <div className="inline-note alerts-source" role="note" data-testid="alerts-source">
          数据来源：{alertSourceLabel(data)}
        </div>
      )}
      {!canRun && data?.available && (
        <div className="inline-note" role="note">
          你当前只能查看告警；确认告警需要操作员及以上角色。
        </div>
      )}
      {ackError && (
        <Alert
          type="error"
          showIcon
          closable
          onClose={() => setAckError(null)}
          title="确认告警失败"
          description={ackError}
          data-testid="alerts-ack-error"
        />
      )}

      {initialLoading ? (
        <section className="card">
          <LoadingBlock label="正在加载告警…" rows={5} />
        </section>
      ) : alertsRes.error && !data ? (
        <section className="card">
          <ErrorState title="加载告警失败" error={alertsRes.error} onRetry={() => alertsRes.reload()} />
        </section>
      ) : !data || !data.available ? (
        <section className="card" data-testid="alerts-unavailable">
          <EmptyState
            icon={<BellOutlined />}
            title="告警监控未启用"
            description="尚未配置告警状态文件，暂时没有可显示的告警。请联系管理员配置告警监控后刷新。"
          />
        </section>
      ) : (
        <>
          {data.stale === true && (
            <Alert
              className="alerts-stale"
              type="warning"
              showIcon
              title="监控数据可能已过期/失联"
              description={
                data.lastTickAt
                  ? `最近一次监控心跳：${formatDateTime(data.lastTickAt)}。监控源可能已停止上报，显示内容可能不是最新状态。`
                  : '监控源尚未上报心跳，显示内容可能不是最新状态。'
              }
              data-testid="alerts-stale"
            />
          )}
          {alertsRes.error !== null && (
            <div className="inline-error" role="alert">
              <span>刷新告警失败，当前显示的可能不是最新状态。</span>
              <Button size="small" onClick={() => alertsRes.reload()}>
                重试
              </Button>
              <details className="tech-details">
                <summary>技术信息（供管理员排查）</summary>
                <pre>{errorMessage(alertsRes.error)}</pre>
              </details>
            </div>
          )}
          <section className="card" aria-label="活动告警" data-testid="alerts-active">
            <div className="card__head">
              <div>
                <h2 className="card__title">活动告警</h2>
                <span className="card__hint">
                  {active.length > 0
                    ? `共 ${active.length} 条${hasUnacked ? '，含未确认项' : '，均已确认'}`
                    : '当前没有正在发生的告警'}
                </span>
              </div>
            </div>
            {active.length === 0 ? (
              <EmptyState
                compact
                icon={<BellOutlined />}
                title="当前没有活动告警"
                description="出现漏跑或运行失败时，告警会显示在这里。"
              />
            ) : (
              <AlertList
                alerts={active}
                acked={acked}
                canRun={canRun}
                ackingKey={ackingKey}
                onAck={(key) => void handleAck(key)}
              />
            )}
          </section>

          <section className="card" aria-label="最近历史告警" data-testid="alerts-history">
            <div className="card__head">
              <div>
                <h2 className="card__title">最近历史</h2>
                <span className="card__hint">
                  {history.length > 0 ? `共 ${history.length} 条已恢复记录` : '暂无历史告警'}
                </span>
              </div>
            </div>
            {history.length === 0 ? (
              <EmptyState compact title="暂无历史告警" description="告警恢复后会保留在这里，便于回溯。" />
            ) : (
              <AlertList
                alerts={history}
                acked={acked}
                canRun={canRun}
                ackingKey={ackingKey}
                onAck={(key) => void handleAck(key)}
                history
              />
            )}
          </section>
        </>
      )}
    </div>
  )
}
