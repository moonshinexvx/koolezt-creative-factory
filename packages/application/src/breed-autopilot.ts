import { DomainError } from "@koolezt/domain";
import type { BreedArt, BreedAutopilotRepository, BreedAutopilotSettings, BreedClip, BreedPost, BreedScript, BreedSpecies, BreedVideo } from "@koolezt/domain";
import { isoWeek } from "./breed-videos.js";

/** Breed Reels go out on Monday, Wednesday and Friday at 19:00 in Vietnam (UTC+7, no daylight saving). */
export const BREED_POST_DAYS: readonly number[] = [1, 3, 5];
export const BREED_POST_HOUR_VN = 19;
const VN_OFFSET_MS = 7 * 3_600_000;
/** A finished video is posted no sooner than this, so Publisher has time to copy it. */
const POST_LEAD_MS = 60 * 60_000;
/** A video still waiting for the PC this long gets a notice: the PC is probably off. */
const STUCK_MS = 6 * 3_600_000;
/** A post not done this long after its time gets a notice. */
const LATE_MS = 60 * 60_000;
/** Notices older than this are not sent any more (for example when Telegram was set up later). */
const NOTICE_MAX_AGE_MS = 3 * 86_400_000;
const ACTOR = "Autopilot";

/** The next free posting time at or after `after`: Mon/Wed/Fri 19:00 Vietnam time, skipping times already taken. */
export function nextBreedPostTime(after: Date, taken: ReadonlySet<number>): Date {
  const local = new Date(after.getTime() + VN_OFFSET_MS);
  for (let day = 0; day < 400; day++) {
    const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, BREED_POST_HOUR_VN) - VN_OFFSET_MS);
    const weekday = new Date(date.getTime() + VN_OFFSET_MS).getUTCDay();
    if (BREED_POST_DAYS.includes(weekday) && date.getTime() >= after.getTime() && !taken.has(date.getTime())) return date;
  }
  throw new DomainError("BREED_POST_TIME_NOT_FOUND", "No free posting time was found.");
}

/** The Reel caption: the hook, each fact, the ending and a few hashtags. No paid call. */
export function breedReelCaption(breed: string, species: BreedSpecies, script: BreedScript): string {
  const tag = `#${breed.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]/g, "")}`;
  const tags = species === "CAT" ? "#catfacts #catsofinstagram #catlovers #petlovers" : "#dogfacts #dogsofinstagram #doglovers #petlovers";
  return [script.hook, script.beats.map((beat) => `🐾 ${beat.text}`).join("\n"), script.ending, `${tag} ${tags}`].filter((part) => part.trim()).join("\n\n").slice(0, 2200);
}

export type BreedReelStatus = Readonly<{ status: string; problem?: string; deliveries: readonly Readonly<{ target: string; status: string; error?: string; permalink?: string }>[] }>;
export interface BreedReelPublisher {
  sendReel(input: Readonly<{ ref: string; title: string; caption: string; videoUrl: string; accountIds: readonly string[]; postAt: string }>): Promise<Readonly<{ id: string; status: string }>>;
  postStatus(id: string): Promise<BreedReelStatus>;
}
export interface BreedNotifier { send(text: string): Promise<void>; }

type Dependencies = Readonly<{
  autopilot: BreedAutopilotRepository;
  breeds: Readonly<{ list(): Promise<readonly BreedVideo[]>; start(id: string, timestamp: string): Promise<BreedVideo> }>;
  art: Readonly<{ list(ids?: readonly string[]): Promise<readonly BreedArt[]> }>;
  clips: Readonly<{ list(ids?: readonly string[]): Promise<readonly BreedClip[]> }>;
  /** The owner's actions, done by the autopilot: approve a script, ask for the art, ask for a video. */
  actions: Readonly<{
    approveScript(id: string, index: number, actor: string): Promise<unknown>;
    requestArt(id: string): Promise<unknown>;
    requestClip(id: string, index: number, actor: string): Promise<unknown>;
  }>;
  publisher?: BreedReelPublisher;
  /** A link Publisher can download the finished video from. */
  videoUrl?: (assetId: string) => Promise<string>;
  notifier?: BreedNotifier;
  log?: (message: string, data: object) => void;
  now?: () => Date;
}>;

