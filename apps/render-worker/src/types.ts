import type { PlanRenderRecipe } from "@koolezt/domain";
export const PROTOCOL_VERSION = "render-worker/v1";
/** plan-video-v1: renders plan videos with the shared PlanVideoRenderer (captions need an FFmpeg with drawtext). */
export const WORKER_CAPABILITIES = ["plan-video-v1"] as const;
export type WorkerConfig = Readonly<{ serverUrl: string; workerId: string; workerVersion: string; token: string; ffmpegPath: string; ffprobePath: string; dataRoot: string; cacheMaxBytes: number; preferredEncoder?: string; fontPath?: string; threads: number }>;
export type PlanJobFile = Readonly<{ sha256: string; extension: string; byteSize: number; downloadPath: string }>;
/** One claimed plan video: the recipe, the files it needs, and the lease that proves this worker holds it. */
export type PlanJobManifest = Readonly<{
  protocolVersion: typeof PROTOCOL_VERSION; jobId: string; videoId: string; leaseToken: string; leaseExpiresAt?: string; leaseMs: number;
  recipe: PlanRenderRecipe; expectedDurationMs: number; files: readonly PlanJobFile[];
}>;
