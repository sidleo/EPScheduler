import type { Command } from 'commander'

/**
 * Metadata plus command registration for a built-in CLI plugin module.
 * Built-in CLI plugins ship inside the CLI binary (no server round-trip); server plugins
 * remain discoverable at runtime through `eps ext list` / `eps ext <pluginId> <command>`.
 */
export interface BuiltinCliPlugin {
  /** Plugin id (aligned with core/Web built-ins where applicable, e.g. `jobs`, `runs`, `catalog`, `plugins`). */
  pluginId: string
  displayName: string
  description: string
  /** Top-level command names contributed by this module (metadata for help/docs/tests). */
  commands: readonly string[]
  /** Whether the plugin may be disabled (metadata; built-in CLI commands are always registered). */
  canDisable: boolean
  /** Register this plugin's command groups/commands on the CLI program. */
  register(program: Command): void
}

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** Registry of built-in CLI plugin modules; additional modules can be registered before building the CLI. */
export class BuiltinCliPluginRegistry {
  private readonly entries = new Map<string, BuiltinCliPlugin>()

  constructor(plugins: readonly BuiltinCliPlugin[] = []) {
    for (const plugin of plugins) this.register(plugin)
  }

  register(plugin: BuiltinCliPlugin): this {
    if (!PLUGIN_ID_PATTERN.test(plugin.pluginId)) {
      throw new Error(`Invalid built-in CLI plugin id: ${plugin.pluginId}`)
    }
    if (this.entries.has(plugin.pluginId)) {
      throw new Error(`Built-in CLI plugin id already registered: ${plugin.pluginId}`)
    }
    this.entries.set(plugin.pluginId, plugin)
    return this
  }

  get(pluginId: string): BuiltinCliPlugin | undefined {
    return this.entries.get(pluginId)
  }

  list(): readonly BuiltinCliPlugin[] {
    return [...this.entries.values()]
  }

  /** Register every plugin's commands on the Commander program in registration order. */
  registerCommands(program: Command): void {
    for (const plugin of this.entries.values()) plugin.register(program)
  }
}