/** A reason without its closing full stop, so it can sit inside a sentence. */
const reason = (text: string | undefined) => (text ?? "no reason given").trim().replace(/[.!]+$/, "");
const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "Unknown error").slice(0, 400);
const ACTIVE_CLIP = new Set(["QUEUED", "PREPARING", "WAITING", "RENDERING"]);

/**
 * Breed autopilot (the owner's choice, 2026-12-12): runs every minute in the worker. The weekly plan starts one breed;
 * this approves its scripts, asks for the paper art and the videos, and sends each finished video to Publisher for the
 * next free Mon/Wed/Fri 19:00. A paid step that fails is still never repeated automatically: the owner gets a notice.
 * Only failures are told, each once.
 */
export class BreedAutopilotService {
  constructor(private readonly d: Dependencies) {}
  private now() { return this.d.now?.() ?? new Date(); }
  private timestamp() { return this.now().toISOString(); }

  async view() {
    const [settings, posts, notices] = await Promise.all([this.d.autopilot.settings(), this.d.autopilot.posts(), this.d.autopilot.notices(20)]);
    return { settings, posts, notices, telegram: Boolean(this.d.notifier), publisher: Boolean(this.d.publisher) };
  }

  async setSettings(input: Readonly<{ enabled: boolean; accountIds: readonly string[] }>): Promise<BreedAutopilotSettings> {
    const current = await this.d.autopilot.settings();
    const enabledAt = input.enabled ? (current.enabled && current.enabledAt ? current.enabledAt : this.timestamp()) : undefined;
    return this.d.autopilot.saveSettings({ enabled: input.enabled, accountIds: [...new Set(input.accountIds)], ...(enabledAt ? { enabledAt } : {}) });
  }

  /** Records a notice once per key; it is sent on this or the next round. */
  private async notice(key: string, message: string) {
    if (await this.d.autopilot.addNotice(key, message, this.timestamp())) this.d.log?.("breed autopilot notice", { key });
  }

  async runOnce(): Promise<void> {
    const settings = await this.d.autopilot.settings();
    if (settings.enabled) {
      await this.step("breeds", () => this.advanceBreeds(settings));
      await this.step("posting", () => this.sendVideos(settings));
      await this.step("results", () => this.checkPosts());
    }
    await this.sendNotices();
  }

  private async step(name: string, work: () => Promise<void>) {
    try { await work(); }
    catch (error) { await this.notice(`error:${name}:${this.timestamp().slice(0, 10)}:${messageOf(error).slice(0, 120)}`, `The autopilot stopped at "${name}": ${messageOf(error)}`); }
  }

