import type { Component, Context } from 'cordis'
import { NodeRegistry } from '@epscheduler/core'

/** Built-in nodes plugin (`@epscheduler/plugin-nodes`, id nodes, canDisable:false): provides ctx.nodes. */
export const nodesPlugin: Component = {
  name: 'eps-nodes',
  apply(ctx: Context) {
    ctx.provide('nodes', new NodeRegistry())
  },
}

export default nodesPlugin
