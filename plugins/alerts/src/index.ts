import type { Component, Context } from 'cordis'
import type { AlertEntry, AlertsResponse, AlertsService, AuthService, JobsService, NodeRegistryService, PluginHostRouteContext } from '@epscheduler/sdk'
import { ERR, alertsPlugin, hostRuntime, requireBuiltinOwner, type BuiltinFeatureConfig } from '@epscheduler/core'
import {
  ALERT_CATEGORY,
  ALERT_DEFAULT_FEISHU_BASE_URL,
  ALERT_EVENT,
  ALERT_MAX_CHANNELS,
  ALERT_NODE_CODE,
  ALERT_NODE_VERSION,
  ALERT_PLUGIN_NAME,
  ALERT_PLUGIN_VERSION,
  ALERT_REQUEST_TIMEOUT_MS,
  alertNotifyNode,
  buildAlertPayload,
  buildAlertText,
  buildRunDetailUrl,
  executeAlertNotify,
  formatAlertSource,
  isValidChannelTarget,
  isValidWebhookUrl,
  normalizeFeishuBaseUrl,
  receiveIdTypeFor,
  resolveAlertRunSnapshot,
  validateAlertNotifyConfig,
} from './alert-notify.js'
import type {
  AlertChannel,
  AlertChannelResult,
  AlertChannelType,
  AlertNotifyConfig,
  AlertNotifyOutput,
  AlertRunContext,
  AlertRunSnapshot,
  AlertTextOptions,
  AlertWebhookPayload,
} from './alert-notify.js'

/** Built-in alerts plugin (`@epscheduler/plugin-alerts`, id alerts): ctx.alerts + /api/alerts routes + alerts.notify node. */
export const alertsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-alerts-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('alerts plugin', config)
    await ctx.plugin(alertsPlugin, { dataDir: config.dataDir, staleAfterSeconds: config.staleAfterSeconds })
    const runtime = hostRuntime(ctx, owner, () => 'api:alerts')
    const { register } = runtime
    const alerts = runtime.getService<AlertsService>('alerts')
    const nodes = runtime.getService<NodeRegistryService>('nodes')
    const auth = runtime.getService<AuthService>('auth')
    const jobs = runtime.getOptionalService<JobsService>('jobs')
    const isAdmin = (c: PluginHostRouteContext): boolean => auth.can(c.user!.role, 'admin')
    const canSeeAlert = (c: PluginHostRouteContext, entry: AlertEntry): boolean => {
      if (isAdmin(c)) return true
      return typeof entry.job === 'string' && entry.job !== '' && Boolean(jobs?.isVisibleTo(entry.job, c.user!.id))
    }
    const filterAlerts = (c: PluginHostRouteContext, response: AlertsResponse): AlertsResponse => {
      if (isAdmin(c)) return response
      const active = response.active.filter((entry) => canSeeAlert(c, entry))
      const history = response.history.filter((entry) => canSeeAlert(c, entry))
      const keys = new Set([...active, ...history].map((entry) => entry.key))
      const acked = Object.fromEntries(Object.entries(response.acked).filter(([key]) => keys.has(key)))
      return { ...response, active, history, acked }
    }
    ctx.effect(
      () => nodes.register(alertNotifyNode, { plugin: { name: '@epscheduler/plugin-alerts', version: '1.0.0' } }),
      'alerts:alerts.notify',
    )
    register('GET', '/api/alerts', 'read', 200, (c) => {
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      return alerts.read(provider ? { provider } : undefined).then((response) => filterAlerts(c, response))
    })
    register('POST', '/api/alerts/:key/ack', 'run', 200, async (c) => {
      const key = c.params.key
      if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
        throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
      }
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      if (!isAdmin(c)) {
        const current = await alerts.read(provider ? { provider } : undefined)
        const entry = [...current.active, ...current.history].find((item) => item.key === key)
        // Non-admins may only acknowledge an alert that exists in the visible feed; unknown and
        // hidden keys share one 404 so the endpoint cannot be used to probe hidden alerts.
        if (!entry || !canSeeAlert(c, entry)) throw ERR.notFound('Alert not found', 'alert_not_found')
      }
      const ack = await alerts.ack(key, c.user!.username, provider ? { provider } : undefined)
      c.audit(c.user!.username, 'alert.ack', key, { key, by: ack.by, at: ack.at }, c.ip)
      return { key, ack }
    })
  },
}

export default alertsFeaturePlugin
export {
  ALERT_CATEGORY,
  ALERT_DEFAULT_FEISHU_BASE_URL,
  ALERT_EVENT,
  ALERT_MAX_CHANNELS,
  ALERT_NODE_CODE,
  ALERT_NODE_VERSION,
  ALERT_PLUGIN_NAME,
  ALERT_PLUGIN_VERSION,
  ALERT_REQUEST_TIMEOUT_MS,
  alertNotifyNode,
  buildAlertPayload,
  buildAlertText,
  buildRunDetailUrl,
  executeAlertNotify,
  formatAlertSource,
  isValidChannelTarget,
  isValidWebhookUrl,
  normalizeFeishuBaseUrl,
  receiveIdTypeFor,
  resolveAlertRunSnapshot,
  validateAlertNotifyConfig,
}
export type {
  AlertChannel,
  AlertChannelResult,
  AlertChannelType,
  AlertNotifyConfig,
  AlertNotifyOutput,
  AlertRunContext,
  AlertRunSnapshot,
  AlertTextOptions,
  AlertWebhookPayload,
}
