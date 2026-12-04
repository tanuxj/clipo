import type { RequestHandler, Router } from 'express';
import type { Sequelize } from 'sequelize';
import type { WorkspaceRole } from '@clipo/shared-types';
import type { Env } from './config/env';
import { createAuthenticate, createWorkspaceGuard } from './common/guards/auth.guards';
import type { AllModels } from './database/models';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { SessionsRepository } from './modules/auth/sessions.repository';
import { TokenService } from './modules/auth/tokens';
import { S3StorageProvider } from './integrations/storage/s3.storage';
import type { StorageProvider } from './integrations/storage/storage.types';
import { ProjectsController } from './modules/projects/projects.controller';
import { ProjectsRepository } from './modules/projects/projects.repository';
import { createProjectsRouter } from './modules/projects/projects.routes';
import { ProjectsService } from './modules/projects/projects.service';
import { UploadCleanupService } from './modules/uploads/upload-cleanup.service';
import { UploadLifecycle } from './modules/uploads/upload-lifecycle';
import { UploadsController } from './modules/uploads/uploads.controller';
import { createUploadsRouter } from './modules/uploads/uploads.routes';
import { UploadsService } from './modules/uploads/uploads.service';
import { VideosController } from './modules/videos/videos.controller';
import { VideosRepository } from './modules/videos/videos.repository';
import { createVideosRouter } from './modules/videos/videos.routes';
import { VideosService } from './modules/videos/videos.service';
import { createPaymentProvider } from './integrations/payments';
import { AuditService } from './modules/audit/audit.service';
import { BillingController, createWebhookHandler } from './modules/billing/billing.controller';
import { BillingRepository } from './modules/billing/billing.repository';
import { createBillingRouter, createPublicBillingRouter } from './modules/billing/billing.routes';
import { BillingService } from './modules/billing/billing.service';
import { EntitlementsService } from './modules/billing/entitlements.service';
import { SubscriptionSyncService } from './modules/billing/subscription-sync.service';
import { syncPlanProducts } from './modules/billing/sync-plans';
import { UsageService } from './modules/billing/usage.service';
import { WebhookService } from './modules/billing/webhook.service';
import { ScenesService } from './modules/scenes/scenes.service';
import { HighlightsService } from './modules/highlights/highlights.service';
import { ClipsService } from './modules/clips/clips.service';
import { createClipsRouter } from './modules/clips/clips.routes';
import { createInternalRendersRouter } from './modules/clips/clips.internal';
import { DEFAULT_HIGHLIGHTS_CONFIG } from './modules/highlights/highlights.logic';
import { TranscriptsService } from './modules/transcripts/transcripts.service';
import { createInternalJobsRouter } from './modules/processing/processing.internal';
import { ProcessingService } from './modules/processing/processing.service';
import { UsersRepository } from './modules/users/users.repository';
import { WorkspacesController } from './modules/workspaces/workspaces.controller';
import { WorkspacesRepository } from './modules/workspaces/workspaces.repository';
import { WorkspacesService } from './modules/workspaces/workspaces.service';

export interface Services {
  authController: AuthController;
  workspacesController: WorkspacesController;
  authenticate: RequestHandler;
  workspaceGuard: (minimumRole: WorkspaceRole) => RequestHandler;
  storage: StorageProvider;
  /** Routers nested under /workspaces/:workspaceId. */
  nested: { projects: Router; videos: Router; uploads: Router; billing: Router; clips: Router };
  /** Public routes that need no session (the plan catalogue). */
  publicBilling: Router;
  /** POST /webhooks/dodo, mounted with a raw body parser. */
  webhookHandler: RequestHandler;
  entitlements: EntitlementsService;
  usage: UsageService;
  /** Copies configured provider product ids into plan_prices. */
  syncPlans: () => Promise<{ configured: number; changed: number }>;
  billingConfigured: boolean;
  uploadCleanup: UploadCleanupService;
  processing: ProcessingService;
  clips: ClipsService;
  /** Worker protocol for renders at /internal/v1/renders; null when INTERNAL_API_TOKEN is not set. */
  internalRenders: Router | null;
  /** Worker protocol at /internal/v1/jobs; null when INTERNAL_API_TOKEN is not set. */
  internalJobs: Router | null;
}

/**
 * Composition root: the only place concrete repositories, services and
 * controllers are wired together. Tests build the same graph against a test DB.
 */
