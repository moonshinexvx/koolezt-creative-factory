import type { BreedClipRecipe, PlanRenderRecipe } from "@koolezt/domain";
export const PROTOCOL_VERSION = "render-worker/v1";
/** plan-video-v1: renders plan videos with the shared PlanVideoRenderer (captions need an FFmpeg with drawtext). */
export const WORKER_CAPABILITIES = ["plan-video-v1"] as const;
/** papercut-v1: records breed videos from the papercut page in a local Chrome or Edge (advertised only when one is found). */
export const PAPERCUT_CAPABILITY = "papercut-v1";
export type WorkerConfig = Readonly<{ serverUrl: string; workerId: string; workerVersion: string; token: string; ffmpegPath: string; ffprobePath: string; dataRoot: string; cacheMaxBytes: number; preferredEncoder?: string; fontPath?: string; threads: number }>;
export type PlanJobFile = Readonly<{ sha256: string; extension: string; byteSize: number; downloadPath: string }>;
/** One claimed plan video: the recipe, the files it needs, and the lease that proves this worker holds it. */
export type PlanJobManifest = Readonly<{
  protocolVersion: typeof PROTOCOL_VERSION; jobId: string; videoId: string; leaseToken: string; leaseExpiresAt?: string; leaseMs: number;
  recipe: PlanRenderRecipe; expectedDurationMs: number; files: readonly PlanJobFile[];
}>;
/** The part of a claimed job every call needs; route says which job kind it is (plan videos when left out). */
export type JobLease = Readonly<{ jobId: string; leaseToken: string; leaseMs: number; route?: "plan-jobs" | "breed-jobs" }>;
/** One claimed breed video: the recipe, its stored files, and the files of the papercut page itself. */
export type BreedJobManifest = Readonly<{
  protocolVersion: typeof PROTOCOL_VERSION; jobId: string; leaseToken: string; leaseExpiresAt?: string; leaseMs: number; route: "breed-jobs";
  recipe: BreedClipRecipe; expectedDurationMs: number; files: readonly PlanJobFile[]; kit: readonly (PlanJobFile & Readonly<{ name: string }>)[];
}>;
