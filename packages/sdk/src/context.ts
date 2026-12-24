import type {} from 'cordis'
import type {
  ApiService,
  AuditService,
  AuthService,
  DbService,
  EventsService,
  GraphService,
  JobsService,
  PluginsService,
  RunnerService,
  SchedulerService,
  BackfillService,
  AlertsService,
  TriggersService,
} from './services.js'
import type { PluginExtensionsService } from './extensions.js'
import type { JobResourcesService } from './job-assets.js'
import type {
  AssetsService,
  NodeRegistryService,
  ProcessService,
  SecretsService,
} from './node.js'

/**
 * Cordis Context module extension. Every core service is provided by a Cordis
 * plugin on `ctx`; plugins inject the services they need and read them from
 * `ctx.<name>`.
 */
declare module 'cordis' {
  interface Context {
    db: DbService
    auth: AuthService
    audit: AuditService
    jobs: JobsService
    graph: GraphService
    nodes: NodeRegistryService
    runner: RunnerService
    scheduler: SchedulerService
    backfill: BackfillService
    alerts?: AlertsService
    triggers: TriggersService
    events: EventsService
    plugins: PluginsService
    api: ApiService
    process: ProcessService
    secrets: SecretsService
    assets: AssetsService
    /** Optional job-scoped resources service (provided by core when configured). */
    jobResources?: JobResourcesService
    extensions: PluginExtensionsService
  }
}
