import type { NodeDefinition } from '@epscheduler/sdk'
import { PLUGIN_META, PLUGIN_NAME, PLUGIN_VERSION } from './meta.js'
import { noopNode, noopOutputsFromConfig } from './noop.js'
import { conditionNode, conditionOutputsFromConfig, looseEqual, normalizeConditionOp } from './condition.js'
import { castValue, glueNode, glueOutputsFromConfig } from './glue.js'
import { httpRequestNode, parseExpectStatus, redactUrl } from './http-request.js'
import { codeNode, codeOutputsFromConfig } from './code.js'
import { scriptNode } from './script.js'
import { commandNode, commandOutputsFromConfig } from './command.js'
import { fileListNode, fileReadNode, fileWriteNode } from './files.js'
import { rowsTransformNode } from './rows-transform.js'
import { jobCallNode, foreachNode } from './subflow.js'

export const name = 'general'
export const inject = ['nodes']

/** Minimal structural view of the host Cordis context used by this node pack (no runtime cordis import). */
export interface GeneralPluginContext {
  nodes: {
    register(definition: NodeDefinition<any, any>, options?: { plugin?: { name: string; version: string } }): () => void
  }
  effect(setup: () => () => void, label?: string): unknown
}

export const definitions: NodeDefinition<any, any>[] = [
  noopNode,
  conditionNode,
  glueNode,
  httpRequestNode,
  codeNode,
  scriptNode,
  commandNode,
  fileListNode,
  fileReadNode,
  fileWriteNode,
  rowsTransformNode,
  jobCallNode,
  foreachNode,
]

/**
 * Register every general node inside the host's `nodes` service. Each
 * registration is wrapped in `ctx.effect`, so unloading the plugin fiber
 * removes all thirteen node types.
 */
export function apply(ctx: GeneralPluginContext): void {
  for (const definition of definitions) {
    ctx.effect(() => ctx.nodes.register(definition), `general:${definition.code}`)
  }
}

const plugin = { name, inject, apply }

export default plugin
export {
  PLUGIN_META,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  noopNode,
  noopOutputsFromConfig,
  conditionNode,
  conditionOutputsFromConfig,
  looseEqual,
  normalizeConditionOp,
  glueNode,
  glueOutputsFromConfig,
  castValue,
  httpRequestNode,
  parseExpectStatus,
  redactUrl,
  codeNode,
  codeOutputsFromConfig,
  scriptNode,
  commandNode,
  commandOutputsFromConfig,
  fileListNode,
  fileReadNode,
  fileWriteNode,
  rowsTransformNode,
  jobCallNode,
  foreachNode,
}