export function buildServices(
  env: Env,
  sequelize: Sequelize,
  models: AllModels,
): Services {
  const tokens = new TokenService(env);
  const users = new UsersRepository(models.User);
  const workspaces = new WorkspacesRepository(models);
  const sessions = new SessionsRepository(models.Session, sequelize);

  const storage: StorageProvider = new S3StorageProvider(env);
  const projectsRepo = new ProjectsRepository(models.Project, sequelize);
  const videosRepo = new VideosRepository(models, sequelize, { transcription: env.TRANSCRIPTION_ENABLED, scenes: env.SCENES_ENABLED, visualAnalysis: env.VISUAL_ANALYSIS_ENABLED, highlights: env.HIGHLIGHTS_ENABLED });
  const lifecycle = new UploadLifecycle(videosRepo, storage);
  const workspaceGuard = createWorkspaceGuard(workspaces);

  const billingRepo = new BillingRepository(sequelize);
  const entitlements = new EntitlementsService(billingRepo, sequelize);
  const usage = new UsageService(sequelize, entitlements);
  const audit = new AuditService(models.AuditLog);
  const provider = createPaymentProvider(env);
  const subscriptionSync = new SubscriptionSyncService(sequelize, billingRepo);
  const billingService = new BillingService({
    env,
    billing: billingRepo,
    entitlements,
    usage,
    sync: subscriptionSync,
    users,
    audit,
    provider,
  });
  const billingController = new BillingController(billingService);

  const projectsService = new ProjectsService(projectsRepo, videosRepo, storage, lifecycle, entitlements);
  const transcripts = new TranscriptsService(sequelize);
  const scenes = new ScenesService(sequelize, storage, {
    maxFrames: env.SCENES_MAX_FRAMES,
    sampleEverySeconds: env.SCENES_SAMPLE_EVERY_SECONDS,
    detectThreshold: env.SCENES_THRESHOLD,
    minSceneSeconds: env.SCENES_MIN_SCENE_SECONDS,
    frameMaxWidth: env.SCENES_FRAME_MAX_WIDTH,
    visualMaxFrames: env.VISUAL_MAX_FRAMES,
    workerUrlTtlSeconds: 3600,
    thumbnailTtlSeconds: env.R2_SIGNED_URL_TTL_SECONDS,
  });
  const highlights = new HighlightsService(sequelize, {
    minSeconds: env.HIGHLIGHT_MIN_SECONDS,
    maxSeconds: env.HIGHLIGHT_MAX_SECONDS,
    maxCandidates: env.HIGHLIGHT_MAX_CANDIDATES,
    windowSeconds: env.HIGHLIGHT_WINDOW_SECONDS,
    windowOverlapSeconds: env.HIGHLIGHT_WINDOW_OVERLAP_SECONDS,
    minWords: DEFAULT_HIGHLIGHTS_CONFIG.minWords,
    duplicateOverlap: DEFAULT_HIGHLIGHTS_CONFIG.duplicateOverlap,
  });
  const processing = new ProcessingService({
    sequelize,
    storage,
    usage,
    entitlements,
    transcripts,
    scenes,
    highlights,
    config: {
      maxAttempts: env.PROCESSING_MAX_ATTEMPTS,
      stallSeconds: env.WORKER_STALL_SECONDS,
      maxVideoDurationSeconds: env.MAX_VIDEO_DURATION_SECONDS,
      audioChunkSeconds: env.AUDIO_CHUNK_SECONDS,
      audioOverlapSeconds: env.AUDIO_CHUNK_OVERLAP_SECONDS,
      transcriptionEnabled: env.TRANSCRIPTION_ENABLED,
      scenesEnabled: env.SCENES_ENABLED,
      visualAnalysisEnabled: env.VISUAL_ANALYSIS_ENABLED,
      highlightsEnabled: env.HIGHLIGHTS_ENABLED,
      maxFrames: env.SCENES_MAX_FRAMES,
      workerUrlTtlSeconds: 3600,
    },
  });
  const clips = new ClipsService({
    sequelize,
    storage,
    config: {
      renderingEnabled: env.RENDERING_ENABLED,
      minSeconds: env.CLIP_MIN_SECONDS,
      maxSeconds: env.CLIP_MAX_SECONDS,
      maxAttempts: env.PROCESSING_MAX_ATTEMPTS,
      stallSeconds: env.WORKER_STALL_SECONDS,
      maxConcurrentPerWorkspace: env.RENDER_MAX_CONCURRENT_PER_WORKSPACE,
      workerUrlTtlSeconds: 3600,
      signedUrlTtlSeconds: env.R2_SIGNED_URL_TTL_SECONDS,
    },
  });
  const videosService = new VideosService(videosRepo, storage, lifecycle, env.R2_SIGNED_URL_TTL_SECONDS, processing);
  const uploadsService = new UploadsService({
    env,
    sequelize,
    videos: videosRepo,
    projects: projectsRepo,
    storage,
    lifecycle,
    entitlements,
    processing,
  });

  const authService = new AuthService({ env, sequelize, users, workspaces, sessions, tokens });
  const workspacesService = new WorkspacesService(sequelize, workspaces);

  return {
    authController: new AuthController(authService, tokens, env),
    workspacesController: new WorkspacesController(workspacesService),
    authenticate: createAuthenticate(tokens, sessions),
    workspaceGuard,
    storage,
    nested: {
      projects: createProjectsRouter({ controller: new ProjectsController(projectsService), guard: workspaceGuard }),
      videos: createVideosRouter({ controller: new VideosController(videosService), guard: workspaceGuard, processing, transcripts, scenes, highlights }),
      clips: createClipsRouter({ service: clips, guard: workspaceGuard }),
      uploads: createUploadsRouter({ controller: new UploadsController(uploadsService), guard: workspaceGuard }),
      billing: createBillingRouter({ controller: billingController, guard: workspaceGuard }),
    },
    publicBilling: createPublicBillingRouter(billingController),
    webhookHandler: createWebhookHandler(provider ? new WebhookService(sequelize, billingRepo, subscriptionSync, provider) : null),
    entitlements,
    usage,
    syncPlans: () => syncPlanProducts(billingRepo, env),
    billingConfigured: provider !== null,
    uploadCleanup: new UploadCleanupService(videosRepo, lifecycle),
    processing,
    clips,
    internalRenders: env.INTERNAL_API_TOKEN ? createInternalRendersRouter(clips, env.INTERNAL_API_TOKEN) : null,
    internalJobs: env.INTERNAL_API_TOKEN ? createInternalJobsRouter(processing, env.INTERNAL_API_TOKEN) : null,
  };
}
