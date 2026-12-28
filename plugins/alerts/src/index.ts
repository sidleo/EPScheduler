import type { Component, Context } from 'cordis'
import type { AlertsService, NodeRegistryService } from '@epscheduler/sdk'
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
    ctx.effect(
      () => nodes.register(alertNotifyNode, { plugin: { name: '@epscheduler/plugin-alerts', version: '1.0.0' } }),
      'alerts:alerts.notify',
    )
    register('GET', '/api/alerts', 'read', 200, (c) => {
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      return alerts.read(provider ? { provider } : undefined)
    })
    register('POST', '/api/alerts/:key/ack', 'run', 200, async (c) => {
      const key = c.params.key
      if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
        throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
      }
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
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