  /** Research results, script approval, paper art and videos of every breed under way. */
  private async advanceBreeds(settings: BreedAutopilotSettings) {
    const since = settings.enabledAt ?? this.timestamp();
    const week = isoWeek(this.now());
    // Place videos are made only from clicks and never posted by the autopilot.
    const breeds = (await this.d.breeds.list()).filter((breed) => breed.species !== "PLACE");
    if (!breeds.some((breed) => breed.status === "QUEUED")) await this.notice(`list-empty:${week}`, "The breed list is empty: add breeds on the Breed videos page, or next week has no videos.");
    const working = breeds.filter((breed) => breed.status === "READY" || breed.status === "APPROVED" || breed.status === "FAILED");
    const ids = working.map((breed) => breed.id);
    const [art, clips] = ids.length ? await Promise.all([this.d.art.list(ids), this.d.clips.list(ids)]) : [[], []];
    for (const breed of working) {
      if (breed.status === "FAILED") {
        if (breed.updatedAt < since) continue;
        // Research is paid, so it is not repeated: this week's breed is replaced by the next one on the list, once a week.
        const replace = breed.scheduledWeek === week && await this.d.autopilot.addNotice(`replace:${week}`, `Started the next breed because ${breed.breed} failed.`, this.timestamp());
        // The marker is only a record; the research notice below is what the owner gets.
        if (replace) await this.d.autopilot.markNoticeSent(`replace:${week}`, this.timestamp());
        const next = replace ? breeds.find((item) => item.status === "QUEUED") : undefined;
        if (next) await this.d.breeds.start(next.id, this.timestamp());
        await this.notice(`research:${breed.id}:${breed.updatedAt}`, `Research for ${breed.breed} failed: ${reason(breed.error)}.${next ? ` The autopilot started ${next.breed} instead.` : " Click Research again on the Breed videos page to try it again."}`);
        continue;
      }
      const sheet = breed.factSheet;
      if (!sheet) continue;
      if (breed.status === "READY") {
        for (const [index, script] of sheet.scripts.entries()) if (!script.approvedAt) await this.d.actions.approveScript(breed.id, index, ACTOR);
        if (sheet.skippedScripts.length) await this.notice(`fewer:${breed.id}`, `${breed.breed} has only ${sheet.scripts.length} of ${sheet.scripts.length + sheet.skippedScripts.length} videos: ${sheet.skippedScripts.map((item) => item.reason).join(" ")}`);
        continue;
      }
      // APPROVED: the art first, then one video per script.
      const own = art.filter((item) => item.breedVideoId === breed.id);
      if (!own.length) { await this.d.actions.requestArt(breed.id); continue; }
      for (const item of own) {
        if (item.status === "FAILED" && item.updatedAt >= since) await this.notice(`art:${item.id}:${item.updatedAt}`, `The paper art "${item.key}" for ${breed.breed} failed: ${reason(item.error)}. Click Redo on the Breed videos page.`);
      }
      for (const [index, script] of sheet.scripts.entries()) {
        if (!script.approvedAt) continue;
        const clip = clips.find((item) => item.breedVideoId === breed.id && item.scriptIndex === index);
        if (!clip) {
          try { await this.d.actions.requestClip(breed.id, index, ACTOR); }
          catch (error) { if (!(error instanceof DomainError && error.code === "BREED_ART_NOT_READY")) throw error; }
          continue;
        }
        if (clip.status === "FAILED" && clip.updatedAt >= since) await this.notice(`clip:${clip.id}:${clip.updatedAt}`, `The video "${script.angle}" for ${breed.breed} failed: ${reason(clip.error)}. Click Make video again on the Breed videos page.`);
        if (ACTIVE_CLIP.has(clip.status) && this.now().getTime() - Date.parse(clip.updatedAt) > STUCK_MS) await this.notice(`stuck:${clip.id}:${clip.status}:${clip.updatedAt}`, `The video "${script.angle}" for ${breed.breed} has waited ${Math.round((this.now().getTime() - Date.parse(clip.updatedAt)) / 3_600_000)} hours (${clip.status.toLowerCase()}). Is the PC with the render worker on?`);
      }
    }
  }

  /** Sends each finished video to Publisher for the next free posting time, in the order the videos were asked for. */
  private async sendVideos(settings: BreedAutopilotSettings) {
    const posts = await this.d.autopilot.posts();
    const breeds = new Map((await this.d.breeds.list()).filter((breed) => breed.species !== "PLACE").map((breed) => [breed.id, breed]));
    const waiting = (await this.d.clips.list())
      .filter((clip) => clip.status === "READY" && clip.outputAssetId && breeds.get(clip.breedVideoId)?.factSheet?.scripts[clip.scriptIndex])
      .filter((clip) => { const post = posts.find((item) => item.clipId === clip.id); return !post || post.status === "SENDING"; })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.scriptIndex - b.scriptIndex);
    if (!waiting.length) return;
    if (!this.d.publisher || !this.d.videoUrl) { await this.notice("publisher-missing", "Finished breed videos can't be posted: Publisher is not connected (PUBLISHER_INTAKE_KEY) or videos are not stored in S3."); return; }
    if (!settings.accountIds.length) { await this.notice("accounts-missing", "Finished breed videos can't be posted: choose the Facebook Page and Instagram account in the autopilot settings."); return; }
    const taken = new Set(posts.filter((post) => post.status !== "FAILED").map((post) => Date.parse(post.scheduledAt)));
    for (const clip of waiting) {
      const breed = breeds.get(clip.breedVideoId)!;
      const script = breed.factSheet!.scripts[clip.scriptIndex]!;
      const existing = posts.find((item) => item.clipId === clip.id);
      const earliest = new Date(this.now().getTime() + POST_LEAD_MS);
      let at = existing && Date.parse(existing.scheduledAt) >= earliest.getTime() ? new Date(existing.scheduledAt) : undefined;
      if (existing) taken.delete(Date.parse(existing.scheduledAt));
      at ??= nextBreedPostTime(earliest, taken);
      taken.add(at.getTime());
      const timestamp = this.timestamp();
      const base: BreedPost = { clipId: clip.id, breedVideoId: breed.id, scheduledAt: at.toISOString(), status: "SENDING", createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
      try {
        // Publisher copies the video on its next round (seconds); the link lasts six hours.
        const sent = await this.d.publisher.sendReel({
          ref: `kcf-breed-clip:${clip.id}`, title: `${breed.breed}: ${script.angle}`.slice(0, 300), caption: breedReelCaption(breed.breed, breed.species, script),
          videoUrl: await this.d.videoUrl(clip.outputAssetId!), accountIds: settings.accountIds, postAt: at.toISOString()
        });
        await this.d.autopilot.savePost({ ...base, status: "SCHEDULED", publisherPostId: sent.id });
        this.d.log?.("breed video scheduled", { clipId: clip.id, at: at.toISOString() });
      } catch (error) {
        // Sending is not a paid call: it is tried again next round. The owner hears about it once.
        await this.d.autopilot.savePost({ ...base, error: messageOf(error) });
        await this.notice(`send:${clip.id}`, `The video "${script.angle}" for ${breed.breed} could not be sent to Publisher: ${reason(messageOf(error))}. The autopilot keeps trying.`);
      }
    }
  }

