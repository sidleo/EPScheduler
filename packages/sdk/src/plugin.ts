/** Static package.json of a plugin package (docs/plugin-spec.md §3). */
export interface EpsPluginManifest {
  name: string
  version: string
  type?: string
  main?: string
  exports?: unknown
  engines?: {
    epscheduler?: string
    node?: string
    [key: string]: string | undefined
  }
  epscheduler?: {
    apiVersion?: number
    displayName?: string
    description?: string
    permissions?: string[]
    nodes?: PluginNodeDeclaration[]
    /** Optional plugin-id dependencies (external packages may declare this; built-ins use BuiltinPluginInput.requires). */
    requires?: string[]
  }
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  [key: string]: unknown
}

export interface PluginNodeDeclaration {
  code: string
  displayName: string
}

/** One entry of `eps-plugins.json` (docs/plugin-spec.md §6). */
export interface ReleaseIndexEntry {
  name: string
  version: string
  displayName?: string
  description?: string
  tarball: string
  sha256: string
  engines: { epscheduler: string; node?: string }
  apiVersion: number
  permissions?: string[]
  nodes?: PluginNodeDeclaration[]
}

/** Release index `eps-plugins.json`. */
export interface ReleaseIndex {
  format: number
  release: string
  commit: string
  plugins: ReleaseIndexEntry[]
}

/** Shape of `POST /api/plugins/resolve` response release metadata. */
export interface PluginReleaseMetadata {
  tag: string
  commit: string
  url: string
}

export const EPS_PLUGIN_API_VERSION = 1
export const EPS_RELEASE_INDEX_FORMAT = 1
export const EPS_RELEASE_INDEX_FILE = 'eps-plugins.json'

/** Package.json script names that are install-time lifecycle scripts and therefore forbidden in plugin packages. */
export const FORBIDDEN_PLUGIN_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepare',
  'prepack',
  'postpack',
  'prepublish',
  'prepublishOnly',
] as const
