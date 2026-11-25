/**
 * The Melete service. One process with separate modules: api, jobs, broker,
 * gateway, connectors, knowledge, events. In Compose its database role cannot
 * read the `secret` table; only the secret store, on the effects role's pool, can
 * (db/roles.ts). It holds no Docker socket: melete-cells does, and starts
 * containers for it from fixed profiles only (cells/policy.ts).
 *
 * Modules register their API surfaces against injected durable dependencies.
 * The public API serves /health, the job and account surfaces, and the
 * knowledge surface; the effect listener serves broker, API action reads, and
 * model traffic on its own internal port.
 */

import {
  type AttemptBundle,
  type CapabilityClaims,
  CONVERSATIONS_READ_TOOL_NAME,
  type QuestioningRuntimeAdapter,
  type RuntimeAdapter,
} from '@melete/contracts';
import { brokerCatalogState } from '@melete/runtime-hermes';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { ZodError } from 'zod';
import { AccountRemovalService } from './account/removal.ts';
import { mountAccount } from './account/routes.ts';
import { startAccessSweep } from './api/account-access.ts';
import { mountActions } from './api/actions.ts';
import { mountApprovals } from './api/approvals.ts';
import { mountArtifacts } from './api/artifacts.ts';
import { mountAttention } from './api/attention.ts';
import { mountAuth } from './api/auth.ts';
import { mountComposio } from './api/composio.ts';
import { connectorLiveness, mountConnections, mountDefaultConnections } from './api/connections.ts';
import { ServiceError } from './api/errors.ts';
import { mountEvents } from './api/events.ts';
import { mountFiles } from './api/files.ts';
import { mountJobs } from './api/jobs.ts';
import { apiFetch, resolveApiNetwork, trustedProxy } from './api/listener.ts';
import type { LoginThrottle } from './api/login-throttle.ts';
import { mountModelSettings } from './api/model-settings.ts';
import { mountMyUsage } from './api/my-usage.ts';
import { mountNeedsYouSource } from './api/needs-you-source.ts';
import { mountOidc, passwordSignInGate } from './api/oidc.ts';
import { mountOperations } from './api/operations.ts';
import { mountPolicy } from './api/policy.ts';
import { mountProviderSignIn } from './api/provider-signin.ts';
import { mountQuestions } from './api/questions.ts';
import { mountReactions, type SpaceResolver } from './api/reactions.ts';
import { mountRepairs, RepairReadService } from './api/repairs.ts';
import { mountReplies } from './api/replies.ts';
import { mountScreenshots } from './api/screenshots.ts';
import { claimNotice, recordConfiguredCode } from './api/setup-code.ts';
import { mountSignIns } from './api/sign-ins.ts';
import { mountTriggers } from './api/triggers.ts';
import { mountHealthDetail, mountUsage } from './api/usage.ts';
import {
  conversationContext,
  mountVoice,
  PostgresVoiceAllowance,
  type VoiceProviders,
  voiceLimitsFromEnv,
  voicePrivacyFrom,
  voiceProvidersFromEnv,
} from './api/voice.ts';
import { configuredVoiceCompanion, type VoiceCompanion } from './api/voice-companion.ts';
import { mountApps } from './apps/routes.ts';
import { mountAppViews } from './apps/serve.ts';
import { attachmentSettingsFromEnv } from './attachments/limits.ts';
import { gatewayAttachments } from './attachments/model.ts';
import {
  configuredPictureReader,
  type PictureReader,
  PictureReadings,
  readSentPictures,
} from './attachments/reading.ts';
import { roomAttachments } from './attachments/rooms.ts';
import { mountAttachments } from './attachments/routes.ts';
import { AttachmentService } from './attachments/store.ts';
import { defaultLevels } from './broker/autonomy.ts';
import { verifyCapability } from './broker/capability.ts';
import { pendingRuntimeWait } from './broker/runtime-wait.ts';
import { configuredSearchGateway } from './broker/search-gateway.ts';
import type { BrokerService } from './broker/service.ts';
import { startEffectBoundary } from './broker/start.ts';
import { experienceCallChat } from './call/chat.ts';
import { CallService, callVoiceFromEnv, NO_CALLS, PostgresCallUsage } from './call/service.ts';
import type { CallTiming } from './call/session.ts';
import { CompanyReplyPoller, connectorReplyMailbox } from './companies/replies.ts';
import { closeInterruptedScans } from './companies/repository.ts';
import { type CompaniesDeps, mountCompanies } from './companies/routes.ts';
import { companiesDeps } from './companies/service.ts';
import { builtinEnvironment, ensureBuiltinConnections } from './connectors/builtin.ts';
import { authConfigsSetting, ComposioCatalog } from './connectors/composio-catalog.ts';
import { ComposioTriggers, startComposioUpkeep } from './connectors/composio-triggers.ts';
import {
  type ConfiguredConnection,
  type ConnectorFactory,
  configuredBrowserSessions,
  connectorFactoryFor,
  connectorOptionsFromEnv,
  connectorsFromEnv,
  readConnectionConfig,
} from './connectors/configured.ts';
import { startTrashSweep } from './connectors/files-trash.ts';
import { managedRevocation, startManagedRemovalSweep } from './connectors/managed-accounts.ts';
import { DockerStdioLauncher } from './connectors/mcp-stdio-docker.ts';
import type { ConnectorRegistry } from './connectors/registry.ts';
import {
  connectionRevocation,
  mcpIssuerFetch,
  spaceAccessWithdrawal,
  startSecretSweep,
} from './connectors/revocation.ts';
import {
  PostgresSecretRepository,
  SealedSecretStore,
  useEffectsPool,
} from './connectors/secrets.ts';
import { SignInVault } from './connectors/sign-in-vault.ts';
import type { CallVoice } from './connectors/speech-engine.ts';
import { keylessSearchNotice, webSearchFromEnv } from './connectors/web-search.ts';
import {
  type Database,
  IDLE_IN_TRANSACTION_TIMEOUT_MS,
  openDatabase,
  pingDatabase,
} from './db/client.ts';
import { assertMigrated, migrateDatabase } from './db/migrate.ts';
import { checkRoles } from './db/roles.ts';
import { owner } from './db/schema.ts';
import { mountDevices } from './devices/routes.ts';
import { moveWorkspaceScreensUntilDone } from './devices/screens.ts';
import { DeviceService } from './devices/service.ts';
import { startEgressRetention } from './egress/records.ts';
import { demonstrationWarnings, type Env, loadEnv, parseBrokerBind } from './env.ts';
import { EventStream } from './events/stream.ts';
import { type AccountMailer, accountMailerFromEnv } from './experience/account-mail.ts';
import { configuredAckWriter } from './experience/ack.ts';
import { ExperienceBeliefs } from './experience/beliefs.ts';
import { readConversation, searchConversations } from './experience/earlier.ts';
import { ExperienceEffects } from './experience/effects.ts';
import { ExperienceMemory } from './experience/memory.ts';
import { removeDeletedRoutineThreads, removeJobs } from './experience/removal.ts';
import { mountExperience } from './experience/routes.ts';
import type { ExperienceService } from './experience/service.ts';
import { startersFromSetting } from './experience/starters.ts';
import { unseenReminders } from './experience/unread.ts';
import { trashOrphanedWorkspaces } from './experience/workspace-trash.ts';
import {
  installationFeatures,
  mountFeatureGate,
  mountPersonFeatureGate,
  type PersonFeatureSource,
} from './features.ts';
import type { FeedbackLimiter } from './feedback/rate-limit.ts';
import { feedbackWebhook, mountFeedback } from './feedback/routes.ts';
import { providerSignIn } from './gateway/configured.ts';
import type { ProviderSignIn } from './gateway/credentials.ts';
import type { GatewayOptions } from './gateway/index.ts';
import { ModelSettingsService } from './gateway/model-settings.ts';
import { routingFromEnv, routingWarnings } from './gateway/routing.ts';
import { type SpendingGuard, spendingFromEnv } from './gateway/spending.ts';
import type { UsageClass } from './gateway/usage-class.ts';
import { startUsageRollup } from './gateway/usage-day.ts';
import {
  alertSendersFromEnv,
  cellsProbe,
  type HealthDetail,
  HealthMonitor,
  healthDetail,
  spendAlertsFromEnv,
  statfsFree,
} from './health/monitor.ts';
import { IDENTITY_JWKS_PATH, IdentitySigner } from './identity/assertion.ts';
import { mountIntents } from './intents/routes.ts';
import { IntentService, undoThrough } from './intents/service.ts';
import { ApprovalService } from './jobs/approvals.ts';
import { AttentionService } from './jobs/attention.ts';
import { withHistorySummary } from './jobs/history-extend.ts';
import { configuredHistorySummariser, type HistorySummariser } from './jobs/history-gateway.ts';
import { OperationService } from './jobs/operations.ts';
import { PolicyService } from './jobs/policy.ts';
import { QuestionService } from './jobs/questions.ts';
import { QUEUES, queueCreatesSchema, startQueue } from './jobs/queue.ts';
import { ReactionService } from './jobs/reactions.ts';
import { ReplyService } from './jobs/replies.ts';
import { markSeen } from './jobs/resting.ts';
import { AttemptRunner } from './jobs/runner.ts';
import { connectionScopesForJob } from './jobs/scopes.ts';
import { CONVERSATION_BUDGET, JobService } from './jobs/service.ts';
import { SubmissionService } from './jobs/submissions.ts';
import { TriggerService } from './jobs/triggers.ts';
import { unsettledSteps } from './jobs/unsettled.ts';
import { RuntimeCatalog } from './knowledge/catalog.ts';
import { type KnowledgeDeps, knowledgeRoutes } from './knowledge/routes.ts';
import { databaseSpaces, filesystemSpaces } from './knowledge/spaces.ts';
import { startStagedWriteSweep } from './knowledge/staged.ts';
import { attachConversationCorrections } from './learning/conversation.ts';
import { EngineSkillService } from './learning/engine-skills.ts';
import { EpisodeService } from './learning/episodes.ts';
import { ProcedureEvaluator } from './learning/evaluator.ts';
import { LearnedService } from './learning/learned.ts';
import { EngineSource } from './learning/learned-engine.ts';
import { mountLearned } from './learning/learned-routes.ts';
import { mountOwnSkills } from './learning/own-skills-routes.ts';
import { mountProcedures } from './learning/procedure-routes.ts';
import { ProcedureService } from './learning/procedures.ts';
import { mountProposals } from './learning/proposal-routes.ts';
import type { ProcedureProposer } from './learning/proposer.ts';
import { expireEpisodes, startEpisodeRetention } from './learning/retention.ts';
import { mountLearning } from './learning/routes.ts';
import { startLearning } from './learning/start.ts';
import { guardProcessLogs } from './log-guard.ts';
import { mountMcpServer } from './mcp-server/routes.ts';
import { startDeploymentMemory } from './memory/bootstrap.ts';
import { memoryScopeForSpace } from './memory/broker-trust.ts';
import { withMemoryRuntime } from './memory/context.ts';
import { MemoryError } from './memory/db.ts';
import { createDisputeSettler } from './memory/disputes.ts';
import { embeddingFromEnv } from './memory/embedding.ts';
import { configuredMemoryGateway } from './memory/gateway.ts';
import { type MemoryHealth, memoryHealth } from './memory/health.ts';
import { createMemoryRouter, type MemoryRouteOptions } from './memory/routes.ts';
import { searchMemory } from './memory/search.ts';
import { startServiceMemory } from './memory/start.ts';
import { OperatorConsole } from './operator/console.ts';
import { diskReading } from './operator/disk.ts';
import { mountOperatorConsole } from './operator/routes.ts';
import { InstanceRegistry, instanceId } from './ops/instance.ts';
import { stuckItems } from './ops/item-failures.ts';
import { Leases, leaseConnection } from './ops/leader.ts';
import { type LimitStore, PostgresLimitStore } from './ops/limiter.ts';
import { startRetention } from './ops/retention.ts';
import { identityIssuer, pageSecret } from './pages/config.ts';
import { mountPages } from './pages/routes.ts';
import {
  ownsSpace,
  refusedForRemoval,
  requestPrincipal,
  SPACE_BEING_CLEARED,
  spaceAuthority,
} from './principals/authority.ts';
import { mountEntitlements } from './principals/entitlements.ts';
import { startGuestExpiry } from './principals/expiry.ts';
import { mountPrincipals } from './principals/routes.ts';
import { PrincipalService } from './principals/service.ts';
import { requireSessionSpace } from './principals/session-space.ts';
import { withPrivacyGate } from './privacy/gate.ts';
import { defaultPrivacyRouter, PostgresPrivacyStore, PrivacyRouter } from './privacy/index.ts';
import { mountPrivacy } from './privacy/routes.ts';
import {
  attemptEngine,
  engineProtocol,
  providerAddress,
  servicePrivacyRouter,
} from './privacy/service.ts';
import { mountPush } from './push/routes.ts';
import { PushDispatcher, PushService, pushConfig } from './push/service.ts';
import { reachConfigFromEnv } from './reach/provider.ts';
import { mountReach } from './reach/routes.ts';
import { ReachService } from './reach/service.ts';
import { requestFailureText } from './request-failure.ts';
import { mountRoomCalendarShares } from './rooms/calendar-share-routes.ts';
import { roomReadsPictures } from './rooms/pictures.ts';
import { mountRooms } from './rooms/routes.ts';
import type { RoomSurface } from './rooms/surface.ts';
import { attachRuns, RunService } from './runs/service.ts';
import { withDeploymentContext } from './runtime/context.ts';
import { DockerHermesRuntimeAdapter, DockerSocketApi, endpointName } from './runtime/docker.ts';
import { assertDockerEngine } from './runtime/docker-engine.ts';
import { type AttemptTiming, SupervisedHermesRuntime } from './runtime/hermes.ts';
import { withPreparedEngine } from './runtime/prepare.ts';
import { StubRuntimeAdapter } from './runtime/stub.ts';
import {
  DockerRuntimeSupervisor,
  ProcessRuntimeSupervisor,
  type RuntimeSupervisor,
} from './runtime/supervisor.ts';
import { mountSandboxComputers, SandboxComputerService } from './sandbox/computer.ts';
import { sandboxKeyCheck } from './sandbox/connection.ts';
import { dockerEndpoint } from './sandbox/docker-default.ts';
import { mountSandboxPreviews, previewsFor, type SandboxPreviews } from './sandbox/preview.ts';
import { PREVIEW_PREFIX } from './sandbox/preview-path.ts';
import { startProcessMonitor } from './sandbox/process-monitor.ts';
import { startProcesses } from './sandbox/processes.ts';
import {
  type SandboxWiring,
  sandboxKeyChange,
  sandboxRemovalTeardown,
  startSandboxesFromEnv,
} from './sandbox/wiring.ts';
import { ComposioMeter, meterSettings, standingView } from './signals/managed-calls.ts';
import { SignalPoller } from './signals/poller.ts';
import { startObservationRetention } from './signals/retention.ts';
import { mountSituations } from './situations/routes.ts';
import { SituationService } from './situations/service.ts';
import { startSmsReplies } from './sms/inbox.ts';
import { mountSms } from './sms/routes.ts';
import { mountSpaceAudit } from './spaces/audit.ts';
import { mountSpacePolicy } from './spaces/policy.ts';
import { SpaceRemovalService } from './spaces/removal.ts';
import { mountSpaceRemoval } from './spaces/routes.ts';
import { type BlobStore, configuredBlobStore } from './storage/blob.ts';
import { BlobCollector } from './storage/gc.ts';
import { storagePerPersonBytes } from './storage/per-person.ts';
import { configuredTriageGateway, type TriageClassifier } from './triage/classifier.ts';
import { mountNeedsYou } from './triage/routes.ts';
import { TriageService } from './triage/service.ts';
import { isolated, isolatedPages, PAGE_VIEW_PREFIX, VIEW_PREFIX } from './viewer/headers.ts';
import { ViewTokens } from './viewer/tokens.ts';
import { mountBrowserLive } from './workers/browser/live-service.ts';
import { type BrowserSessionService, mountBrowserSessions } from './workers/browser/routes.ts';
import { mountBrowserSites } from './workers/browser/sites.ts';

