import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { DomainError } from "@koolezt/domain";
import type {
  BreedArt, BreedArtRepository, BreedArtRequest, BreedClip, BreedClipLine, BreedClipRecipe, BreedClipRepository, BreedPose, BreedScript, BreedSpecies,
  BreedVideo, BreedVideoRepository, GeneratedAsset, FreePhoto, PlanRenderFile, SceneImageProvider, StorageProvider, VoiceProvider
} from "@koolezt/domain";

/** Papercut breed videos: the start, the pause between two lines, and the time after the last line. */
export const BREED_CLIP_START_MS = 400;
export const BREED_CLIP_GAP_MS = 300;
export const BREED_CLIP_TAIL_MS = 800;
export const BREED_CLIP_FPS = 30;
/** Fact lines per script that get a paper prop of their own (each is one paid image). */
export const BREED_PROPS_PER_SCRIPT = 2;

/** The paper look every image shares; the flat cream backdrop is cut away in the page. */
export const BREED_ART_STYLE = "Handmade papercraft cut-out, like a piece from a pop-up book: built from a few layered pieces of printed matte cardstock, each layer casting a tiny soft shadow on the one below, thin dark-brown cut edges, subtle paper fibre texture, no gloss, no 3D render look, not felt, not plush. Flat even studio light. Isolated on a plain flat uniform cream background (#F3EAD6), centred, the whole subject in frame with a wide empty margin on every side, no ground shadow, no text, no letters, no frame, no border, no table, no hands.";
const POSES: Readonly<Record<BreedPose, string>> = {
  sit: "sitting upright facing the viewer with a cheerful, friendly expression",
  wave: "sitting and waving hello with its right front paw raised high, cheerful",
  side: "standing on all four legs in full side profile facing right, the whole body and tail visible",
  happy: "sitting facing the viewer, head tilted, with a happy open-mouthed smile"
};
const animal = (species: BreedSpecies) => (species === "CAT" ? "cat" : "dog");

/** The prompt for one pose. The sitting pose is drawn from the words alone; the others redraw the attached sitting pose. */
export function breedPosePrompt(species: BreedSpecies, breed: string, pose: BreedPose): string {
  if (pose === "sit") {
    return `A papercraft ${breed} ${animal(species)}: an unmistakable ${breed}, true to the breed standard, with the breed's typical head shape, ears, muzzle, eyes, coat colour, markings and body proportions, so anyone who knows the breed recognises it at once; a small red collar. It is ${POSES.sit}. ${BREED_ART_STYLE}`;
  }
  return `The same ${breed} as in the attached image, same paper style, same colours and markings, same red collar, now ${POSES[pose]}. ${BREED_ART_STYLE}`;
}
/** The prompt for the paper prop of one fact line. */
export function breedPropPrompt(breed: string, line: string): string {
  return `A single papercraft prop that shows this fact about the ${breed} visually: "${line}". One simple, clear object or tiny scene (for example a landmark, an object or a symbol), without any animal or person, built from solid cardstock with no see-through holes, no lace or openwork, no text, no letters, no numbers. ${BREED_ART_STYLE}`;
}

/** The paper scene of one line of an idea video (no people, no text). */
export function ideaArtPrompt(title: string, line: string): string {
  return `A single papercraft scene piece for a short video about "${title}", showing this line visually: "${line}". One simple, clear scene (objects, animals, buildings, a landscape or a symbol), without any person, built from solid cardstock with no see-through holes, no lace or openwork, no text, no letters, no numbers, no flags of any country. ${BREED_ART_STYLE}`;
}
/** What a photo art item stores in its prompt: the photo and the caption the video shows under it. */
export type IdeaPhotoArt = Readonly<{ photo: FreePhoto; caption: string }>;
/** The lines of an idea video: paper art for the hook and each line, or the framed photo of a line when it has one. */
export function ideaClipLines(script: BreedScript, scriptIndex: number, art: ReadonlySet<string>): readonly Readonly<{ text: string; pose: BreedPose; prop?: string }>[] {
  const pick = (...keys: string[]) => keys.find((key) => art.has(key));
  const hook = pick(`prop:${scriptIndex}:h`);
  return [
    { text: script.hook, pose: "sit", ...(hook ? { prop: hook } : {}) },
    ...script.beats.map((beat, index) => { const prop = pick(`photo:${scriptIndex}:${index}`, `prop:${scriptIndex}:${index}`); return { text: beat.text, pose: "sit" as const, ...(prop ? { prop } : {}) }; }),
    { text: script.ending, pose: "wave" }
  ];
}

