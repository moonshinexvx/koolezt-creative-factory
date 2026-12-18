import { DomainError } from "@koolezt/domain";
import type { BreedReelStatus } from "@koolezt/application";

export type PublisherAccount = Readonly<{ id: string; platform: "FACEBOOK_PAGE" | "INSTAGRAM"; name: string }>;
export type PublisherSend = Readonly<{ ref: string; title: string; caption: string; headline?: string; linkUrl?: string; videoUrl: string; accountIds: readonly string[] }>;

/**
 * Koolezt Publisher on the same server: it posts approved ad videos to Facebook Pages and Instagram. Only its local
 * intake endpoints are used, with the shared intake key; the key never leaves this server.
 */
export class PublisherClient {
  constructor(private readonly config: Readonly<{ url: string; key: string; fetch?: typeof fetch }>) {}

  private async call(path: string, init: RequestInit = {}): Promise<any> {
    let response: Response;
    try {
      response = await (this.config.fetch ?? fetch)(`${this.config.url.replace(/\/$/, "")}${path}`, { ...init, headers: { "x-publisher-key": this.config.key, ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new DomainError("PUBLISHER_UNREACHABLE", "Publisher is not answering. Check that it is running on the server.");
    }
    const body = await response.json().catch(() => ({})) as { error?: string; message?: string };
    // An earlier version of the video is already approved there: the caller may send the remake as a new post.
    if (!response.ok && body.error === "ALREADY_APPROVED") throw new DomainError("PUBLISHER_ALREADY_APPROVED", `Publisher: ${body.message ?? "already approved"}`);
    if (!response.ok) throw new DomainError("PUBLISHER_REFUSED", `Publisher: ${body.message ?? `HTTP ${response.status}`}`);
    return body;
  }

  accounts(): Promise<readonly PublisherAccount[]> { return this.call("/api/intake/accounts"); }

  /** A breed Reel from the autopilot, posted at `postAt` without approval in Publisher. */
  sendReel(input: Readonly<{ ref: string; title: string; caption: string; videoUrl: string; accountIds: readonly string[]; postAt: string }>): Promise<Readonly<{ id: string; status: string }>> {
    return this.call("/api/intake/kcf-reel", { method: "POST", body: JSON.stringify(input) });
  }

  /** Creative Factory ad videos Publisher posted as hidden Page videos (read-only). */
  kcfAdVideos(): Promise<readonly Readonly<{ ref: string; facebookVideoId: string; postedAt: string }>[]> { return this.call("/api/intake/kcf-ad-videos"); }

  postStatus(id: string): Promise<BreedReelStatus> { return this.call(`/api/intake/posts/${encodeURIComponent(id)}`); }

  send(input: PublisherSend): Promise<Readonly<{ id: string; status: string }>> {
    return this.call("/api/intake/kcf", { method: "POST", body: JSON.stringify(input) });
  }
}