export const VERSION = '0.2.1';

/** What the test connector grants every attempt when it is enabled. */
const TEST_CONNECTOR_SCOPES = ['test.send', 'test.read'];

export type AppDeps = {
  env: Env;
  db: Database | null;
  /** Connections for lock-free reads (DatabaseHandle.reader); left out, they use db. */
  reader?: Database;
  /** Long work in the background; built from `jobs` when left out. */
  runs?: RunService;
  loginThrottle?: LoginThrottle;
  /** Where request limits are counted. Left out, in Postgres when `sql` is given. */
  limits?: LimitStore;
  jobs?: JobService;
  triggers?: TriggerService;
  situations?: SituationService;
  /** What the person asked Melete to see through; built from `jobs` and `runs` when left out. */
  intents?: IntentService;
  /** Texts and calls to a person's own verified number. */
  reach?: ReachService;
  approvals?: ApprovalService;
  events?: EventStream;
  submissions?: SubmissionService;
  replies?: ReplyService;
  operations?: OperationService;
  policy?: PolicyService;
  attention?: AttentionService;
  questions?: QuestionService;
  repairs?: RepairReadService;
  reactions?: ReactionService;
  /**
   * Which space a request speaks for. Left out, it is the space the session
   * resolved for its authenticated principal. Supplied, it is whatever the
   * trusted session resolver says; request headers never supply this authority.
   */
  resolveSpace?: SpaceResolver;
  episodes?: EpisodeService;
  proposer?: ProcedureProposer;
  evaluator?: ProcedureEvaluator;
  checkDatabase: () => Promise<'ok' | 'unreachable' | 'not_configured'>;
  /** Whether automatic memory is reading what people say, for the operator. */
  checkMemory?: () => Promise<MemoryHealth | null>;
  /** Left out, the authenticated owner's database catalog resolves volume spaces. */
  knowledge?: KnowledgeDeps;
  memory?: MemoryRouteOptions;
  browserSessions?: BrowserSessionService;
  /** Saved sign-ins. Left out, built from `sql` and the master key. */
  signInVault?: SignInVault;
  /** The desktops in docker sandboxes, to watch and take over. */
  sandboxComputers?: SandboxComputerService;
  /** Previews of servers in agents' computers, and a person's stop and output of their processes. */
  sandboxPreviews?: SandboxPreviews;
  removals?: SpaceRemovalService;
  /** Accounts being deleted; started with the service so a deletion finishes after a restart. */
  accountRemovals?: AccountRemovalService;
  runtimeAdapter?: string;
  runner?: AttemptRunner;
  broker?: BrokerService;
  registry?: ConnectorRegistry;
  sql?: Sql;
  /** Phone presence. Left out, built from the database and the VAPID keys in the environment. */
  push?: PushService;
  /** Overrides for the company map: a test's store, extractor or handler. */
  companies?: Partial<CompaniesDeps>;
  /** The owner's model-provider sign-ins. Left out, built from `sql` and the master key. */
  providerSignIn?: ProviderSignIn;
  /** The voice providers. Left out, whatever the environment configures. */
  voice?: VoiceProviders;
  /** The light conversation voice mode keeps up while a turn runs. Left out, none. */
  voiceCompanion?: VoiceCompanion | null;
  /** Voice for calls. Left out, whatever the environment configures; null, no calls. */
  callVoice?: CallVoice | null;
  /** How a call paces its words; tests supply a quicker one. */
  callTiming?: Partial<CallTiming>;
  /** The router every model gateway of this service uses; Settings → Privacy edits it. */
  privacy?: PrivacyRouter;
  /** The model connected in the app. Left out, built from `db` and the sign-ins. */
  modelSettings?: ModelSettingsService;
  /** How many problem reports one person may send in a short time; a test supplies its clock. */
  feedbackLimiter?: FeedbackLimiter;
  /** The installation's spending caps; Settings shows usage from them. */
  spending?: SpendingGuard;
  /** The operator's health detail. Left out, the database and queue checks alone. */
  healthDetail?: () => Promise<HealthDetail>;
  /** Where published apps' files are kept. Left out, an app's files are not served. */
  blobs?: BlobStore;
  /** Signs app views. Left out, keyed from the master key. */
  viewTokens?: ViewTokens;
  /** Chat platforms people can talk to rooms from, besides the web. Left out, none. */
  roomSurfaces?: RoomSurface[];
  /** The files people send in chat. Left out, nothing can be attached. */
  attachments?: AttachmentService;
  /** Sorting what came in, for "Needs you". Left out, the list reads what is stored. */
  triage?: TriageService;
  /** Sends sign-in and reset links. Left out, the sender MELETE_SMTP_URL configures, if any. */
  accountMail?: AccountMailer;
  /**
   * Each person's own feature values, which can only turn a feature off for
   * them. Left out, everyone has the installation's features.
   */
  personFeatures?: PersonFeatureSource;
};

/** Each app's calls, for the server that takes their upstream WebSockets. */
const callServices = new WeakMap<object, CallService>();
/** The calls an app built, or null when it offers none. */
export const callServiceOf = (app: object): CallService | null => callServices.get(app) ?? null;