/** The voice of an idea video: the plan's direction and language, with a safe default. */
export const ideaVoice = (plan?: Readonly<{ voice?: string; language?: string }>) =>
  `${plan?.voice?.trim() || "A warm, clear storyteller in a short social video, steady pacing"}. Speak ${plan?.language?.trim() || "English"}; say local names the local way.`;
const ACTIVE_ART = new Set(["PENDING", "RUNNING"]);
const fileOf = (asset: GeneratedAsset, extension: string): PlanRenderFile => ({ storageKey: asset.storageKey, sha256: asset.sha256, extension, byteSize: asset.byteSize });
const extensionOf = (asset: GeneratedAsset) => (asset.mimeType === "image/png" ? "png" : asset.mimeType === "image/webp" ? "webp" : "jpg");

/** The spoken lines of a script, in order, each with the pose the breed takes and the prop shown, when it has one. */
export function breedClipLines(script: BreedScript, scriptIndex: number, props: ReadonlySet<string>): readonly Readonly<{ text: string; pose: BreedPose; prop?: string }>[] {
  const beatPoses: readonly BreedPose[] = ["side", "happy", "sit", "happy"];
  return [
    { text: script.hook, pose: "sit" },
    ...script.beats.map((beat, index) => {
      const prop = `prop:${scriptIndex}:${index}`;
      return { text: beat.text, pose: beatPoses[index % beatPoses.length]!, ...(props.has(prop) ? { prop } : {}) };
    }),
    { text: script.ending, pose: "wave" }
  ];
}
/** Each line starts after the one before it and a short pause; the video ends a little after the last line. */
export function breedClipTimeline(durationsMs: readonly number[]): Readonly<{ starts: readonly number[]; durationMs: number }> {
  const starts: number[] = [];
  let at = BREED_CLIP_START_MS;
  for (const duration of durationsMs) { starts.push(at); at += Math.round(duration) + BREED_CLIP_GAP_MS; }
  return { starts, durationMs: at - BREED_CLIP_GAP_MS + BREED_CLIP_TAIL_MS };
}

type Dependencies = Readonly<{
  breeds: BreedVideoRepository; art: BreedArtRepository; clips: BreedClipRepository; storage: StorageProvider;
  images?: SceneImageProvider; voice?: VoiceProvider; voiceProfileId?: string;
  probe: (path: string) => Promise<Readonly<{ durationMs?: number }>>;
  musicRoot?: string; propsPerScript?: number; now?: () => Date;
  /** Idea videos: downloads a free-licence photo, and frames it with its caption and credit (a PNG). */
  photos?: Readonly<{ download(photo: FreePhoto): Promise<Uint8Array> }>;
  framePhoto?: (photo: Uint8Array, text: Readonly<{ caption: string; author: string; licence: string }>) => Promise<Uint8Array>;
}>;

/**
 * Creator Agent for breed fact videos. The owner asks for the paper art (paid images, made one by one by the worker),
 * then for one video per approved script: the worker makes the voice (paid) and the recipe, and a PC records the page.
 * Nothing paid is ever repeated automatically; a failed image or video is made again only by a click.
 */
export class BreedPapercutService {
  constructor(private readonly d: Dependencies) {}
  private timestamp() { return (this.d.now?.() ?? new Date()).toISOString(); }

  status() { return { images: Boolean(this.d.images), ...(this.d.images ? { imageModel: this.d.images.model } : {}), voice: Boolean(this.d.voice) }; }

  /** The art and videos of these breeds, for the page. */
  async view(breedVideoIds: readonly string[]) {
    const [art, clips] = await Promise.all([this.d.art.list(breedVideoIds), this.d.clips.list(breedVideoIds)]);
    return { art, clips: clips.map(({ recipe, ...clip }) => ({ ...clip, ...(recipe ? { recipeDurationMs: recipe.durationMs } : {}) })) };
  }

  private approvedScripts(breed: BreedVideo) {
    return (breed.factSheet?.scripts ?? []).map((script, index) => ({ script, index })).filter(({ script }) => script.approvedAt);
  }