  /** After its time, asks Publisher how each post went. */
  private async checkPosts() {
    if (!this.d.publisher) return;
    const due = (await this.d.autopilot.posts()).filter((post) => post.status === "SCHEDULED" && post.publisherPostId && Date.parse(post.scheduledAt) <= this.now().getTime());
    if (!due.length) return;
    const breeds = new Map((await this.d.breeds.list()).map((breed) => [breed.id, breed]));
    const clips = await this.d.clips.list(due.map((post) => post.breedVideoId));
    for (const post of due) {
      const clip = clips.find((item) => item.id === post.clipId);
      const breed = breeds.get(post.breedVideoId);
      const name = `"${breed?.factSheet?.scripts[clip?.scriptIndex ?? -1]?.angle ?? "video"}" for ${breed?.breed ?? "a breed"}`;
      const result = await this.d.publisher.postStatus(post.publisherPostId!);
      const links = result.deliveries.flatMap((delivery) => (delivery.permalink ? [delivery.permalink] : []));
      const problems = result.deliveries.filter((delivery) => delivery.status === "FAILED" || delivery.status === "CHECK").map((delivery) => `${delivery.target}: ${delivery.error ?? delivery.status}`);
      if (result.status === "POSTED") {
        await this.d.autopilot.savePost({ ...post, status: "POSTED", links, updatedAt: this.timestamp() });
      } else if (["FAILED", "PARTLY_POSTED", "CANCELLED"].includes(result.status)) {
        const error = result.status === "CANCELLED" ? "It was cancelled in Publisher." : problems.join(" · ") || result.problem || result.status;
        await this.d.autopilot.savePost({ ...post, status: "FAILED", links, error, updatedAt: this.timestamp() });
        await this.notice(`post:${post.clipId}`, `Posting ${name} ${result.status === "PARTLY_POSTED" ? "only partly worked" : "failed"}: ${reason(error)}. Check it in Publisher.`);
      } else if (this.now().getTime() - Date.parse(post.scheduledAt) > LATE_MS) {
        await this.notice(`late:${post.clipId}`, `${name} was due at ${post.scheduledAt.slice(0, 16).replace("T", " ")} UTC but is not posted yet${result.problem ? `: ${result.problem}` : ""}. Check it in Publisher.`);
      }
    }
  }

  /** Sends the notices not sent yet (Telegram). Without Telegram they only show on the Breed videos page. */
  private async sendNotices() {
    if (!this.d.notifier) return;
    const notices = await this.d.autopilot.unsentNotices(new Date(this.now().getTime() - NOTICE_MAX_AGE_MS).toISOString(), 10);
    for (const notice of notices) {
      try { await this.d.notifier.send(`Koolezt breed videos: ${notice.message}`); }
      catch (error) { this.d.log?.("breed autopilot notice not sent", { error: messageOf(error) }); return; }
      await this.d.autopilot.markNoticeSent(notice.key, this.timestamp());
    }
  }

  /** A test message, from the settings panel. */
  async testNotice() {
    if (!this.d.notifier) throw new DomainError("TELEGRAM_NOT_CONFIGURED", "Telegram is not set up: add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to the server settings.");
    await this.d.notifier.send("Koolezt breed videos: test notice. Failures of the breed autopilot will be sent here.");
  }
}