export function createApp(deps: AppDeps) {
  const db = deps.db;
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ServiceError)
      return c.json({ error: { code: error.code, message: error.message } }, error.status);
    if (refusedForRemoval(error))
      return c.json({ error: { code: 'scope_denied', message: SPACE_BEING_CLEARED } }, 403);
    if (error instanceof ZodError || error instanceof SyntaxError)
      return c.json(
        { error: { code: 'invalid_request', message: 'Request data is invalid.' } },
        400,
      );
    process.stderr.write(`request failed: ${requestFailureText(error)}\n`);
    return c.json(
      { error: { code: 'internal_error', message: 'The request could not be completed.' } },
      500,
    );
  });
  // First, so it runs last: nothing under the app view path leaves without the
  // isolation headers, whatever answered it.
  app.use(`${VIEW_PREFIX}*`, isolated);
  // The same for a preview of a server in an agent's computer.
  app.use(`${PREVIEW_PREFIX}*`, isolated);
  // And for a connection's page, under the policy its server and connection allow.
  app.use(`${PAGE_VIEW_PREFIX}*`, isolatedPages);
  // Rooms, shared spaces, guests and hand-offs answer 404 while switched off,
  // before sign-in, so an invite link and a guest's session meet the same answer.
  // The same for every feature the operator has turned off (features.ts).
  const features = installationFeatures(deps.env);
  const multiplayer = features.multiplayer;
  mountFeatureGate(app, features);
  // No name, address, id or search holds a NUL, and the database refuses one in
  // any text it is given: a query that carries one is refused here, for every
  // route, as invalid request data, never answered with a server error.
  app.use('*', async (c, next) => {
    for (const [name, value] of new URL(c.req.url).searchParams)
      if (name.includes('\u0000') || value.includes('\u0000'))
        throw new ServiceError('invalid_request', 'Request data is invalid.', 400);
    return next();
  });
  const connections =
    deps.db && deps.sql && deps.registry
      ? { db: deps.db, sql: deps.sql, registry: deps.registry, env: deps.env }
      : undefined;
  // Mounted before the routes it follows, so it runs once they have answered;
  // see mountDefaultConnections.
  if (connections) mountDefaultConnections(app, connections);
  // Limits every instance on the database shares; one instance alone counts the same.
  const limits = deps.limits ?? (deps.sql ? new PostgresLimitStore(deps.sql) : undefined);
  const devices = connections
    ? new DeviceService({
        ...connections,
        policy: deps.policy ?? (deps.jobs ? new PolicyService(deps.jobs) : undefined),
        ...(deps.jobs ? { jobs: deps.jobs } : {}),
      })
    : undefined;
  const accountMail = deps.accountMail ?? accountMailerFromEnv(deps.env);
  // Computers a new password, "sign out everywhere" or a disabled account
  // disconnected lose their connection the way a revoke from Settings ends it,
  // fencing running work.
  const devicesEnded = devices
    ? async (principalId: string, deviceIds: string[]) => {
        for (const id of deviceIds)
          await devices.revoke(id, principalId).catch((error: unknown) => {
            process.stderr.write(
              `a disconnected computer's connection was not closed: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          });
      }
    : undefined;
  // With password sign-in off, its routes are refused before they run.
  app.use(passwordSignInGate(deps.env));
  mountAuth(app, {
    ...deps,
    limits,
    accountMail,
    ...(devicesEnded ? { devicesEnded } : {}),
  });
  // Sign-in through the installation's identity provider, when one is set.
  mountOidc(app, { db: deps.db, env: deps.env });
  // Once sign-in has named the person: a feature turned off for them alone.
  mountPersonFeatureGate(app, features, deps.personFeatures);
  // Before every route that answers with a session, so its checks of a space
  // header, ?space_id and ?job_id run for all of them, files and apps included.
  mountPrincipals(app, deps.db, deps.env.MELETE_SPACES_DIR, deps.jobs);
  // The authenticated session names the space and the principal; a request header never does.
  const personalSpace: SpaceResolver =
    deps.resolveSpace ??
    (async (c) => {
      const spaceId = c.get('experienceSpaceId');
      if (!spaceId) return null;
      requireSessionSpace(c, spaceId);
      return { spaceId, principalId: c.get('owner')?.id };
    });
  if (deps.db)
    mountArtifacts(
      app,
      deps.db,
      { workRoot: deps.env.MELETE_WORK_DIR, spacesRoot: deps.env.MELETE_SPACES_DIR },
      personalSpace,
    );
  // The person's files in one list, deleted into the same trash the files tools use.
  if (deps.db)
    mountFiles(
      app,
      deps.db,
      { workRoot: deps.env.MELETE_WORK_DIR, spacesRoot: deps.env.MELETE_SPACES_DIR },
      personalSpace,
      { days: deps.env.MELETE_TRASH_DAYS, maxBytes: deps.env.MELETE_TRASH_MAX_MB * 1024 * 1024 },
      deps.sql ? { sql: deps.sql, quota: storagePerPersonBytes(deps.env) } : undefined,
    );
  // Apps a person can open, and the changes they make to their own.
  if (deps.sql)
    mountApps(app, {
      sql: deps.sql,
      ...(deps.blobs ? { blobs: deps.blobs } : {}),
      roots: { workRoot: deps.env.MELETE_WORK_DIR, spacesRoot: deps.env.MELETE_SPACES_DIR },
    });
  // Opening one: a view for the person, and the files it loads with its token.
  if (deps.sql)
    mountAppViews(app, {
      sql: deps.sql,
      ...(deps.blobs ? { blobs: deps.blobs } : {}),
      tokens: deps.viewTokens ?? new ViewTokens(deps.env.MELETE_MASTER_KEY),
    });
  if (deps.db) mountScreenshots(app, deps.db, deps.env.MELETE_WORK_DIR, personalSpace);
  if (deps.attachments)
    mountAttachments(
      app,
      deps.attachments,
      personalSpace,
      limits,
      multiplayer && deps.db ? roomAttachments(deps.db) : undefined,
    );
  // After mountPrincipals, so the owner-only guard it installs on every
  // non-GET under /spaces/:id runs before the handler that removes one.
  if (deps.removals && deps.db && deps.sql)
    mountSpaceRemoval(app, { db: deps.db, sql: deps.sql, removals: deps.removals });
  if (deps.db && deps.sql) mountSpaceAudit(app, { db: deps.db, sql: deps.sql });
  // What work in a space may use, set by its owner or the setup owner.
  if (deps.db) mountSpacePolicy(app, { db: deps.db });
  if (connections) mountConnections(app, connections);
  if (devices) mountDevices(app, devices, limits);
  const signIn = deps.providerSignIn ?? (deps.sql ? providerSignIn(deps.sql, deps.env) : undefined);
  // One reader of the model connected in the app, for its routes and the companies scan.
  const modelSettings =
    deps.modelSettings ??
    (deps.db ? new ModelSettingsService({ db: deps.db, env: deps.env, signIn }) : undefined);
  if (deps.db && modelSettings) {
    mountProviderSignIn(app, { db: deps.db, signIn });
    mountModelSettings(app, { db: deps.db, settings: modelSettings });
  }
  if (deps.spending)
    mountUsage(app, {
      spending: deps.spending,
      ...(deps.sql ? { sql: deps.sql } : {}),
      isOwner: async (actor) => {
        if (!actor || !deps.db) return false;
        const [installation] = await deps.db.select({ id: owner.id }).from(owner).limit(1);
        return installation?.id === actor;
      },
      ...(modelSettings ? { roles: (actor) => modelSettings.roles(actor) } : {}),
    });
  // Each person's own usage, for Settings: never anyone else's, whoever asks.
  if (deps.spending && deps.sql) mountMyUsage(app, { spending: deps.spending, sql: deps.sql });
  const submissions =
    deps.submissions ?? (deps.jobs ? new SubmissionService(deps.jobs) : undefined);
  const replies =
    deps.replies ??
    (deps.jobs && submissions ? new ReplyService(deps.jobs, submissions) : undefined);
  if (deps.jobs) mountJobs(app, deps.jobs, submissions);
  if (deps.jobs) {
    const episodes = deps.episodes ?? new EpisodeService(deps.jobs);
    const procedures = new ProcedureService(deps.jobs);
    mountLearning(app, episodes);
    if (deps.proposer) mountProposals(app, deps.proposer);
    const engine = new EngineSkillService(deps.jobs);
    mountProcedures(app, procedures, deps.evaluator, engine);
    mountLearned(
      app,
      new LearnedService(deps.jobs, procedures, episodes, [new EngineSource(engine)]),
    );
  } else if (deps.proposer) mountProposals(app, deps.proposer);
  if (deps.db) mountOwnSkills(app, { db: deps.db, spacesRoot: deps.env.MELETE_SPACES_DIR });
  if (replies) mountReplies(app, replies);
  if (db) mountActions(app, db, deps.broker);
  if (deps.jobs) mountOperations(app, deps.operations ?? new OperationService(deps.jobs));
  if (deps.jobs) mountPolicy(app, deps.policy ?? new PolicyService(deps.jobs), deps.registry);
  const attention = deps.attention ?? (deps.jobs ? new AttentionService(deps.jobs) : undefined);
  if (deps.jobs && attention) mountAttention(app, attention);
  if (deps.jobs) {
    mountReactions(app, deps.reactions ?? new ReactionService(deps.jobs, attention), personalSpace);
  }
  const questions =
    deps.questions ?? (deps.jobs ? new QuestionService(deps.jobs, submissions) : undefined);
  if (questions) mountQuestions(app, questions);
  if (deps.db) mountRepairs(app, deps.repairs ?? new RepairReadService(deps.db));
  if (deps.triggers) mountTriggers(app, deps.triggers, db);
  // A connection's pages, and its server's reports on them.
  if (db && deps.sql && deps.triggers) {
    const triggers = deps.triggers;
    mountPages(app, {
      db,
      sql: deps.sql,
      secret: pageSecret(deps.env),
      deliver: (input) => triggers.deliver(input),
    });
  }
  // Entitlements an operator grants, and the keys connections check assertions with.
  if (db && deps.sql) mountEntitlements(app, { db, sql: deps.sql });
  {
    const signer = new IdentitySigner(pageSecret(deps.env), identityIssuer(deps.env));
    // Public and the same for everyone: a server may keep it a few minutes, and
    // reads it again when it meets a key it does not know.
    app.get(IDENTITY_JWKS_PATH, (c) => {
      c.header('Cache-Control', 'public, max-age=300');
      return c.json(signer.jwks());
    });
  }
  const noticing =
    deps.situations ??
    (deps.jobs && deps.triggers
      ? new SituationService({ jobs: deps.jobs, triggers: deps.triggers })
      : undefined);
  if (noticing) mountSituations(app, noticing);
  const longWork =
    deps.runs ?? deps.runner?.runs ?? (deps.jobs ? new RunService(deps.jobs) : undefined);
  // Taking everything along, and deleting an account.
  if (deps.sql) {
    const sql = deps.sql;
    const accounts =
      deps.accountRemovals ??
      (deps.removals && deps.db && deps.jobs
        ? new AccountRemovalService({
            sql,
            spaces: deps.removals,
            principals: new PrincipalService(deps.db, deps.env.MELETE_SPACES_DIR, deps.jobs),
            ...(deps.env.MELETE_BROWSER_SPACE
              ? { browserSpace: deps.env.MELETE_BROWSER_SPACE }
              : {}),
            removeChats: (ids) =>
              removeJobs(
                {
                  jobs: deps.jobs as JobService,
                  sql,
                  runner: deps.runner,
                  blobs: deps.attachments?.store,
                  workspaces: {
                    workRoot: deps.env.MELETE_WORK_DIR,
                    days: deps.env.MELETE_TRASH_DAYS,
                    spacesRoot: deps.env.MELETE_SPACES_DIR,
                  },
                },
                ids,
              ),
          })
        : undefined);
    mountAccount(app, {
      sql,
      spacesRoot: deps.env.MELETE_SPACES_DIR,
      ...(longWork
        ? {
            runs: async (spaceId: string, runId: string) =>
              longWork.markdown(await longWork.requireRun(spaceId, runId)),
          }
        : {}),
      memory: async (spaceId, principalId) => {
        const file = await new ExperienceBeliefs(new ExperienceMemory(sql)).export(
          spaceId,
          principalId,
          { format: 'json' },
        );
        return 'content' in file ? file.content : null;
      },
      ...(accounts ? { accounts } : {}),
    });
    // The installation's owner runs it from the web app as from the host.
    mountOperatorConsole(
      app,
      new OperatorConsole({
        sql,
        env: deps.env,
        ...(accounts ? { accounts } : {}),
        ...(deps.spending ? { spending: deps.spending } : {}),
        ...(accountMail ? { mailer: accountMail } : {}),
        ...(devicesEnded ? { devicesEnded } : {}),
        health:
          deps.healthDetail ??
          (() => healthDetail({ version: VERSION, database: deps.checkDatabase, sql })),
        disk: () => diskReading(deps.env),
        version: VERSION,
      }),
    );
  }
  const intents =
    deps.intents ??
    (deps.jobs && longWork
      ? new IntentService({ jobs: deps.jobs, runs: longWork, situations: noticing })
      : undefined);
  // Cancelling an intent takes back what its work changed, newest first, the
  // way the person's own Undo would, each step on its own receipt.
  if (intents && !intents.deps.reverse && deps.sql && deps.broker && deps.registry) {
    const undoing = new ExperienceEffects(deps.sql, deps.broker, deps.registry);
    intents.deps.reverse = undoThrough((spaceId, actionId) => undoing.undo(spaceId, actionId));
  }
  if (intents) mountIntents(app, intents);
  const reachDb = deps.db;
  const reaching =
    deps.reach ??
    (reachDb
      ? new ReachService({
          db: reachDb,
          config: reachConfigFromEnv(deps.env),
          ...(noticing ? { ack: (principalId, id) => noticing.ack(principalId, id) } : {}),
          seen: (principalId) =>
            markSeen(reachDb, principalId, deps.env.MELETE_REST_ROUTINES_AFTER_DAYS),
        })
      : undefined);
  if (reaching && features.phone) mountReach(app, reaching);
  if (deps.approvals) mountApprovals(app, deps.approvals);
  // The router every model call made from these routes goes through, and the
  // one Settings → Privacy edits.
  const privacy =
    deps.privacy ??
    (deps.sql
      ? new PrivacyRouter({
          store: new PostgresPrivacyStore(deps.sql, () => deps.env.MELETE_MASTER_KEY),
        })
      : defaultPrivacyRouter());
  // Before the experience routes, which answer every operation they do not implement.
  const needsSql = deps.sql;
  if (needsSql)
    mountNeedsYou(
      app,
      deps.triage ??
        new TriageService({
          sql: needsSql,
          classifier: null,
          ...(noticing ? { situations: (principalId) => noticing.list(principalId) } : {}),
          reminders: (principalId) => unseenReminders(needsSql, principalId),
        }),
    );
  if (deps.sql && deps.attachments)
    mountNeedsYouSource(app, {
      sql: deps.sql,
      attachments: deps.attachments,
      resolveSpace: personalSpace,
    });
  if (deps.db) mountPrivacy(app, { router: () => privacy, providerUrl: providerAddress(deps.env) });
  // Calls speak into the conversation through the experience service, which is
  // mounted below; a call is only bound once both exist.
  let callExperience: ExperienceService | null = null;
  const callVoice = deps.callVoice !== undefined ? deps.callVoice : callVoiceFromEnv(deps.env);
  const callDb = deps.db;
  const callSql = deps.sql;
  const calls =
    features.voice && callVoice && callDb && callSql
      ? new CallService({
          voice: callVoice,
          usage: new PostgresCallUsage(callSql),
          monthlyMinutes: deps.env.MELETE_CALL_MONTHLY_MINUTES,
          ...(deps.callTiming ? { timing: deps.callTiming } : {}),
          chat: (scope, since) => {
            if (!callExperience) throw new Error('Conversations are not ready for calls.');
            return experienceCallChat({
              sql: callSql,
              experience: callExperience,
              scope,
              since,
              companion: deps.voiceCompanion ?? null,
              context: (id, agentId) => conversationContext(callDb, id, agentId),
            });
          },
        })
      : null;
  if (deps.db && features.voice)
    mountVoice(app, {
      db: deps.db,
      allowance: deps.sql ? new PostgresVoiceAllowance(deps.sql) : undefined,
      providers: deps.voice ?? voiceProvidersFromEnv(deps.env),
      limits: voiceLimitsFromEnv(deps.env),
      // Voice goes to its provider directly, so it follows the router's private marks.
      privacy: voicePrivacyFrom(privacy),
      companion: deps.voiceCompanion ?? null,
      call: calls,
    });
  if (deps.db) mountPush(app, deps.push ?? new PushService(deps.db, pushConfig(deps.env)));
  const experience =
    deps.db &&
    mountExperience(app, {
      db: deps.db,
      ...(deps.reader ? { reader: deps.reader } : {}),
      jobs: deps.jobs,
      submissions,
      runner: deps.runner,
      sql: deps.sql,
      broker: deps.broker,
      registry: deps.registry,
      questions,
      memoryJournal: deps.memory?.journal,
      memoryProvision: deps.memory?.provision,
      triggers: deps.triggers,
      changes: deps.events,
      browser: Boolean(deps.browserSessions) && features.browser,
      privacy,
      runs: longWork,
      attachments: deps.attachments,
      workspaces: {
        workRoot: deps.env.MELETE_WORK_DIR,
        days: deps.env.MELETE_TRASH_DAYS,
        spacesRoot: deps.env.MELETE_SPACES_DIR,
      },
      ...(connections ? { liveness: connectorLiveness(connections) } : {}),
      starters: startersFromSetting(deps.env.MELETE_STARTERS),
      multiplayer,
    });
  callExperience = experience || null;
  if (calls) callServices.set(app, calls);
  // Rooms: shared spaces where several people talk to one agent. Switched
  // off, no room request is started, by a route or by a chat platform.
  if (multiplayer && deps.db && deps.jobs && submissions)
    mountRoomCalendarShares(app, { db: deps.db });
  if (multiplayer && deps.db && deps.jobs && submissions)
    mountRooms(app, {
      db: deps.db,
      jobs: deps.jobs,
      submissions,
      principals: new PrincipalService(deps.db, deps.env.MELETE_SPACES_DIR, deps.jobs),
      runner: deps.runner,
      events: experience ? experience.events : undefined,
      permissions: experience ? experience.permissions : undefined,
      changes: deps.events,
      computers: deps.sandboxComputers,
      memory: deps.memory,
      env: deps.env,
      triggers: deps.triggers,
      surfaces: deps.roomSurfaces,
      ...(modelSettings
        ? {
            readsPictures: (spaceId: string) =>
              roomReadsPictures(modelSettings, routingFromEnv(deps.env), spaceId),
          }
        : {}),
    });
  if (connections && features.sms) {
    const factory = connectorFactoryFor(connections.registry, () =>
      connectorOptionsFromEnv(connections.sql, connections.env),
    );
    mountSms(app, {
      db: connections.db,
      sql: connections.sql,
      secrets: factory.secrets,
      publicUrl: deps.env.MELETE_PUBLIC_URL,
      twilio: factory.options.twilio,
      experience: experience ?? undefined,
      seen: (principalId) =>
        markSeen(connections.db, principalId, deps.env.MELETE_REST_ROUTINES_AFTER_DAYS),
    });
    // Apps to connect through Composio, and the address its triggers deliver to.
    const composio = factory.options.composio;
    mountComposio(app, {
      ...(composio
        ? {
            catalog: new ComposioCatalog(
              composio.client,
              new Set(authConfigsSetting(deps.env.COMPOSIO_AUTH_CONFIGS).keys()),
            ),
            triggers: new ComposioTriggers({
              sql: connections.sql,
              client: composio.client,
              ...(composio.meter ? { meter: composio.meter } : {}),
            }),
          }
        : {}),
      ...(deps.env.COMPOSIO_WEBHOOK_SECRET
        ? { webhookSecret: deps.env.COMPOSIO_WEBHOOK_SECRET }
        : {}),
    });
  }
  if (deps.db && features.companies)
    mountCompanies(app, {
      ...companiesDeps({
        db: deps.db,
        sql: deps.sql,
        registry: deps.registry,
        env: deps.env,
        privacy,
        jobs: deps.jobs,
        triggers: deps.triggers,
        modelSettings,
        spending: deps.spending,
      }),
      ...(noticing
        ? {
            accepted: async (owner, itemId, byPerson) => {
              await noticing.acceptCommitment({
                spaceId: owner.spaceId,
                principalId: owner.principalId,
                itemId,
                byPerson,
              });
              // Taken up by the person, it is something they asked Melete to see through.
              if (byPerson) await intents?.adoptCommitment({ ...owner, itemId });
            },
          }
        : {}),
      ...(intents
        ? {
            chased: async (owner, awaitedId, byPerson) => {
              if (byPerson) await intents.adoptChase({ ...owner, awaitedId });
            },
          }
        : {}),
      ...deps.companies,
    });
  if (deps.db && deps.sql)
    mountMcpServer(app, {
      db: deps.db,
      sql: deps.sql,
      env: deps.env,
      broker: deps.broker,
      registry: deps.registry,
      limits,
    });
  if (deps.db)
    mountFeedback(app, {
      db: deps.db,
      version: VERSION,
      limiter: deps.feedbackLimiter,
      limits,
      ...(deps.env.MELETE_FEEDBACK_WEBHOOK_URL
        ? {
            webhook: feedbackWebhook(
              deps.env.MELETE_FEEDBACK_WEBHOOK_URL,
              deps.env.MELETE_PUBLIC_URL ?? null,
            ),
          }
        : {}),
    });
  if (deps.events && deps.jobs) mountEvents(app, deps.events, deps.jobs);
  if (deps.memory)
    app.route(
      '/',
      createMemoryRouter({
        ...deps.memory,
        resolveScope: async (request) => {
          const scope = await deps.memory?.resolveScope?.(request);
          const actor = requestPrincipal();
          if (!scope || !actor || !deps.db) return null;
          const access = await spaceAuthority(deps.db, scope.spaceId, actor);
          // A space's memory is its owner's: the person who made a room, not
          // the owners they added, who read what the room shares as members do.
          const owns = ownsSpace(access);
          return {
            ...scope,
            principalId: actor,
            membershipGeneration: access.generation,
            role: owns ? 'owner' : 'reader',
            audience: owns ? scope.audience : 'space',
          };
        },
      }),
    );
  // A person's saved sign-ins, sealed under the installation's key.
  const signIns =
    deps.signInVault ??
    (deps.sql
      ? new SignInVault(
          deps.sql,
          new SealedSecretStore(
            new PostgresSecretRepository(deps.sql),
            () => deps.env.MELETE_MASTER_KEY,
          ),
        )
      : undefined);
  if (signIns && features.browser) mountSignIns(app, signIns);
  if (deps.browserSessions && features.browser) {
    mountBrowserSessions(app, deps.browserSessions);
    mountBrowserLive(app, deps.browserSessions);
    mountBrowserSites(app, deps.browserSessions.sites);
  }
  if (deps.sandboxComputers && features.computer) mountSandboxComputers(app, deps.sandboxComputers);
  if (deps.sandboxPreviews && features.computer) mountSandboxPreviews(app, deps.sandboxPreviews);

  // Use through Composio against each limit is part of the operator's health detail.
  const composioMeter =
    deps.env.COMPOSIO_API_KEY && deps.sql
      ? new ComposioMeter(deps.sql, meterSettings(deps.env))
      : undefined;
  const baseDetail =
    deps.healthDetail ??
    (() => healthDetail({ version: VERSION, database: deps.checkDatabase, sql: deps.sql }));
  mountHealthDetail(app, {
    token: deps.env.MELETE_OPERATOR_TOKEN,
    detail: async () => {
      const detail = await baseDetail();
      const standing = await composioMeter?.standing().catch(() => null);
      return standing ? { ...detail, composio: standingView(standing) } : detail;
    },
  });

  app.get('/health', async (c) => {
    const database = await deps.checkDatabase();
    // 503 while the database is down, so a monitor that reads only the status code sees it.
    return c.json(
      {
        status: database === 'unreachable' ? 'degraded' : 'ok',
        version: VERSION,
        database,
        runtime_adapter: deps.runtimeAdapter,
        runtime_supervisor:
          deps.runtimeAdapter === 'hermes' ? deps.env.MELETE_RUNTIME_SUPERVISOR : null,
        ...(database === 'ok' && deps.checkMemory
          ? { memory: (await deps.checkMemory().catch(() => null)) ?? undefined }
          : {}),
        time: new Date().toISOString(),
      },
      database === 'unreachable' ? 503 : 200,
    );
  });

  app.route(
    '/',
    knowledgeRoutes({
      ...(deps.knowledge ?? {
        spaces: deps.db
          ? databaseSpaces(deps.db, deps.env.MELETE_SPACES_DIR)
          : filesystemSpaces(deps.env.MELETE_SPACES_DIR),
      }),
      ...(db
        ? {
            authorizeSpace: async (id: string) => ({
              owner: ownsSpace(await spaceAuthority(db, id, requestPrincipal())),
            }),
          }
        : {}),
    }),
  );

  app.notFound((c) =>
    c.json(
      {
        error: {
          code: 'not_found',
          message: 'There is no endpoint at this path. See packages/contracts/openapi.json.',
        },
      },
      404,
    ),
  );

  return app;
}

/** This instance's name and the instances running beside it, for the Docker backends. */
const instanceOf = (instances: InstanceRegistry | undefined) =>
  instances
    ? { id: instances.id, running: (staleAfterMs?: number) => instances.others(staleAfterMs) }
    : undefined;

/** Whether this instance runs the named singleton work now. Without a database, it is alone. */
const leading = (leases: Leases | undefined, name: string) =>
  leases ? leases.leads(name) : Promise.resolve(true);

/** Wire the real dependencies. Called only when this file is the entry point. */
export async function bootstrap(
  options: {
    env?: Env;
    runtime?: RuntimeAdapter;
    workers?: boolean;
    effects?: boolean;
    /** Observers exercise the real entry point without replacing the runtime. */
    onBundle?: (bundle: AttemptBundle) => void;
    onTiming?: (timing: AttemptTiming) => void;
    fakeProvider?: GatewayOptions['fake'];
  } = {},
) {
  const env = options.env ?? loadEnv();
  // A feature the operator turned off is not started at all, besides its routes being refused.
  const features = installationFeatures(env);
  // Compose selects the supervised Docker adapter before any dependencies start.
  if (!options.runtime && !['hermes', 'docker', 'stub'].includes(env.MELETE_RUNTIME_ADAPTER)) {
    throw new Error('MELETE_RUNTIME_ADAPTER must be hermes, docker or stub.');
  }
  if (!['process', 'docker'].includes(env.MELETE_RUNTIME_SUPERVISOR))
    throw new Error('MELETE_RUNTIME_SUPERVISOR must be process or docker.');
  if (
    !options.runtime &&
    env.MELETE_RUNTIME_ADAPTER === 'hermes' &&
    env.MELETE_RUNTIME_SUPERVISOR === 'process'
  )
    process.stderr.write(
      "WARNING: Hermes process attempts are not sandboxed and run with the service user's OS access. Use the Docker supervisor for container isolation.\n",
    );
  for (const warning of demonstrationWarnings(env)) process.stderr.write(`WARNING: ${warning}\n`);
  for (const warning of routingWarnings(
    env as unknown as Record<string, string | undefined>,
    routingFromEnv(env),
  ))
    process.stderr.write(`WARNING: ${warning}\n`);
  // An engine the supervisor cannot drive is named here, before the database is
  // opened or migrated, instead of as a Docker 400 on the first attempt.
  // With the cell service configured, it holds the socket and this service reaches the engine through it.
  const docker = dockerEndpoint(env);
  if (!options.runtime && env.MELETE_RUNTIME_ADAPTER === 'docker')
    await assertDockerEngine(new DockerSocketApi(docker), endpointName(docker));
  const handle = env.DATABASE_URL
    ? openDatabase(
        env.DATABASE_URL,
        env.MELETE_DB_POOL_MAX,
        IDLE_IN_TRANSACTION_TIMEOUT_MS,
        env.MELETE_DB_READ_POOL_MAX,
      )
    : null;
  // With separate database roles, the one role that may read the secret table
  // has a pool of its own, and only the secret store uses it.
  const effectsHandle =
    handle && env.MELETE_EFFECTS_DATABASE_URL
      ? openDatabase(env.MELETE_EFFECTS_DATABASE_URL, 4)
      : null;
  useEffectsPool(effectsHandle?.sql);
  // One privacy router for this service, over its database, handed to every model
  // gateway it opens, the attempt gate and the settings routes.
  const privacy = handle ? servicePrivacyRouter(handle.sql, env) : defaultPrivacyRouter();
  let queue: Awaited<ReturnType<typeof startQueue>> | null = null;
  let jobs: JobService | undefined;
  let runs: RunService | undefined;
  let runner: AttemptRunner | undefined;
  let triggers: TriggerService | undefined;
  let situations: SituationService | undefined;
  let intents: IntentService | undefined;
  let reach: ReachService | undefined;
  let approvals: ApprovalService | undefined;
  let events: EventStream | undefined;
  let submissions: SubmissionService | undefined;
  let episodes: EpisodeService | undefined;
  let replies: ReplyService | undefined;
  let operations: OperationService | undefined;
  let policy: PolicyService | undefined;
  let attention: AttentionService | undefined;
  let questions: QuestionService | undefined;
  let catalog: RuntimeCatalog | undefined;
  let supervisedRuntime: DockerHermesRuntimeAdapter | undefined;
  let deploymentMemory: Awaited<ReturnType<typeof startDeploymentMemory>> | undefined;
  let effectBoundary: Awaited<ReturnType<typeof startEffectBoundary>> | undefined;
  let browser: Awaited<ReturnType<typeof configuredBrowserSessions>>;
  let connections: ConfiguredConnection[] = [];
  let stopEpisodeRetention: (() => void) | undefined;
  let stopObservationRetention: (() => void) | undefined;
  let stopEgressRetention: (() => void) | undefined;
  let stopUsageRollup: (() => void) | undefined;
  let stopRetention: (() => void) | undefined;
  let stopTrashSweep: (() => void) | undefined;
  let stopStagedWriteSweep: (() => void) | undefined;
  let stopAccessSweep: (() => void) | undefined;
  let stopSecretSweep: (() => void) | undefined;
  let stopManagedRemovals: (() => void) | undefined;
  let stopComposioUpkeep: (() => void) | undefined;
  let stopGuestExpiry: (() => void) | undefined;
  let learning: Awaited<ReturnType<typeof startLearning>> | undefined;
  let evaluator: ProcedureEvaluator | undefined;
  let memory: Awaited<ReturnType<typeof startServiceMemory>> | undefined;
  let removals: SpaceRemovalService | undefined;
  let accountRemovals: AccountRemovalService | undefined;
  let blobs: ReturnType<typeof startBlobs> | undefined;
  let attachments: AttachmentService | undefined;
  let memoryGateway: Awaited<ReturnType<typeof configuredMemoryGateway>> | undefined;
  let memoryEmbedder: Awaited<ReturnType<typeof embeddingFromEnv>> = null;
  let voiceCompanion: Awaited<ReturnType<typeof configuredVoiceCompanion>> | undefined;
  let ackWriter: Awaited<ReturnType<typeof configuredAckWriter>> | undefined;
  let supervisor: RuntimeSupervisor | undefined;
  let registry: ConnectorRegistry | undefined;
  let searchGateway: Awaited<ReturnType<typeof configuredSearchGateway>> | undefined;
  let stdioLauncher: DockerStdioLauncher | undefined;
  let companyReplies: CompanyReplyPoller | undefined;
  let signalPoller: SignalPoller | undefined;
  let triage: TriageService | undefined;
  let triageClassifier: TriageClassifier | null = null;
  let historySummariser: HistorySummariser | undefined;
  let pictureReader: PictureReader | undefined;
  let pushDispatcher: PushDispatcher | undefined;
  let smsReplies: ReturnType<typeof startSmsReplies> | undefined;
  let signIn: ProviderSignIn | undefined;
  let modelSettings: ModelSettingsService | undefined;
  let sandboxes: SandboxWiring | undefined;
  let sandboxTeardown: ReturnType<ConnectorFactory['sandboxTeardownProviders']>;
  let releaseSandboxes: ReturnType<typeof sandboxKeyChange> | undefined;
  let releaseManaged: ReturnType<typeof managedRevocation> | undefined;
  let releaseCredential: ReturnType<typeof connectionRevocation> | undefined;
  let withdrawSpaceAccess: ReturnType<typeof spaceAccessWithdrawal> | undefined;
  let removeSandboxes: ReturnType<typeof sandboxRemovalTeardown> | undefined;
  let sandboxComputers: SandboxComputerService | undefined;
  let sandboxPreviews: SandboxPreviews | undefined;
  let processSweep: { stop(): void } | undefined;
  let processMonitor: { stop(): void } | undefined;
  let processFactory: Parameters<typeof startProcessMonitor>[0] | undefined;
  let spending: SpendingGuard | undefined;
  let runtimeProbe: (() => Promise<unknown>) | undefined;
  let healthMonitor: HealthMonitor | undefined;
  const routing = routingFromEnv(env);
  /** This instance among any others on the database, and the singleton work it leads. */
  let instances: InstanceRegistry | undefined;
  let leases: Leases | undefined;
  let leftovers: ReturnType<typeof setInterval> | undefined;
  const close = async () => {
    // A wake can still be waiting for capabilities before the runner records
    // it as active. Interrupt that wait before runner.stop drains its wakes.
    supervisedRuntime?.beginShutdown();
    stopEpisodeRetention?.();
    stopObservationRetention?.();
    stopEgressRetention?.();
    stopUsageRollup?.();
    stopRetention?.();
    stopTrashSweep?.();
    stopStagedWriteSweep?.();
    stopAccessSweep?.();
    stopSecretSweep?.();
    stopManagedRemovals?.();
    stopComposioUpkeep?.();
    clearInterval(leftovers);
    stopGuestExpiry?.();
    sandboxes?.stop();
    processSweep?.stop();
    processMonitor?.stop();
    await healthMonitor?.stop();
    let failure: unknown;
    for (const stop of [
      () =>
        Promise.all([
          learning?.close(),
          events?.close(),
          companyReplies?.stop(),
          signalPoller?.stop(),
          triage?.stop(),
          situations?.stop(QUEUES.clockSweep),
          reach?.stop(QUEUES.reachSweep),
          pushDispatcher?.stop(),
          smsReplies?.stop(),
          triggers?.stop(),
          runner?.stop(),
          runs?.stopWatchdog(),
          operations?.stop(),
        ]),
      () => supervisedRuntime?.close(),
      () => supervisor?.close(),
      // A sweep in flight finishes, or resumes at its phase on the next boot.
      () => {
        accountRemovals?.stop();
        removals?.stop();
        return removals?.drain();
      },
      () => blobs?.collector.stop(),
      () => memory?.stop(),
      () => memoryGateway?.close(),
      () => triageClassifier?.close(),
      () => historySummariser?.close(),
      () => pictureReader?.close(),
      () => searchGateway?.close(),
      () => voiceCompanion?.close(),
      () => ackWriter?.close(),
      () => deploymentMemory?.close(),
      () => effectBoundary?.close(),
      // After the registry: each server's container is removed by its connector first.
      () => stdioLauncher?.close(),
      () => browser?.pool.close(),
      () => sandboxTeardown?.close(),
      // Its cells are gone; another instance may now take its leases and clean up after it.
      () => leases?.close(),
      () => instances?.stop(),
      () => queue?.stop(),
      () => handle?.close(),
      async () => {
        if (!effectsHandle) return;
        useEffectsPool(undefined);
        await effectsHandle.close();
      },
    ]) {
      try {
        await stop();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  try {
    if (handle) {
      // With separate roles the setup step migrated as the schema's owner; this
      // service checks that every migration ran and that its role cannot read
      // a sealed secret, and refuses to start otherwise.
      if (env.DATABASE_URL && env.MELETE_EFFECTS_DATABASE_URL) {
        await assertMigrated(handle);
        await checkRoles({ api: env.DATABASE_URL, effects: env.MELETE_EFFECTS_DATABASE_URL });
      } else await migrateDatabase(handle);
      // The code `melete init` printed gets an issued code's rules from its first start.
      await recordConfiguredCode(handle.sql, env.MELETE_SETUP_CODE_HASH);
      // An installation others can reach, with no account and no code yet, says how it is claimed.
      const claim = await claimNotice(handle.sql, env);
      if (claim) process.stderr.write(`${claim}\n`);
      // Recorded before this instance starts anything another could remove.
      instances = new InstanceRegistry(handle.sql, instanceId(env.MELETE_INSTANCE_ID));
      await instances.start();
      // Its own connection: a lease is a lock held by that one session.
      if (env.DATABASE_URL) {
        const url = env.DATABASE_URL;
        const id = instances.id;
        leases = new Leases(() => leaseConnection(url, id));
      }
      // The blob store first: the connectors, the gateway and the routes keep files in it.
      blobs = startBlobs(handle.sql, env, options.workers !== false, () =>
        leading(leases, 'blob-collector'),
      );
      attachments = new AttachmentService(handle.sql, blobs.store, attachmentSettingsFromEnv(env));
      await closeInterruptedScans(handle.db);
      await expireEpisodes(handle.sql);
      // One sign-in service, so the API and the gateway share one refresh per provider.
      signIn = providerSignIn(handle.sql, env);
      // One reader of the model chosen in the app, for the API, the runner and the gateway.
      modelSettings = new ModelSettingsService({ db: handle.db, env, signIn });
      // One record of what every model call cost, shared by every gateway.
      spending = spendingFromEnv(handle.sql, env);
      stopEpisodeRetention = startEpisodeRetention(handle.sql, () =>
        leading(leases, 'episode-retention'),
      );
      // What connected accounts reported and nothing used goes after a while.
      stopObservationRetention = startObservationRetention(
        handle.sql,
        env.MELETE_OBSERVATION_RETENTION_DAYS,
        () => leading(leases, 'observation-retention'),
        env.MELETE_OBSERVATION_TOMBSTONE_DAYS,
      );
      stopEgressRetention = startEgressRetention(
        handle.sql,
        env.MELETE_EGRESS_RECORD_DAYS,
        undefined,
        () => leading(leases, 'egress-retention'),
      );
      // Each finished day of model calls is rolled up for reports, by one instance.
      stopUsageRollup = startUsageRollup(handle.sql, () => leading(leases, 'usage-rollup'));
      // Model calls and unused connector events older than MELETE_RETENTION_DAYS go, when set.
      stopRetention = startRetention(handle.sql, env.MELETE_RETENTION_DAYS, () =>
        leading(leases, 'retention'),
      );
      // Sessions, links and codes that expired go, so the tables do not grow for ever.
      stopAccessSweep = startAccessSweep(handle.sql, () => leading(leases, 'access-sweep'));
      // Sealed tokens that refreshes and disconnections left behind go now and once a day.
      stopSecretSweep = startSecretSweep(handle.sql, () => leading(leases, 'secret-sweep'));
      // Deleted files are kept in the trash for MELETE_TRASH_DAYS, then go.
      stopTrashSweep = startTrashSweep(
        { workRoot: env.MELETE_WORK_DIR, spacesRoot: env.MELETE_SPACES_DIR },
        env.MELETE_TRASH_DAYS,
        () => leading(leases, 'trash-sweep'),
      );
      // Writes staged in a space that nothing applied go after a week.
      stopStagedWriteSweep = startStagedWriteSweep(env.MELETE_SPACES_DIR, () =>
        leading(leases, 'staged-write-sweep'),
      );
    }
    if (handle) {
      // Before the registry is built, so an upgraded database gains its default connectors now.
      await ensureBuiltinConnections(handle.sql, builtinEnvironment(env));
      connections = await readConnectionConfig(env.MELETE_CONNECTIONS_FILE);
      // Turned off, the agent has no browser of its own (MELETE_FEATURE_BROWSER).
      browser = features.browser
        ? await configuredBrowserSessions({ sql: handle.sql, env, connections })
        : undefined;
      // Stdio MCP servers run in containers through the same socket as the attempts.
      if (env.MELETE_RUNTIME_ADAPTER === 'docker' && !options.runtime) {
        const hostname = process.env.HOSTNAME ?? '';
        stdioLauncher = new DockerStdioLauncher({
          project: env.MELETE_COMPOSE_PROJECT,
          socket: docker,
          selfId: /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(hostname) ? hostname : undefined,
          egressPort: env.MELETE_MCP_EGRESS_PORT,
          nodeImage: env.MELETE_MCP_NODE_IMAGE,
          pythonImage: env.MELETE_MCP_PYTHON_IMAGE,
          instance: instanceOf(instances),
        });
        // No server survives the process that started it; a removed installation's
        // data goes too, removed by one instance at a time.
        const kept = await handle.sql`select id from connection
          where provider = 'mcp' and status <> 'revoked'`;
        await stdioLauncher.reconcile(new Set(kept.map((row) => String(row.id))), {
          volumes: await leading(leases, 'mcp-stdio-data'),
        });
      }
      // One connector registry serves the API catalog, the effect boundary and
      // the experience routes; the boundary builds the one configured broker.
      // Searches may fall to DuckDuckGo's page from this address; the operator is told once.
      const keyless = keylessSearchNotice(env);
      if (keyless) process.stderr.write(`${keyless}\n`);
      // The model's own web search goes through a gateway of its own, metered on the job.
      searchGateway = await configuredSearchGateway(handle.sql, env, privacy, {
        signIn,
        settings: modelSettings,
        spending,
      });
      registry = await connectorsFromEnv(handle.sql, env, {
        connections,
        browserSessions: browser?.sessions,
        stdioLauncher,
        // A file the person sent can be saved into the agent's workspace.
        attachments,
        // A space or agent the person marked private reads no public web pages.
        privateContext: ({ spaceId, agentId }, query) =>
          privacy.marksPrivate(spaceId, agentId, query),
        // A note the agent keeps from a private conversation stays on the person's own model.
        privacyOrigin: (jobId, text) => privacy.captureOrigin(jobId, text),
        webSearch: webSearchFromEnv(env, { native: searchGateway.backend }),
        // Paid search and reading calls count toward the same spending caps.
        spending,
        // A private or sensitive conversation's words never go to an outside search.
        searchPrivacy: ({ jobId, query, tx }) => privacy.outsideSearchRefusal(jobId, query, tx),
      });
      catalog = new RuntimeCatalog(
        handle.db,
        registry,
        defaultLevels(env.MELETE_MESSAGES_TO_OTHERS),
      );
      // Sandboxes are the service's own: their providers come from the same
      // factory the connectors did, so the key stays with the connection.
      const connectors = connectorFactoryFor(registry, () =>
        connectorOptionsFromEnv(handle.sql, env),
      );
      sandboxes = startSandboxesFromEnv(handle.sql, env, connectors);
      // Answers to texts go back from the service itself, once each turn a text began has ended.
      if (features.sms)
        smsReplies = startSmsReplies({
          sql: handle.sql,
          secrets: connectors.secrets,
          twilio: connectors.options.twilio,
        });
      // A sandbox connection's key is the only way into its account, so a
      // revocation destroys what the connection holds before the key goes.
      sandboxTeardown = connectors.sandboxTeardownProviders();
      // A Google account signed in through Composio is revoked there when disconnected.
      const composio = connectors.options.composio;
      releaseManaged = composio ? managedRevocation(handle.sql, composio.client) : undefined;
      // A disconnection deletes the sealed tokens and withdraws them at the provider where it can.
      const revocation = {
        sql: handle.sql,
        secrets: connectors.secrets,
        ...(connectors.options.google ? { google: connectors.options.google } : {}),
        mcpFetch: mcpIssuerFetch(handle.sql),
      };
      releaseCredential = connectionRevocation(revocation);
      // Removing a space withdraws its connections' access the same way first.
      withdrawSpaceAccess = spaceAccessWithdrawal(revocation);
      // Accounts a removed space, a failed disconnection or an unfinished
      // sign-in left at Composio are removed there, tried again until gone.
      stopManagedRemovals = composio
        ? startManagedRemovalSweep(handle.sql, composio.client)
        : undefined;
      // Composio's own usage numbers are read beside Melete's, its triggers kept
      // within their limit, and where each limit stands is logged.
      stopComposioUpkeep = composio?.meter
        ? startComposioUpkeep({
            client: composio.client,
            meter: composio.meter,
            ...(env.COMPOSIO_WEBHOOK_SECRET
              ? {
                  triggers: new ComposioTriggers({
                    sql: handle.sql,
                    client: composio.client,
                    meter: composio.meter,
                  }),
                }
              : {}),
          })
        : undefined;
      const sandboxSessions = connectors.options.sandbox?.sessions;
      if (sandboxTeardown && sandboxSessions) {
        releaseSandboxes = sandboxKeyChange({
          sessions: sandboxSessions,
          providerFor: sandboxTeardown.providerFor,
          withKey: sandboxTeardown.withKey,
        });
        removeSandboxes = sandboxRemovalTeardown(sandboxSessions, sandboxTeardown.providerFor);
        // Only docker sandboxes have a desktop; the service lists none for the others.
        sandboxComputers = new SandboxComputerService(
          handle.sql,
          () => connectors.sandboxProviders,
        );
      }
      processSweep = startProcesses(connectors);
      sandboxPreviews = previewsFor(handle.sql, connectors, env.MELETE_MASTER_KEY);
      processFactory = connectors;
      // Boot reconciliation, before any attempt can open a session of its own.
      // One instance at a time reconciles and sweeps; any instance may take over.
      if (sandboxes) {
        const lease = {
          leads: () => leading(leases, 'sandbox'),
          signal: () => leases?.signal('sandbox') ?? new AbortController().signal,
        };
        const bounded = () => AbortSignal.any([AbortSignal.timeout(120_000), lease.signal()]);
        const first = await lease.leads();
        if (first) await sandboxes.reconcile(bounded());
        sandboxes.start(lease);
        // Sessions left by attempts that ended with the last process are
        // settled now, not when the first timed sweep comes round.
        if (first)
          void sandboxes.sweep(bounded()).catch(() => {
            process.stderr.write('sandbox sweep at start failed\n');
          });
      }
    }
    if (handle) {
      events = new EventStream(handle);
      await events.start();
    }
    if (env.DATABASE_URL)
      queue = await startQueue(env.DATABASE_URL, { createSchema: queueCreatesSchema(env) });
    jobs = handle && queue ? new JobService(handle.db, queue.boss) : undefined;
    if (jobs) {
      jobs.attachmentsPerMessage = attachmentSettingsFromEnv(env).perMessage;
      jobs.standingWork = {
        restAfterDays: env.MELETE_REST_ROUTINES_AFTER_DAYS,
        routinesPerPerson: env.MELETE_ROUTINES_PER_PERSON_MAX,
        activeRunsPerSpace: env.MELETE_RUNS_ACTIVE_PER_SPACE_MAX,
      };
    }
    runs = jobs ? new RunService(jobs) : undefined;
    intents = jobs && runs ? new IntentService({ jobs, runs }) : undefined;
    // A job memory invalidated is queued with no wake of its own; this enqueues
    // one. Both memory startups deliver through it.
    const activeJobs = jobs;
    const wakeRecomputedJob =
      activeJobs && options.workers !== false
        ? async (jobId: string) => {
            await activeJobs.transaction(async (tx) => {
              const row = await activeJobs.lock(tx, jobId);
              if (row?.state === 'queued' && row.nextWakeAt)
                await activeJobs.enqueue(tx, row, 'recovery');
            });
          }
        : undefined;
    // Automatic memory: what a person says in chat is read by the memory model
    // through the gateway, within a per-person daily budget.
    if (handle && queue && options.workers !== false)
      memoryGateway = await configuredMemoryGateway(
        handle.sql,
        env,
        options.fakeProvider,
        privacy,
        { settings: modelSettings, signIn, spending },
      );
    // Semantic recall: memory and the agent's notes are embedded with the
    // configured provider's embedding model, under the privacy router's rules,
    // and charged to whose memory it is. With none, recall stays lexical.
    const memoryEmbedding = handle
      ? await embeddingFromEnv(env, {
          privacy,
          spending,
          onError: (code) =>
            process.stderr.write(`memory: ${code}
`),
        })
      : null;
    memoryEmbedder = memoryEmbedding;
    const embedsQuery = (jobId: string, text: string) => privacy.cloudEmbedsRequest(jobId, text);
    // `memory.search`: the agent looks in memory before it tells the person it
    // doesn't know something, under the same rules as the attempt's own recall.
    const memorySearch = handle
      ? (claims: Parameters<typeof searchMemory>[1], input: unknown) =>
          searchMemory(
            {
              sql: handle.sql,
              scopeForJob: async (jobId) => {
                const owner = memory ?? deploymentMemory;
                if (!owner) throw new MemoryError('scope_denied');
                return owner.scopeForJob(jobId);
              },
              ...(memoryEmbedding ? { embedding: memoryEmbedding, embedsQuery } : {}),
            },
            claims,
            input,
          )
      : undefined;
    // `conversations.search` and `.read`: a new chat that points back is
    // answered from the earlier conversation itself. A private conversation's
    // words reach only a private attempt that stays on the person's own model,
    // judged by the model the attempt runs on.
    const earlierEngine = attemptEngine(env, modelSettings);
    const conversations = handle
      ? (claims: CapabilityClaims, name: string, input: unknown) => {
          const earlier = {
            sql: handle.sql,
            keepsPrivate: (jobId: string) => privacy.keepsPrivate(jobId),
            readsPrivate: async (jobId: string, attemptId: string) => {
              const [model] = await handle.sql<{ provider: string; model: string }[]>`
                select provider, model from attempt where id = ${attemptId} and job_id = ${jobId}`;
              return (
                model !== undefined &&
                (await privacy.keepsPrivate(jobId)) &&
                (await privacy.recallsPrivateMemory(jobId, attemptId, await earlierEngine(model)))
              );
            },
          };
          return name === CONVERSATIONS_READ_TOOL_NAME
            ? readConversation(earlier, claims, input)
            : searchConversations(earlier, claims, input);
        }
      : undefined;
    // Voice mode's companion: a short model call through the gateway, so the
    // privacy router reads it like any other. Only where voice mode exists.
    if (handle && features.voice && voiceProvidersFromEnv(env).live)
      voiceCompanion = await configuredVoiceCompanion(env, options.fakeProvider, privacy, {
        settings: modelSettings,
        signIn,
        spending,
      });
    // A turn's first line when the agent is slow to speak: one short call, on
    // the fast model, through the gateway. Off unless MELETE_ACK_AFTER_MS is set.
    if (handle && env.MELETE_ACK_AFTER_MS > 0)
      ackWriter = await configuredAckWriter(env, options.fakeProvider, privacy, {
        settings: modelSettings,
        signIn,
        spending,
      });
    if (handle && queue && env.MELETE_RUNTIME_ADAPTER === 'docker') {
      deploymentMemory = await startDeploymentMemory({
        sql: handle.sql,
        boss: queue.boss,
        restrictionsDir: env.MELETE_RESTRICTIONS_DIR,
        spacesDir: env.MELETE_SPACES_DIR,
        workers: options.workers,
        onJobRecompute: wakeRecomputedJob,
        gateway: memoryGateway?.gateway,
        ...(memoryEmbedding ? { embedding: memoryEmbedding } : {}),
        privacyOrigin: (jobId, text) => privacy.captureOrigin(jobId, text),
        roomPrivacyOrigin: (spaceId, text) => privacy.captureOriginInSpace(spaceId, text),
        // Memory looks for new work when a change is committed, not every second.
        wakeOn: events,
      });
    }
    if (jobs) {
      submissions = new SubmissionService(jobs);
      episodes = new EpisodeService(jobs, (id) => runner?.interrupt(id));
      // A correction made in the conversation reaches learning the same way one
      // made through the route does.
      attachConversationCorrections(submissions, episodes, (error) =>
        console.error('conversation correction', String(error)),
      );
      if (env.MELETE_RUNTIME_ADAPTER === 'docker' && !options.runtime) {
        if (!env.MELETE_RUNTIME_KEY || !handle)
          throw new Error('Docker runtime supervision requires MELETE_RUNTIME_KEY and Postgres');
        supervisedRuntime = new DockerHermesRuntimeAdapter({
          project: env.MELETE_COMPOSE_PROJECT,
          image: env.MELETE_RUNTIME_IMAGE,
          socket: docker,
          workRoot: env.MELETE_WORK_DIR,
          workVolume: env.MELETE_WORK_VOLUME,
          probeUrl: env.MELETE_RUNTIME_URL,
          probeKey: env.MELETE_RUNTIME_KEY,
          instance: instanceOf(instances),
          startTimeoutMs: env.MELETE_RUNTIME_START_TIMEOUT_MS,
          spares: env.MELETE_ENGINE_PREWARM,
          pendingWait: (bundle) => pendingRuntimeWait(handle.sql, bundle),
          catalogState: brokerCatalogState({ brokerUrl: env.MELETE_BROKER_URL }),
          brokerPort: parseBrokerBind(env.MELETE_BROKER_BIND)?.port,
          parkedActions: async (bundle) => {
            const rows = await handle.sql`select id from action
              where job_id = ${bundle.attempt.job_id}
                and attempt_id = ${bundle.attempt.id} and status = 'needs_approval'
              order by created_at`;
            return rows.map((row) => String(row.id));
          },
        });
        await supervisedRuntime.initialize();
        // Cells and stdio servers of instances that stopped without cleaning up,
        // removed by one running instance at a time.
        const runtime = supervisedRuntime;
        leftovers = setInterval(() => {
          void leading(leases, 'stopped-instances')
            .then(async (leads) => {
              if (!leads) return;
              await runtime.removeStopped();
              if (leases?.signal('stopped-instances').aborted) return;
              await stdioLauncher?.reconcile(new Set(), { starting: false, volumes: false });
            })
            .catch(() => process.stderr.write("removing stopped instances' cells failed\n"));
        }, 60_000);
        leftovers.unref();
        // The first reply need not wait for an engine to load either: one is
        // loaded for the model the next attempt would be given.
        const next = await modelSettings?.activeChoice().catch(() => undefined);
        const provider = next?.provider ?? env.MELETE_DEFAULT_PROVIDER;
        const model = next?.model ?? env.MELETE_DEFAULT_MODEL;
        // The first reply is a conversation's, so the spare carries its features.
        if (provider && model)
          supervisedRuntime.warm({ provider, model, fallback: null }, [], CONVERSATION_BUDGET);
      }
      let hermesRuntime: SupervisedHermesRuntime | undefined;
      if (handle && queue && env.MELETE_RUNTIME_ADAPTER !== 'docker') {
        // Memory is part of every Postgres-backed service, whichever runtime
        // carries the attempt; the docker runtime path starts its own.
        memory = await startServiceMemory(
          handle.sql,
          queue.boss,
          env.MELETE_SPACES_DIR,
          wakeRecomputedJob,
          options.workers !== false
            ? {
                gateway: memoryGateway?.gateway,
                ...(memoryEmbedding ? { embedding: memoryEmbedding } : {}),
                captureChat: true,
                privacyOrigin: (jobId, text) => privacy.captureOrigin(jobId, text),
                roomPrivacyOrigin: (spaceId, text) => privacy.captureOriginInSpace(spaceId, text),
                wakeOn: events,
              }
            : {
                gateway: memoryGateway?.gateway,
                ...(memoryEmbedding ? { embedding: memoryEmbedding } : {}),
                wakeOn: events,
              },
        );
      }
      if (env.MELETE_RUNTIME_ADAPTER === 'hermes' && !options.runtime && handle && queue) {
        // The wired product path: the broker and one pinned engine per attempt,
        // started here so the listener precedes any worker that can claim a job
        // and launch a child.
        if (!env.MELETE_CAPABILITY_KEY)
          throw new Error('MELETE_CAPABILITY_KEY is required to issue attempt capabilities.');
        effectBoundary = await startEffectBoundary(handle, env, {
          privacy,
          runs,
          intents,
          memorySearch,
          conversations,
          fakeProvider: options.fakeProvider,
          browserSessions: browser?.sessions,
          connections,
          registry,
          signIn,
          modelSettings,
          spending,
          blobs: blobs?.store,
        });
        const Supervisor =
          env.MELETE_RUNTIME_SUPERVISOR === 'docker'
            ? DockerRuntimeSupervisor
            : ProcessRuntimeSupervisor;
        supervisor = new Supervisor({
          workRoot: env.MELETE_WORK_DIR,
          brokerUrl: env.MELETE_BROKER_URL,
          engineRoot: env.MELETE_HERMES_ROOT,
          python: env.MELETE_HERMES_PYTHON,
          runtimePackage: env.MELETE_RUNTIME_PACKAGE,
          dockerImage: env.MELETE_RUNTIME_IMAGE,
          dockerNetwork: env.MELETE_RUNTIME_NETWORK,
          dockerWorkVolume: env.MELETE_RUNTIME_WORK_VOLUME,
          prewarm: env.MELETE_ENGINE_PREWARM > 0,
        });
        // Before any worker can claim a job and launch a replacement engine.
        await supervisor.initialize?.();
        // The first reply need not wait for an engine to load either.
        if (env.MELETE_DEFAULT_PROVIDER && env.MELETE_DEFAULT_MODEL)
          supervisor.warm?.({
            provider: env.MELETE_DEFAULT_PROVIDER,
            model: env.MELETE_DEFAULT_MODEL,
            fallback: null,
          });
        hermesRuntime = new SupervisedHermesRuntime(
          supervisor,
          handle.sql,
          options.onTiming,
          brokerCatalogState({ brokerUrl: env.MELETE_BROKER_URL }),
        );
      }
      const runtime =
        options.runtime ??
        supervisedRuntime ??
        hermesRuntime ??
        (env.MELETE_RUNTIME_ADAPTER === 'stub' ? new StubRuntimeAdapter() : undefined);
      const probed = runtime;
      if (probed && env.MELETE_RUNTIME_ADAPTER !== 'stub')
        runtimeProbe = () => probed.capabilities();
      if (!runtime || !env.MELETE_CAPABILITY_KEY)
        throw new Error(
          'Configure MELETE_CAPABILITY_KEY and provide a RuntimeAdapter (or MELETE_RUNTIME_ADAPTER=stub for scripted local runs).',
        );
      const capabilityKey = env.MELETE_CAPABILITY_KEY;
      const observed: RuntimeAdapter = {
        capabilities: () => runtime.capabilities(),
        start: (bundle, sink, signal) => {
          options.onBundle?.(structuredClone(bundle));
          return runtime.start(bundle, sink, signal);
        },
      };
      const boundaryForCatalog = effectBoundary;
      // How the model an attempt runs on is reached, for the privacy checks before it starts.
      const engineOf = attemptEngine(env, modelSettings);
      // A container engine is got ready as soon as an attempt reaches the
      // runtime: while its privacy is checked, a long conversation summarised,
      // and its memory recalled.
      const engines = supervisedRuntime;
      const preparing = <T extends RuntimeAdapter | QuestioningRuntimeAdapter>(runtime: T): T =>
        engines
          ? withPreparedEngine(runtime, (bundle, signal) => engines.prepare(bundle, signal))
          : runtime;
      const contextualRuntime =
        deploymentMemory && handle
          ? withDeploymentContext(observed, {
              sql: handle.sql,
              spaces: databaseSpaces(handle.db, env.MELETE_SPACES_DIR),
              scopeForJob: deploymentMemory.scopeForJob,
              ...(memoryEmbedding ? { embedding: memoryEmbedding, embedsQuery } : {}),
            })
          : memory && handle
            ? withMemoryRuntime(observed, handle.sql, memory.scopeForJob, {
                ...(memoryEmbedding ? { embedding: memoryEmbedding, embedsQuery } : {}),
                // Private memory is recalled only into attempts that stay on the person's own model.
                // Judged by the model the attempt runs on, which may not be the server's default.
                recallsPrivateMemory: async (jobId, attemptId, model) =>
                  privacy.recallsPrivateMemory(
                    jobId,
                    attemptId,
                    model
                      ? await engineOf(model)
                      : { protocol: engineProtocol(env), providerUrl: providerAddress(env) },
                  ),
                // The agent is told when what the person just wrote will not be kept.
                refusesMemoryRead: (jobId) =>
                  privacy.refusesServiceRead(jobId, {
                    protocol: engineProtocol(env),
                    providerUrl: providerAddress(env),
                  }),
                catalog: async (bundle) =>
                  boundaryForCatalog
                    ? boundaryForCatalog.broker.catalog(
                        verifyCapability(bundle.attempt.token, capabilityKey),
                      )
                    : [],
              })
            : observed;
      // A long conversation's earlier messages are summarised for the attempt
      // when they no longer fit, through the gateway as that conversation.
      if (handle)
        historySummariser = await configuredHistorySummariser(env, privacy, {
          settings: modelSettings,
          signIn,
          spending,
          ...(options.fakeProvider ? { fake: options.fakeProvider } : {}),
        });
      // A picture sent in chat is read once, after its message is accepted,
      // so a model that sees no pictures can still answer about it. The turn
      // the message starts waits a few seconds for it.
      let readings: PictureReadings | undefined;
      if (handle && blobs && submissions) {
        const sql = handle.sql;
        const reader = await configuredPictureReader(env, privacy, {
          files: gatewayAttachments(sql, blobs.store, async () => false).files,
          settings: modelSettings,
          signIn,
          spending,
          ...(options.fakeProvider ? { fake: options.fakeProvider } : {}),
        });
        pictureReader = reader;
        const log = (line: string) => process.stderr.write(`picture reading: ${line}\n`);
        const underway = new PictureReadings();
        readings = underway;
        submissions.onFilesSent = (jobId, ids, words) => {
          underway.track(
            jobId,
            readSentPictures({ sql, reader, jobId, ids, words, log }).catch((error: unknown) =>
              log(`${jobId}: ${error instanceof Error ? error.message : String(error)}`),
            ),
          );
        };
      }
      const summarisingRuntime = historySummariser
        ? withHistorySummary(contextualRuntime, {
            jobs,
            summariser: historySummariser,
            log: (line) => process.stderr.write(`${line}\n`),
          })
        : contextualRuntime;
      // A conversation that must stay private, with no local model to stay on,
      // asks the person before the engine starts.
      const gatedRuntime = withPrivacyGate(summarisingRuntime, {
        router: () => privacy,
        engineProtocol: engineProtocol(env),
        providerUrl: providerAddress(env),
        engineFor: engineOf,
        onError: (error) => process.stderr.write(`privacy gate: ${error.message}\n`),
      });
      runner = new AttemptRunner(jobs, preparing(gatedRuntime), {
        key: env.MELETE_CAPABILITY_KEY,
        concurrency: env.MELETE_ATTEMPT_CONCURRENCY,
        ...(env.MELETE_ATTEMPT_CONCURRENCY_PER_PERSON
          ? { concurrencyPerPerson: env.MELETE_ATTEMPT_CONCURRENCY_PER_PERSON }
          : {}),
        artifactRoots: { workRoot: env.MELETE_WORK_DIR, spacesRoot: env.MELETE_SPACES_DIR },
        provider: env.MELETE_RUNTIME_ADAPTER === 'stub' ? 'stub' : env.MELETE_DEFAULT_PROVIDER,
        model: env.MELETE_RUNTIME_ADAPTER === 'stub' ? 'script' : env.MELETE_DEFAULT_MODEL,
        // A model chosen in the app applies from the next attempt. On the
        // server's default, a configured vision model reads its pictures.
        // Scheduled work runs on its person's secondary when they chose so.
        ...(env.MELETE_RUNTIME_ADAPTER !== 'stub' && modelSettings
          ? {
              resolveModel: (
                tx: Parameters<ModelSettingsService['routedChoice']>[1],
                row: { spaceId: string },
                usageClass: UsageClass,
              ) =>
                (modelSettings as ModelSettingsService).routedChoice(routing, tx, {
                  spaceId: row.spaceId,
                  usageClass,
                }),
            }
          : {}),
        // Past a spending limit no attempt starts, and one cut short ends on it.
        ...(spending
          ? {
              spendingLimit: (jobId: string, usageClass: UsageClass) =>
                (spending as SpendingGuard).limitForJob(jobId, usageClass),
            }
          : {}),
        loadCatalog: catalog?.forAttempt,
        // A turn a message with pictures starts is shown their reading when it is quick.
        ...(readings
          ? { readings: (jobId: string) => (readings as PictureReadings).settled(jobId) }
          : {}),
        ...(ackWriter
          ? { acknowledge: { afterMs: env.MELETE_ACK_AFTER_MS, writer: ackWriter.writer } }
          : {}),
        liveConnectionScopes: !env.MELETE_ENABLE_TEST_CONNECTOR,
        // The scopes the active connections the job may use grant, and the
        // lifecycle wait. The test connector's scopes are added beside them when
        // it is enabled, so a `--fake` installation keeps its default tools.
        scopesForJob: async (tx, row) =>
          [
            ...new Set([
              ...(await connectionScopesForJob(tx, row)),
              'job.wait',
              ...(env.MELETE_ENABLE_TEST_CONNECTOR ? TEST_CONNECTOR_SCOPES : []),
            ]),
          ].sort(),
      });
      // An attempt that ends leaves no sandbox running: its workspace is
      // suspended, and an ephemeral session is closed. Settled after the
      // attempt has ended however it ended, finished, stopped, fenced, lost or
      // cut short by shutdown, and never inside the outcome transaction: both
      // are provider calls, and that transaction holds the event order lock.
      if (runs) attachRuns(runner, runs);
      // A call refused at a spending limit ends its attempt at once.
      if (spending) {
        const stopping = runner;
        spending.onRefused = (_scope, principal, message) => {
          if (principal.privacy.kind === 'job')
            stopping.stopForSpending(principal.jobId, principal.attemptId, message);
        };
      }
      if (sandboxes) runner.onSettled.push((attemptId) => sandboxes?.afterAttempt(attemptId));
      // A stopped turn's processes (a browser it launched, a server) end with it.
      if (sandboxes) runner.onStopped.push((jobId) => sandboxes?.afterStop(jobId));
      // Where the broker runs here, what a finished attempt left dispatched with
      // nobody waiting on it is settled before the attempt commits.
      runner.settleAbandoned = async (attemptId) =>
        effectBoundary?.broker.settleAbandoned(attemptId);
      // Answers to texts go back once the turn a text began has ended.
      if (smsReplies) runner.onSettled.push(() => void smsReplies?.poke());
      if (browser) {
        const sessions = browser.sessions;
        sessions.onPark = (jobId, attemptIds) => {
          for (const attemptId of attemptIds) runner?.interrupt(jobId, attemptId);
        };
        // Work handed to the person in the browser goes on when they hand it back.
        sessions.onHandedBack = async (scope, sessionId) => {
          await effectBoundary?.broker.handedBack(scope.job_id, sessionId);
        };
        // Work that has stopped or ended gives the space's one browser up for the next job.
        runner.onSettled.push((attemptId) => {
          void sessions.afterAttempt(attemptId).catch(() => {});
        });
      }
      if (sandboxComputers) {
        sandboxComputers.onPark = (jobId, attemptIds) => {
          for (const attemptId of attemptIds) runner?.interrupt(jobId, attemptId);
        };
        // Work the person paused by taking the computer over, or was handed at a
        // check on its screen, goes on when they hand it back.
        sandboxComputers.onHandedBack = async (jobId, sessionId) =>
          effectBoundary?.broker.handedBack(jobId, sessionId, 'Computer control:');
      }
      learning = await startLearning(
        jobs,
        env,
        options.workers !== false,
        options.fakeProvider,
        signIn,
        privacy,
        modelSettings,
        () => leading(leases, 'learning-drain'),
        spending,
        events,
      );
      evaluator = new ProcedureEvaluator(jobs, preparing(contextualRuntime), runner.options);
      triggers = new TriggerService(jobs, runner);
      if (runs) runs.triggers = triggers;
      // What Melete notices on its own: the built-in detectors read each
      // observation as it is delivered, and clocks look again at deadlines.
      const noticing = new SituationService({ jobs, triggers, detectors: env.MELETE_DETECTORS });
      situations = noticing;
      // An intent's deadline is kept on these clocks, and expires on their sweep.
      if (intents) {
        const keeping = intents;
        keeping.deps.situations = noticing;
        noticing.deps.sweeps = [() => keeping.sweep()];
      }
      triggers.observers.push((tx, delivery, seq) => noticing.observe(tx, delivery, seq));
      approvals = new ApprovalService(jobs, runner);
      if (submissions) replies = new ReplyService(jobs, submissions, runner);
      operations = new OperationService(jobs, runner);
      policy = new PolicyService(jobs, runner, {
        ...(releaseSandboxes || releaseManaged
          ? {
              beforeKeyChange: async (
                connection: { id: string; provider: string },
                change: 'revoke' | 'switch',
                next?: { secretRef: string; spaceId: string },
              ) => {
                await releaseSandboxes?.(connection, change, next);
                await releaseManaged?.(connection, change);
              },
            }
          : {}),
        ...(sandboxTeardown ? { checkKeyChange: sandboxKeyCheck(sandboxTeardown) } : {}),
        ...(releaseCredential ? { afterRevoke: releaseCredential } : {}),
      });
      // Revocations a stopped process left part way finish now, in the
      // background: each can reach a provider, and its connection stays
      // inactive until it does.
      void policy
        .finishInterruptedRevocations()
        .catch((error: unknown) =>
          console.error(
            `connections: interrupted revocations were not checked (${error instanceof Error ? error.message : 'error'})`,
          ),
        );
      attention = new AttentionService(jobs, runner);
      // A memory question is answered by settling the key it disputes, which
      // only memory can do, so the queue is handed that one capability.
      questions = new QuestionService(
        jobs,
        submissions,
        handle
          ? createDisputeSettler(async (spaceId) => {
              const scope = await memoryScopeForSpace(handle.sql, spaceId);
              if (!scope) throw new Error('scope_denied');
              return scope;
            }, handle.sql)
          : undefined,
      );
      // A turn left with something unsettled offers answers the broker carries
      // out: check again, or settle it as the person says.
      if (handle) questions.unsettled = unsettledSteps(handle.sql, () => effectBoundary?.broker);
      // A child loads its broker catalog once at boot, so the listener must
      // precede workers that can claim a job and launch that child.
      if (!effectBoundary && handle && (options.effects ?? env.MELETE_RUNTIME_ADAPTER === 'docker'))
        effectBoundary = await startEffectBoundary(handle, env, {
          browserSessions: browser?.sessions,
          connections,
          registry,
          signIn,
          privacy,
          modelSettings,
          runs,
          intents,
          memorySearch,
          conversations,
          spending,
          blobs: blobs?.store,
        });
      // The path policy can hand a site over to the person in the agent's browser.
      if (effectBoundary && browser) {
        const sessions = browser.sessions;
        effectBoundary.broker.onHandToPerson = (scope, sessionId, input) =>
          sessions.handOff(scope, sessionId, input);
      }
      // A removal outlives the request that asked for it and the process that
      // was running it, so it is resumed at startup and every minute after.
      const journal = (deploymentMemory?.routes ?? memory)?.journal;
      if (handle && journal) {
        removals = new SpaceRemovalService({
          db: handle.db,
          sql: handle.sql,
          jobs,
          journal,
          roots: { spacesRoot: env.MELETE_SPACES_DIR, workRoot: env.MELETE_WORK_DIR },
          // The registry stops answering for a space's connections before
          // their rows go, and the verification counts what it still holds.
          ...(registry ? { connectors: registry } : {}),
          // Each provider is asked to withdraw the space's access before its tokens go.
          ...(withdrawSpaceAccess ? { withdrawAccess: withdrawSpaceAccess } : {}),
          // A space's sandboxes and snapshots go through providers built from
          // its connection rows, and the removal finishes only on what those
          // providers say they still hold.
          ...(removeSandboxes ? { sandboxes: removeSandboxes } : {}),
          // Blobs only this space referred to go with it.
          ...(blobs ? { blobs: blobs.store } : {}),
          // The worker stops, the profile goes, and the site rows with it.
          ...(browser ? { browser: browser.sessions } : {}),
          ...(env.MELETE_BROWSER_SPACE ? { browserSpace: env.MELETE_BROWSER_SPACE } : {}),
          // A cancelled job's runtime can still hold its workspace open; the
          // files phase stops it and waits for it before removing the workspace.
          ...(runner
            ? {
                stopJobs: async (jobIds: readonly string[]) => {
                  await runner?.stopJobs(jobIds);
                  // An attempt reports before its engine has stopped; the
                  // engine can hold the workspace until it has. Bounded like
                  // the runner's own wait.
                  await Promise.race([hermesRuntime?.released(jobIds), Bun.sleep(10_000)]);
                },
              }
            : {}),
        });
        // Resumed in the background: a removal waiting on a provider or a held
        // file does not hold up the listener, and a shutdown waits for it.
        if (options.workers !== false) removals.start();
        // An account being deleted carries on where it was, and finishes.
        const chatJobs = jobs;
        accountRemovals = new AccountRemovalService({
          sql: handle.sql,
          spaces: removals,
          principals: new PrincipalService(handle.db, env.MELETE_SPACES_DIR, jobs),
          ...(env.MELETE_BROWSER_SPACE ? { browserSpace: env.MELETE_BROWSER_SPACE } : {}),
          ...(chatJobs
            ? {
                removeChats: (ids: readonly string[]) =>
                  removeJobs(
                    {
                      jobs: chatJobs,
                      sql: handle.sql,
                      runner,
                      blobs: attachments?.store,
                      workspaces: {
                        workRoot: env.MELETE_WORK_DIR,
                        days: env.MELETE_TRASH_DAYS,
                        spacesRoot: env.MELETE_SPACES_DIR,
                      },
                    },
                    ids,
                  ),
              }
            : {}),
        });
        if (options.workers !== false) accountRemovals.start();
      }
      if (options.workers !== false) {
        // A paired computer's screenshots an earlier version kept in job
        // workspaces move to the service's own store, and are tried again until
        // they have; each attempt also moves its own job's first.
        void moveWorkspaceScreensUntilDone(env.MELETE_WORK_DIR, {
          report: (line) => process.stderr.write(`${line}\n`),
        });
        await operations.start();
        await triggers.start();
        await runner.start();
        // Long work that cannot start its next step is stopped and the person asked.
        runs?.startWatchdog(env.MELETE_ATTEMPT_CONCURRENCY);
        // Threads that deleted routines left behind before deleting a routine
        // took its thread go now, in the background.
        if (handle && jobs) {
          const workspaces = {
            workRoot: env.MELETE_WORK_DIR,
            days: env.MELETE_TRASH_DAYS,
            spacesRoot: env.MELETE_SPACES_DIR,
          };
          const removing = { jobs, sql: handle.sql, runner, workspaces };
          void removeDeletedRoutineThreads(removing).catch(() => {
            process.stderr.write('removing the threads of deleted routines failed\n');
          });
          // Workspaces that chats deleted before a deleted chat took its
          // workspace with it go to the trash now, in the background.
          void trashOrphanedWorkspaces(handle.sql, workspaces).catch(() => {
            process.stderr.write('moving the workspaces of deleted chats to the trash failed\n');
          });
        }
        if (handle && processFactory)
          processMonitor = startProcessMonitor(processFactory, handle.sql, triggers, () =>
            leading(leases, 'process-monitor'),
          );
        if (handle)
          stopGuestExpiry = startGuestExpiry(
            new PrincipalService(handle.db, env.MELETE_SPACES_DIR, jobs),
            undefined,
            () => leading(leases, 'guest-expiry'),
          );
        // A chase spends most of its life waiting on a reply, and the wait it
        // holds is an event wait on a `mail.new` trigger. Without something
        // putting that event there, only the deadline ever wakes the job, and a
        // company that answered the same day would be followed up on anyway.
        const connectors = registry;
        if (handle && connectors) {
          if (features.companies) {
            companyReplies = new CompanyReplyPoller({
              sql: handle.sql,
              triggers,
              mailboxFor: (candidate) =>
                connectorReplyMailbox({
                  registry: connectors,
                  connectionId: candidate.connectionId,
                  spaceId: candidate.spaceId,
                }),
            });
            await companyReplies.start();
          }
          // New mail and calendar changes in the accounts some live trigger
          // listens to, read from each account's own change feed, by one
          // instance at a time. A connection installed through another
          // instance is opened here when it is first due.
          const sql = handle.sql;
          const load = async (id: string) => {
            const [row] = await sql`select id, space_id, provider, secret_ref, configuration
                from connection where id = ${id} and status = 'active'`;
            if (!row) return undefined;
            const factory = connectorFactoryFor(connectors, () =>
              connectorOptionsFromEnv(sql, env),
            );
            const opened = await factory.open({
              id: String(row.id),
              spaceId: String(row.space_id),
              provider: String(row.provider),
              secretRef: row.secret_ref === null ? null : String(row.secret_ref),
              configuration: row.configuration as Record<string, unknown> | null,
            });
            if (!opened) return undefined;
            // Opened meanwhile by a request on this instance: keep that one.
            const present = connectors.get(id);
            if (present) {
              await opened.close?.();
              return present;
            }
            factory.register(connectors, id, opened);
            return opened;
          };
          const noticing = situations;
          signalPoller = new SignalPoller({
            sql,
            triggers,
            connectors,
            leads: () => leading(leases, 'signal-poller'),
            load,
            // Reads through Composio count toward its monthly limits, slow near them,
            // and stop at them; accounts its triggers watch are read rarely.
            ...(env.COMPOSIO_API_KEY
              ? {
                  managedCalls: new ComposioMeter(sql, meterSettings(env)),
                  ...(env.COMPOSIO_WEBHOOK_SECRET ? { managedTriggers: true } : {}),
                }
              : {}),
            ...(noticing
              ? {
                  detectorDemand: () => noticing.demand(),
                  afterCalendarRead: (id: string) => noticing.afterCalendarRead(id),
                }
              : {}),
          });
          await signalPoller.start();
          if (noticing) {
            noticing.deps.connectors = connectors;
            noticing.deps.load = load;
          }
        }
        // New mail and calendar changes sorted into needs you, for your
        // information, or ignore, by one instance at a time. Sorting only labels.
        if (handle) {
          triageClassifier = await configuredTriageGateway(env, privacy, {
            settings: modelSettings,
            signIn,
            spending,
            ...(options.fakeProvider ? { fake: options.fakeProvider } : {}),
          });
          triage = new TriageService({
            sql: handle.sql,
            classifier: triageClassifier,
            spending,
            // What Melete noticed on its own is ranked with the sorted items.
            situations: async (principalId) => (await situations?.list(principalId)) ?? [],
            // Reminders that came due and are not seen yet are ranked with them too.
            reminders: (principalId) => unseenReminders(handle.sql, principalId),
            leads: () => leading(leases, 'triage'),
            intervalSeconds: env.MELETE_TRIAGE_INTERVAL_SECONDS,
            onError: (error) =>
              process.stderr.write(`triage: ${error instanceof Error ? error.message : error}
`),
          });
          await triage.start();
        }
        // Pushes to people's devices, when this installation has its VAPID keys.
        if (handle) {
          const push = new PushService(handle.db, pushConfig(env));
          pushDispatcher = new PushDispatcher(push, triggers.jobs.boss);
          await pushDispatcher.start();
          // An urgent situation is pushed as soon as it is raised.
          if (situations && push.enabled)
            situations.deps.notify = (principalId) => push.dispatch(principalId, new Date());
        }
        // A deadline the person set that goes unanswered climbs from push to
        // a text and a call to their own verified number.
        if (handle && situations && features.phone) {
          const noticing = situations;
          reach = new ReachService({
            db: handle.db,
            config: reachConfigFromEnv(env),
            ack: (principalId, id) => noticing.ack(principalId, id),
            seen: (principalId) =>
              markSeen(handle.db, principalId, env.MELETE_REST_ROUTINES_AFTER_DAYS),
          });
          const climbing = reach;
          noticing.deps.escalate = (tx, row, pushed) => climbing.escalate(tx, row, pushed);
          await reach.start(triggers.jobs.boss, QUEUES.reachSweep);
        }
        // Clocks are looked at every minute, and in between when one is close.
        await situations?.start(QUEUES.clockSweep);
      }
      if (options.workers === false) await replies?.recover();
      if (options.workers === false) await operations.recover();
    }
  } catch (error) {
    await close();
    throw error;
  }

  const sqlForHealth = handle?.sql;
  const spendAlerts = spendAlertsFromEnv(env);
  const checkDatabase = async () => {
    if (!handle) return 'not_configured' as const;
    return (await pingDatabase(handle)) ? ('ok' as const) : ('unreachable' as const);
  };
  const detail = () =>
    healthDetail({
      version: VERSION,
      database: checkDatabase,
      ...(runtimeProbe ? { runtime: runtimeProbe } : {}),
      ...(sqlForHealth ? { sql: sqlForHealth } : {}),
      ...(spendAlerts ? { spend: spendAlerts } : {}),
      ...(env.MELETE_CELLS_URL ? { cells: cellsProbe(env.MELETE_CELLS_URL) } : {}),
      stuck: stuckItems,
      ...(env.MELETE_ALERT_DISK_MIN_FREE_MB > 0
        ? {
            disk: {
              paths: [env.MELETE_SPACES_DIR, env.MELETE_ARTIFACTS_DIR, env.MELETE_WORK_DIR],
              minFreeBytes: env.MELETE_ALERT_DISK_MIN_FREE_MB * 1024 ** 2,
              free: statfsFree,
            },
          }
        : {}),
    });
  // The operator is told when the service turns unhealthy, where alerts are configured.
  if (options.workers !== false) {
    const senders = alertSendersFromEnv(env);
    if (senders.length) {
      healthMonitor = new HealthMonitor({
        check: detail,
        senders,
        intervalMs: env.MELETE_ALERT_INTERVAL_SECONDS * 1000,
        repeatMs: env.MELETE_ALERT_REPEAT_MINUTES * 60_000,
        onError: (error) => process.stderr.write(`alert not sent: ${error.message}\n`),
        leads: () => leading(leases, 'health-alerts'),
      });
      healthMonitor.start();
    }
  }

  const app = createApp({
    env,
    privacy,
    spending,
    healthDetail: detail,
    ...(blobs ? { blobs: blobs.store } : {}),
    db: handle?.db ?? null,
    ...(handle ? { reader: handle.reader } : {}),
    jobs,
    triggers,
    situations,
    intents,
    ...(reach ? { reach } : {}),
    approvals,
    events,
    submissions,
    replies,
    operations,
    policy,
    attention,
    questions,
    knowledge:
      handle && catalog
        ? {
            spaces: databaseSpaces(handle.db, env.MELETE_SPACES_DIR),
            toolsForSpace: (space) => catalog?.toolsForSpace(space.id) ?? Promise.resolve([]),
          }
        : undefined,
    memory: deploymentMemory?.routes ?? memory,
    browserSessions: browser?.sessions,
    sandboxComputers,
    sandboxPreviews,
    removals,
    ...(accountRemovals ? { accountRemovals } : {}),
    episodes,
    proposer: learning?.proposer,
    evaluator,
    runtimeAdapter: options.runtime ? 'injected' : env.MELETE_RUNTIME_ADAPTER,
    runner,
    runs,
    broker: effectBoundary?.broker,
    registry,
    sql: handle?.sql,
    providerSignIn: signIn,
    modelSettings,
    voiceCompanion: voiceCompanion?.companion ?? null,
    checkDatabase,
    attachments,
    triage,
    ...(handle ? { checkMemory: () => memoryHealth(handle.sql, memoryEmbedder) } : {}),
  });

  return {
    app,
    env,
    handle,
    jobs,
    queue,
    runner,
    triggers,
    approvals,
    events,
    submissions,
    replies,
    operations,
    policy,
    attention,
    questions,
    effectBoundary,
    browserSessions: browser?.sessions,
    removals,
    blobs: blobs?.store,
    connections,
    learning,
    memory,
    runs,
    boundary: effectBoundary,
    supervisor,
    broker: effectBoundary?.broker,
    registry,
    close,
  };
}

/**
 * The blob store this installation is configured for, and its collector, which
 * runs once a day where this process runs workers.
 */
function startBlobs(sql: Sql, env: Env, workers: boolean, leads: () => boolean | Promise<boolean>) {
  const store = configuredBlobStore(env);
  // Every instance may run workers; only the one holding the lease collects.
  const collector = new BlobCollector({ sql, store, leads });
  if (workers) collector.start();
  return { store, collector };
}

if (import.meta.main) {
  guardProcessLogs();
  const apiNetwork = await resolveApiNetwork(loadEnv());
  const service = await bootstrap({ effects: true });
  const { app, env, effectBoundary } = service;
  const api = apiFetch(app, apiNetwork, trustedProxy(env.MELETE_TRUSTED_PROXY));
  const calls = callServiceOf(app);
  const server = Bun.serve({
    hostname: apiNetwork.hostname,
    port: env.PORT,
    fetch: (request, socket) => {
      // A call's upstream WebSocket, from ElevenLabs through the web app, is
      // admitted from the same network as every other request.
      if (calls && apiNetwork.acceptsPeer(socket.requestIP(request)?.address)) {
        const answered = calls.upgrade(request, socket);
        if (answered !== null) return answered;
      }
      return api(request, socket);
    },
    // Without calls nothing is ever upgraded, so this handler never runs.
    websocket: calls?.websocket ?? NO_CALLS,
    idleTimeout: 0,
  });
  process.stdout.write(`melete ${VERSION} listening on ${apiNetwork.hostname}:${env.PORT}\n`);
  if (effectBoundary)
    process.stdout.write(`effect boundary listening on ${env.MELETE_BROKER_BIND}\n`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.stop(true);
    // service.close() closes the database handle, so it is not closed again here.
    await service.close();
  };
  process.once('SIGINT', () => {
    void stop();
  });
  process.once('SIGTERM', () => {
    void stop();
  });
}
