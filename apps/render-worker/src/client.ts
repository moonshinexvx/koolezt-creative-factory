import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BreedJobManifest, JobLease, PlanJobFile, PlanJobManifest, WorkerConfig } from "./types.js";
import { PROTOCOL_VERSION } from "./types.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type UploadTarget = { assetId?: string; url?: string; headers?: Record<string, string>; uploaded?: boolean };

/** Talks to Creative Factory's worker API. The worker token never leaves for any other host (S3 uploads use a signed URL only). */
export class RenderWorkerClient {
  constructor(private readonly config: WorkerConfig, private readonly fetchImpl: typeof fetch = fetch) {}
  private endpoint(path: string): URL { const base = new URL(this.config.serverUrl); const target = new URL(path, base); if (target.origin !== base.origin) throw new Error("Worker manifest attempted a cross-origin request."); return target; }
  private directUrl(value: string): URL {
    const target = new URL(value);
    if (target.protocol !== "https:" || target.username || target.password) throw new Error("Worker received an unsafe direct-media URL.");
    return target;
  }
  private headers(extra: Record<string, string> = {}) { return { authorization: `Bearer ${this.config.token}`, ...extra }; }
  private async json(path: string, body: unknown, timeoutMs = 30_000): Promise<Response> {
    const response = await this.fetchImpl(this.endpoint(path), { method: "POST", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!response.ok && response.status !== 204) {
      const failure = await response.json().catch(() => ({})) as { message?: string };
      throw new Error(`Worker API request failed with HTTP ${response.status}${failure.message ? `: ${failure.message}` : "."}`);
    }
    return response;
  }
  private identity(encoders: readonly string[], capabilities: readonly string[]) { return { workerId: this.config.workerId, workerVersion: this.config.workerVersion, protocolVersion: PROTOCOL_VERSION, encoders, capabilities }; }
  private lease(job: JobLease) { return { workerId: this.config.workerId, leaseToken: job.leaseToken }; }

  async register(encoders: readonly string[], capabilities: readonly string[]): Promise<void> { await this.json("/api/render-worker/v1/register", this.identity(encoders, capabilities)); }
  async claim(encoders: readonly string[], capabilities: readonly string[]): Promise<PlanJobManifest | undefined> {
    const response = await this.json("/api/render-worker/v1/plan-jobs/claim", this.identity(encoders, capabilities));
    if (response.status === 204) return undefined;
    const manifest = await response.json() as PlanJobManifest;
    if (manifest.protocolVersion !== PROTOCOL_VERSION) throw new Error(`Incompatible worker protocol ${String(manifest.protocolVersion)}.`);
    return manifest;
  }
  /** A breed video for a worker that can record the papercut page. */
  async claimBreed(encoders: readonly string[], capabilities: readonly string[]): Promise<BreedJobManifest | undefined> {
    const response = await this.json("/api/render-worker/v1/breed-jobs/claim", this.identity(encoders, capabilities));
    if (response.status === 204) return undefined;
    const manifest = await response.json() as Omit<BreedJobManifest, "route">;
    if (manifest.protocolVersion !== PROTOCOL_VERSION) throw new Error(`Incompatible worker protocol ${String(manifest.protocolVersion)}.`);
    return { ...manifest, route: "breed-jobs" };
  }
  private base(job: JobLease) { return `/api/render-worker/v1/${job.route ?? "plan-jobs"}/${job.jobId}`; }
  async renew(job: JobLease): Promise<void> { await this.json(`${this.base(job)}/renew`, this.lease(job)); }
  async progress(job: JobLease, stage: "Downloading" | "Preparing" | "Rendering" | "QA" | "Uploading", percent?: number, encoder?: string): Promise<void> {
    await this.json(`${this.base(job)}/progress`, { ...this.lease(job), stage, ...(percent !== undefined ? { percent } : {}), ...(encoder ? { encoder } : {}) });
  }
  async fail(job: JobLease, code: string, message: string): Promise<void> { await this.json(`${this.base(job)}/fail`, { ...this.lease(job), code, message: message.slice(0, 500) }); }

  /** Downloads one file of the job into the cache (named by its checksum), unless a good copy is already there. */
  async download(job: JobLease, file: PlanJobFile): Promise<string> {
    const destination = this.cachePath(file.sha256);
    try { const existing = await readFile(destination); if (sha256(existing) === file.sha256) return destination; } catch { /* not cached yet */ }
    const response = await this.fetchImpl(this.endpoint(file.downloadPath), { headers: this.headers({ "x-render-worker-id": this.config.workerId, "x-render-lease-token": job.leaseToken }), signal: AbortSignal.timeout(300_000), redirect: "error" });
    if (!response.ok) throw new Error(`File download failed with HTTP ${response.status}.`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (sha256(bytes) !== file.sha256) throw new Error("Downloaded file checksum mismatch.");
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.tmp`;
    await writeFile(temporary, bytes);
    await rename(temporary, destination);
    return destination;
  }

  /** Uploads the finished video: straight to S3 with a signed URL, or through the API when the server has no S3. The server then checks it. */
  async upload(job: JobLease, outputPath: string): Promise<string> {
    const bytes = await readFile(outputPath);
    const checksum = sha256(bytes);
    const authorize = async () => this.fetchImpl(this.endpoint(`${this.base(job)}/output/authorize`), {
      method: "POST", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ ...this.lease(job), sha256: checksum, byteSize: bytes.byteLength }), signal: AbortSignal.timeout(30_000), redirect: "error"
    });
    let authorization = await authorize();
    if (authorization.status === 404) {
      const form = new FormData();
      form.append("workerId", this.config.workerId); form.append("leaseToken", job.leaseToken); form.append("sha256", checksum);
      form.append("file", new Blob([bytes], { type: "video/mp4" }), "video.mp4");
      const direct = await this.fetchImpl(this.endpoint(`${this.base(job)}/output`), { method: "POST", headers: this.headers(), body: form, signal: AbortSignal.timeout(300_000), redirect: "error" });
      if (!direct.ok) { const failure = await direct.json().catch(() => ({})) as { message?: string }; throw new Error(`Video upload failed with HTTP ${direct.status}${failure.message ? `: ${failure.message}` : "."}`); }
      return checksum;
    }
    if (!authorization.ok) throw new Error(`Video upload authorization failed with HTTP ${authorization.status}.`);
    let target = await authorization.json() as UploadTarget;
    if (!target.assetId) throw new Error("Video upload authorization returned an invalid target.");
    const put = (value: UploadTarget) => this.fetchImpl(this.directUrl(value.url!), { method: "PUT", ...(value.headers ? { headers: value.headers } : {}), body: bytes, signal: AbortSignal.timeout(300_000), redirect: "error" });
    let upload = target.uploaded ? new Response(null, { status: 200 }) : await put(target);
    // A signed URL that ran out is signed again once; the video is never rendered twice for it.
    if (upload.status === 401 || upload.status === 403) {
      authorization = await authorize();
      if (!authorization.ok) throw new Error(`Video upload authorization refresh failed with HTTP ${authorization.status}.`);
      target = await authorization.json() as UploadTarget;
      if (!target.assetId) throw new Error("Video upload authorization refresh returned an invalid target.");
      upload = target.uploaded ? new Response(null, { status: 200 }) : await put(target);
    }
    if (!upload.ok) throw new Error(`Direct video upload failed with HTTP ${upload.status}.`);
    await this.json(`${this.base(job)}/output/complete`, { ...this.lease(job), assetId: target.assetId }, 300_000);
    return checksum;
  }

  cachePath(checksum: string) { return join(this.config.dataRoot, "cache", checksum); }
  jobPath(jobId: string) { return join(this.config.dataRoot, "jobs", jobId); }
  /** Keeps the download cache under its size limit, oldest files first. */
  async pruneCache(): Promise<void> {
    const directory = join(this.config.dataRoot, "cache");
    let names: string[];
    try { names = await readdir(directory); } catch { return; }
    const entries = await Promise.all(names.filter((name) => /^[a-f0-9]{64}$/.test(name)).map(async (name) => { const path = join(directory, name); const info = await stat(path); return { path, size: info.size, modified: info.mtimeMs }; }));
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    for (const item of entries.sort((left, right) => left.modified - right.modified)) { if (total <= this.config.cacheMaxBytes) break; await unlink(item.path); total -= item.size; }
  }
}
