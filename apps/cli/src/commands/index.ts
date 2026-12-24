import { BuiltinCliPluginRegistry, type BuiltinCliPlugin } from './registry.js'
import { jobsCliPlugin } from './jobs.js'
import { runsCliPlugin } from './runs.js'
import { catalogCliPlugin } from './catalog.js'
import { pluginsCliPlugin } from './plugins.js'

export type { BuiltinCliPlugin } from './registry.js'
export { BuiltinCliPluginRegistry } from './registry.js'

/** Built-in CLI plugin modules in help/registration order. */
export const BUILTIN_CLI_PLUGINS: readonly BuiltinCliPlugin[] = [jobsCliPlugin, runsCliPlugin, catalogCliPlugin, pluginsCliPlugin]

/** Process-wide registry used by the CLI kernel; custom modules can be registered before the program is built. */
export const builtinCliPluginRegistry = new BuiltinCliPluginRegistry(BUILTIN_CLI_PLUGINS)