  /** Asks for the four poses and the props of every approved script; images already made are kept. */
  async requestArt(breedVideoId: string): Promise<readonly BreedArt[]> {
    if (!this.d.images) throw new DomainError("BREED_ART_NOT_CONFIGURED", "OpenAI images are not set up (OPENAI_API_KEY).");
    const breed = await this.d.breeds.get(breedVideoId);
    const approved = this.approvedScripts(breed);
    if (!approved.length) throw new DomainError("BREED_SCRIPTS_NOT_APPROVED", "Approve at least one script first.");
    if (breed.species === "IDEA") return this.d.art.ensure(breedVideoId, this.ideaArt(breed, approved), this.timestamp());
    const perScript = this.d.propsPerScript ?? BREED_PROPS_PER_SCRIPT;
    const items: BreedArtRequest[] = [
      ...(["sit", "wave", "side", "happy"] as const).map((pose) => ({ key: `pose:${pose}`, prompt: breedPosePrompt(breed.species, breed.breed, pose) })),
      ...approved.flatMap(({ script, index }) => script.beats.slice(0, perScript).map((beat, line) => ({ key: `prop:${index}:${line}`, prompt: breedPropPrompt(breed.breed, beat.text) })))
    ];
    return this.d.art.ensure(breedVideoId, items, this.timestamp());
  }
  /** An idea: a paper scene for the hook and for every line without a photo, and the framed photo of every line with one. */
  private ideaArt(breed: BreedVideo, approved: ReturnType<BreedPapercutService["approvedScripts"]>): BreedArtRequest[] {
    if (!this.d.photos || !this.d.framePhoto) {
      if (approved.some(({ script }) => script.beats.some((beat) => beat.photo))) throw new DomainError("IDEA_PHOTOS_NOT_CONFIGURED", "Photo framing is not set up on this server.");
    }
    const photos = new Map((breed.factSheet?.photos ?? []).map((photo) => [photo.id, photo]));
    return approved.flatMap(({ script, index }) => [
      { key: `prop:${index}:h`, prompt: ideaArtPrompt(breed.plan?.title ?? breed.breed, script.hook) },
      ...script.beats.map((beat, line) => {
        const photo = beat.photo ? photos.get(beat.photo) : undefined;
        return photo && beat.photoCaption
          ? { key: `photo:${index}:${line}`, prompt: JSON.stringify({ photo, caption: beat.photoCaption } satisfies IdeaPhotoArt) }
          : { key: `prop:${index}:${line}`, prompt: ideaArtPrompt(breed.plan?.title ?? breed.breed, beat.text) };
      })
    ]);
  }
  redoArt(artId: string) { return this.d.art.redo(artId, this.timestamp()); }

  /** Makes the next waiting image (one paid call); returns whether there was one. */
  async runArtOnce(): Promise<boolean> {
    if (!this.d.images) return false;
    const art = await this.d.art.claimNext(this.timestamp());
    if (!art) return false;
    try {
      const referenceImages: { bytes: Uint8Array; mimeType: string }[] = [];
      if (art.key.startsWith("pose:") && art.key !== "pose:sit") {
        const sit = (await this.d.art.list([art.breedVideoId])).find((item) => item.key === "pose:sit" && item.status === "READY" && item.assetId);
        if (!sit?.assetId) throw new DomainError("BREED_ART_REFERENCE_MISSING", "The sitting pose is needed first.");
        const asset = await this.d.storage.getAsset(sit.assetId);
        referenceImages.push({ bytes: await this.d.storage.read(asset.storageKey), mimeType: asset.mimeType });
      }
      const image = art.key.startsWith("photo:") ? await this.framedPhoto(art.prompt) : await this.d.images.generate({ prompt: art.prompt, referenceImages });
      const asset = await this.d.storage.put(`breed-art/${art.breedVideoId}/${art.key.replace(/:/g, "-")}-${art.id.slice(0, 8)}.${image.extension}`, {
        bytes: image.bytes, mimeType: image.mimeType, extension: image.extension, metadata: { projectId: art.breedVideoId, purpose: "BREED_ART", breedArtKey: art.key }
      });
      await this.d.art.finish(art.id, { assetId: asset.id, model: image.model }, this.timestamp());
    } catch (error) {
      const message = error instanceof DomainError ? error.message : "The image could not be made.";
      console.error("breed art failed", { artId: art.id, key: art.key, errorName: error instanceof Error ? error.name : "UnknownError" });
      await this.d.art.finish(art.id, { error: message }, this.timestamp());
    }
    return true;
  }

  /** An idea photo: downloaded from Commons and framed with its caption and credit (no paid call). */
  private async framedPhoto(prompt: string) {
    if (!this.d.photos || !this.d.framePhoto) throw new DomainError("IDEA_PHOTOS_NOT_CONFIGURED", "Photo framing is not set up on this server.");
    const { photo, caption } = JSON.parse(prompt) as IdeaPhotoArt;
    const bytes = await this.d.framePhoto(await this.d.photos.download(photo), { caption, author: photo.author, licence: photo.licence });
    return { bytes, mimeType: "image/png", extension: "png", model: "wikimedia-commons" };
  }

  /** Asks for the video of one approved script; the four poses must be ready (props that are not ready are left out). */
  async requestClip(breedVideoId: string, scriptIndex: number, actor: string): Promise<BreedClip> {
    if (!this.d.voice) throw new DomainError("BREED_VOICE_NOT_CONFIGURED", "OpenAI voice is not set up (OPENAI_API_KEY).");
    const breed = await this.d.breeds.get(breedVideoId);
    const script = breed.factSheet?.scripts[scriptIndex];
    if (!script) throw new DomainError("BREED_SCRIPT_NOT_FOUND", "This script was not found.");
    if (!script.approvedAt) throw new DomainError("BREED_SCRIPT_NOT_APPROVED", "Approve this script first.");
    const art = await this.d.art.list([breedVideoId]);
    if (breed.species === "IDEA") {
      const own = art.filter((item) => item.key.startsWith(`prop:${scriptIndex}:`) || item.key.startsWith(`photo:${scriptIndex}:`));
      if (!own.some((item) => item.status === "READY")) throw new DomainError("BREED_ART_NOT_READY", "Make the paper art first.");
      if (own.some((item) => ACTIVE_ART.has(item.status))) throw new DomainError("BREED_ART_NOT_READY", "The pictures of this script are still being made.");
      return this.d.clips.request(breedVideoId, scriptIndex, actor, this.timestamp());
    }
    const poses = ["sit", "wave", "side", "happy"].map((pose) => art.find((item) => item.key === `pose:${pose}`));
    if (poses.some((item) => item?.status !== "READY")) throw new DomainError("BREED_ART_NOT_READY", "Make the paper art first: the four poses must be ready.");
    if (art.some((item) => item.key.startsWith(`prop:${scriptIndex}:`) && ACTIVE_ART.has(item.status))) throw new DomainError("BREED_ART_NOT_READY", "The props of this script are still being made.");
    return this.d.clips.request(breedVideoId, scriptIndex, actor, this.timestamp());
  }

  /** Makes the voice and the recipe of the next asked-for video (paid voice lines); returns whether there was one. */
  async prepareClipOnce(): Promise<boolean> {
    const clip = await this.d.clips.claimPrepare(this.timestamp());
    if (!clip) return false;
    try {
      await this.d.clips.prepared(clip.id, await this.recipeFor(clip), this.timestamp());
    } catch (error) {
      const message = error instanceof DomainError ? error.message : "The voice could not be made.";
      console.error("breed video preparation failed", { clipId: clip.id, errorName: error instanceof Error ? error.name : "UnknownError" });
      await this.d.clips.failPrepare(clip.id, message, this.timestamp());
    }
    return true;
  }

  private async recipeFor(clip: BreedClip): Promise<BreedClipRecipe> {
    const voice = this.d.voice;
    if (!voice) throw new DomainError("BREED_VOICE_NOT_CONFIGURED", "OpenAI voice is not set up (OPENAI_API_KEY).");
    const breed = await this.d.breeds.get(clip.breedVideoId);
    const script = breed.factSheet?.scripts[clip.scriptIndex];
    if (!script?.approvedAt) throw new DomainError("BREED_SCRIPT_NOT_APPROVED", "This script is no longer approved.");
    const art = (await this.d.art.list([breed.id])).filter((item) => item.status === "READY" && item.assetId);
    const idea = breed.species === "IDEA";
    const images: Record<string, PlanRenderFile> = {};
    for (const item of art) {
      const name = item.key.startsWith("pose:") ? item.key.slice(5) : item.key;
      const own = item.key.startsWith(`prop:${clip.scriptIndex}:`) || (idea && item.key.startsWith(`photo:${clip.scriptIndex}:`));
      if (!own && (idea || !item.key.startsWith("pose:"))) continue;
      const asset = await this.d.storage.getAsset(item.assetId!);
      images[name] = fileOf(asset, extensionOf(asset));
    }
    if (!idea && !["sit", "wave", "side", "happy"].every((pose) => images[pose])) throw new DomainError("BREED_ART_NOT_READY", "The four poses must be ready.");
    const lines = idea ? ideaClipLines(script, clip.scriptIndex, new Set(Object.keys(images))) : breedClipLines(script, clip.scriptIndex, new Set(Object.keys(images)));
    const root = await mkdtemp(join(tmpdir(), "koolezt-breed-clip-"));
    try {
      const folder = `breed-videos/${breed.id}/${clip.id}`;
      const metadata = { projectId: breed.id, purpose: "BREED_VOICE" };
      const voiced: { file: PlanRenderFile; durationMs: number }[] = [];
      for (const [index, line] of lines.entries()) {
        const submission = await voice.submit({ voiceProfileId: this.d.voiceProfileId ?? "default", script: line.text, instructions: idea ? ideaVoice(breed.plan) : "Warm, upbeat and curious, like a friendly storyteller sharing a fun pet fact in a short social video. Clear and lively." },
          { operationKey: `breed-voice:${clip.id}:${clip.updatedAt}:${index}`, projectId: breed.id, targetId: clip.id });
        const result = await voice.getStatus(submission.providerTaskId);
        if (result.state !== "SUCCEEDED") throw new DomainError("BREED_VOICE_FAILED", result.state === "FAILED" ? result.message : "The voice is not ready.");
        const path = join(root, `line-${index}.${result.result.extension}`);
        await writeFile(path, result.result.bytes);
        const durationMs = (await this.d.probe(path)).durationMs ?? 0;
        if (durationMs < 200) throw new DomainError("BREED_VOICE_FAILED", "A voice line came back empty.");
        const asset = await this.d.storage.put(`${folder}/line-${index}.${result.result.extension}`, { bytes: result.result.bytes, mimeType: result.result.mimeType, extension: result.result.extension, metadata });
        voiced.push({ file: fileOf(asset, result.result.extension), durationMs });
      }
      const timeline = breedClipTimeline(voiced.map((item) => item.durationMs));
      const recipeLines: BreedClipLine[] = lines.map((line, index) => ({ ...line, startMs: timeline.starts[index]!, durationMs: Math.round(voiced[index]!.durationMs), voice: voiced[index]!.file }));
      // an idea video gets the page's own felt-piano score, never the upbeat pet tracks
      const musicPath = idea ? undefined : await this.musicFor(clip.id);
      const musicExtension = musicPath ? extname(musicPath).slice(1).toLowerCase() : "";
      const music = musicPath ? await this.d.storage.put(`${folder}/music.${musicExtension}`, {
        bytes: new Uint8Array(await readFile(musicPath)), mimeType: musicExtension === "wav" ? "audio/wav" : musicExtension === "m4a" || musicExtension === "aac" ? "audio/aac" : musicExtension === "ogg" ? "audio/ogg" : "audio/mpeg", extension: musicExtension, metadata
      }) : undefined;
      return {
        version: 1, breed: breed.breed, species: breed.species, title: `${breed.breed}: ${script.angle}`.slice(0, 120),
        seed: createHash("sha256").update(`${breed.id}:${clip.scriptIndex}`).digest("hex").slice(0, 12), fps: BREED_CLIP_FPS, durationMs: timeline.durationMs,
        lines: recipeLines, images, ...(music ? { music: fileOf(music, musicExtension) } : {})
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  /** An upbeat track from MUSIC_ROOT/upbeat; the same video always gets the same track. */
  private async musicFor(clipId: string): Promise<string | undefined> {
    if (!this.d.musicRoot) return undefined;
    const folder = join(this.d.musicRoot, "upbeat");
    const tracks = (await readdir(folder).catch(() => [] as string[])).filter((name) => /\.(mp3|m4a|aac|wav|ogg)$/i.test(name)).sort();
    if (!tracks.length) return undefined;
    return join(folder, tracks[[...clipId].reduce((sum, char) => sum + char.charCodeAt(0), 0) % tracks.length]!);
  }

  /** After a restart: images and voices that were being made are failed, never made again automatically. */
  async failInterrupted() {
    const at = this.timestamp();
    return { art: await this.d.art.failInterrupted(at), clips: await this.d.clips.failInterrupted(at) };
  }
}
