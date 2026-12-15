import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "./api.js";
import "./breeds.css";

const TOPIC_LABEL: Record<string, string> = { ORIGIN: "Origin", HISTORY: "History", SIZE: "Size", LIFESPAN: "Lifespan", COAT: "Coat", TEMPERAMENT: "Temperament", CARE: "Care", HEALTH: "Health", FUN_FACT: "Fun fact", NAME: "Name", WAR: "War years", REBUILD: "Rebuilding", TODAY: "Today" };
const KIND_LABEL: Record<string, string> = { DOG: "Dog", CAT: "Cat", PLACE: "Place" };
const STATUS_LABEL: Record<string, string> = { QUEUED: "On the list", PENDING: "Waiting", RUNNING: "Researching…", READY: "Ready to review", FAILED: "Failed", APPROVED: "All approved" };
const FACT_LABEL: Record<string, string> = { VERIFIED: "Checked: 2+ websites agree", ONE_SOURCE: "Only one source", CONFLICT: "Sources disagree" };
const FACT_ORDER = ["VERIFIED", "CONFLICT", "ONE_SOURCE"];
// Claude list prices per million tokens (input, output, cache read); web searches are billed on top.
const PRICES: Record<string, readonly [number, number, number]> = { "claude-opus-5-5": [4, 20, 0.2], "claude-sonnet-5-5": [2, 10, 0.1] };
const site = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function usageText(usage: any): string {
  if (!usage) return "";
  const price = PRICES[usage.model];
  const dollars = price ? (usage.inputTokens * price[0] + usage.outputTokens * price[1] + usage.cacheReadTokens * price[2]) / 1_000_000 : undefined;
  const claude = dollars !== undefined ? `Claude ≈ $${dollars.toFixed(2)}` : `${usage.inputTokens + usage.outputTokens} tokens`;
  return `${claude} · ${plural(usage.webSearches, "web search").replace("searchs", "searches")} · ${plural(usage.webFetches, "page")} read`;
}

const POSE_LABEL: Record<string, string> = { "pose:sit": "Sitting", "pose:wave": "Waving", "pose:side": "Side view", "pose:happy": "Happy" };
const ART_STATUS: Record<string, string> = { PENDING: "Waiting", RUNNING: "Drawing…", READY: "Ready", FAILED: "Failed" };
const CLIP_STATUS: Record<string, string> = { QUEUED: "Waiting", PREPARING: "Making the voice…", WAITING: "Waiting for the PC", RENDERING: "The PC is making the video", READY: "Ready", FAILED: "Failed" };
const artLabel = (key: string) => POSE_LABEL[key] ?? key.replace(/^prop:(\d+):h$/, (_, video) => `Video ${Number(video) + 1}, hook`).replace(/^(prop|photo):(\d+):(\d+)$/, (_, kind, video, line) => `Video ${Number(video) + 1}, ${kind === "photo" ? "photo" : "fact"} ${Number(line) + 1}`);
/** Images the model makes per breed: GPT-Image-2.5 Flare at low quality for a 720x1280 picture, roughly (plus the reference picture sent with each pose). */
const IMAGE_COST = "about $0.01";

/** The breed drawn as paper cut-outs (four poses, made once) and a paper prop per fact line; each image is one paid call. */
function PaperArt({ art, status, working, place, onMake, onRedo }: Readonly<{ art: readonly any[]; status: any; working: boolean; place: boolean; onMake: () => void; onRedo: (item: any) => void }>) {
  const poses = art.filter((item) => item.key.startsWith("pose:")).sort((a, b) => Object.keys(POSE_LABEL).indexOf(a.key) - Object.keys(POSE_LABEL).indexOf(b.key));
  const props = art.filter((item) => item.key.startsWith("prop:") || item.key.startsWith("photo:"));
  const tile = (item: any) => <figure key={item.id} className={`breed-art a-${item.status.toLowerCase()}`}>
    {item.status === "READY" && item.assetId ? <a href={`/api/assets/${item.assetId}`} target="_blank" rel="noreferrer"><img src={`/api/assets/${item.assetId}`} alt={artLabel(item.key)} loading="lazy" /></a> : <div className="breed-art-empty">{ART_STATUS[item.status]}</div>}
    <figcaption><span>{artLabel(item.key)}</span>{(item.status === "READY" || item.status === "FAILED") && <button type="button" className="breed-redo" disabled={working} onClick={() => onRedo(item)}>Redo</button>}</figcaption>
    {item.error && <p className="error small">{item.error}</p>}
  </figure>;
  return <section className="card breed-paper">
    <h3>Paper art</h3>
    <p className="muted small">{place ? "OpenAI draws a paper scene for the hook and for every line without a photo; lines with a photo get the photo in a paper frame with its caption and credit (no OpenAI cost). The videos use these pictures." : "OpenAI draws the breed as paper cut-outs (sitting, waving, side view, happy) and one paper prop for the first facts of each approved video. The videos use these pictures."}</p>
    {!status.images && <p className="error small">OpenAI images are not set up (OPENAI_API_KEY).</p>}
    {art.length > 0 && <div className="breed-art-grid">{[...poses, ...props].map(tile)}</div>}
    <button type="button" className={art.length ? "" : "primary"} disabled={working || !status.images} onClick={onMake}>{art.length ? "Add art for newly approved videos" : "Make paper art"}</button>
  </section>;
}

/** One video of an approved script: made from the paper art, the voice (made on the server) and recorded by the PC. */
function ScriptVideo({ clip, artReady, working, onMake }: Readonly<{ clip: any; artReady: boolean; working: boolean; onMake: () => void }>) {
  const active = clip && !["READY", "FAILED"].includes(clip.status);
  return <div className="breed-video">
    {clip && <p className={clip.status === "FAILED" ? "error small" : "muted small"}>Video: {CLIP_STATUS[clip.status]}{clip.status === "RENDERING" && clip.progressPercent !== undefined ? ` (${clip.progressPercent}%)` : ""}{clip.error ? ` · ${clip.error}` : ""}</p>}
    {clip?.status === "READY" && clip.outputAssetId && <>
      <video className="breed-player" controls preload="metadata" src={`/api/assets/${clip.outputAssetId}`} />
      <p className="small"><a href={`/api/breed-clips/${clip.id}/download`}>Download MP4</a>{clip.outputDurationMs ? <span className="muted"> · {(clip.outputDurationMs / 1000).toFixed(1)} s</span> : null}</p>
    </>}
    {!active && <button type="button" className={clip ? "" : "primary"} disabled={working || !artReady} onClick={onMake} title={artReady ? "" : "Make the paper art first"}>{clip ? "Make video again" : "Make video"}</button>}
  </div>;
}

/** A place line's photo: a small preview, its caption, and where it comes from with its licence. */
function LinePhoto({ photo, caption }: Readonly<{ photo: any; caption: string }>) {
  return <span className="breed-photo"><a href={photo.pageUrl} target="_blank" rel="noreferrer"><img src={photo.imageUrl} alt={caption} loading="lazy" /></a><span className="muted small">{caption} · {photo.author} · {photo.licence}</span></span>;
}

function ScriptCard({ script, index, byId, products, photos, working, onApprove, video }: Readonly<{ script: any; index: number; byId: Map<string, any>; products: readonly any[]; photos: Map<string, any>; working: boolean; onApprove: () => void; video?: ReactNode }>) {
  const product = products.find((entry) => entry.id === script.productId);
  return <section className={`card breed-script${script.approvedAt ? " approved" : ""}`}>
    <h3>Video {index + 1}: {script.angle} <span className="muted small">about {Math.round(script.seconds)} s · {script.words} words</span></h3>
    <ol>
      <li className="breed-hook"><b>Hook</b> {script.hook}</li>
      {script.beats.map((beat: any) => <li key={beat.text}>{beat.text}<span className="breed-cite">{beat.factIds.filter((id: string) => byId.has(id)).map((id: string) => <a key={id} href={`#fact-${id}`} title={byId.get(id).fact}>{id}</a>)}</span>{beat.photo && photos.has(beat.photo) && <LinePhoto photo={photos.get(beat.photo)} caption={beat.photoCaption} />}</li>)}
      <li className="breed-hook"><b>Ending</b> {script.ending}{product && <span className="breed-product"> → {product.name}</span>}</li>
    </ol>
    {script.dropped.length > 0 && <p className="muted small">Left out (fact not confirmed by two websites, or used in another video): {script.dropped.join(" · ")}</p>}
    {script.approvedAt ? <p className="breed-approved">Approved by {script.approvedBy} on {new Date(script.approvedAt).toLocaleString()}</p>
      : <button type="button" className="primary" disabled={working} onClick={onApprove}>Approve video {index + 1}</button>}
    {script.approvedAt && video}
  </section>;
}

type Papercut = Readonly<{ status: any; art: readonly any[]; clips: readonly any[]; onMakeArt: () => void; onRedoArt: (item: any) => void; onMakeVideo: (index: number) => void }>;
function FactSheet({ item, products, working, onApprove, onAgain, papercut }: Readonly<{ item: any; products: readonly any[]; working: boolean; onApprove: (index: number) => void; onAgain: () => void; papercut: Papercut }>) {
  const sheet = item.factSheet;
  const facts: any[] = sheet.facts;
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const anyApproved = sheet.scripts.some((script: any) => script.approvedAt);
  const place = item.species === "PLACE";
  const photos = new Map(((sheet.photos ?? []) as any[]).map((photo) => [photo.id, photo]));
  const posesReady = place ? papercut.art.some((art) => art.status === "READY") : ["pose:sit", "pose:wave", "pose:side", "pose:happy"].every((key) => papercut.art.some((art) => art.key === key && art.status === "READY"));
  const busy = (index: number) => papercut.art.some((art) => (art.key.startsWith(`prop:${index}:`) || art.key.startsWith(`photo:${index}:`)) && (art.status === "PENDING" || art.status === "RUNNING"));
  const again = () => { if (window.confirm(`Research ${item.breed} again? This is a new paid Claude run and replaces these facts and scripts${anyApproved ? ", including the approvals" : ""}.`)) onAgain(); };
  return <div className="breed-sheet">
    <div className="breed-scripts">{sheet.scripts.map((script: any, index: number) => <ScriptCard key={script.angle + index} script={script} index={index} byId={byId} products={products} photos={photos} working={working} onApprove={() => onApprove(index)}
      video={<ScriptVideo clip={papercut.clips.find((clip) => clip.scriptIndex === index)} artReady={posesReady && !busy(index)} working={working} onMake={() => papercut.onMakeVideo(index)} />} />)}</div>
    {sheet.skippedScripts.length > 0 && <p className="muted small">Not enough checked facts for: {sheet.skippedScripts.map((skipped: any) => `${skipped.angle} (${skipped.reason})`).join(" · ")}</p>}
    {anyApproved && <PaperArt art={papercut.art} status={papercut.status} working={working} place={place} onMake={papercut.onMakeArt} onRedo={papercut.onRedoArt} />}
    <div className="winner-actions"><button type="button" disabled={working} onClick={again}>Research again</button></div>
    <section className="card">
      <h3>Facts ({facts.filter((fact) => fact.status === "VERIFIED").length} checked of {facts.length}) · {sheet.sourcesSeen} pages found</h3>
      <div className="breed-facts">{[...facts].sort((a, b) => FACT_ORDER.indexOf(a.status) - FACT_ORDER.indexOf(b.status)).map((fact) => <article key={fact.id} id={`fact-${fact.id}`} className={`breed-fact f-${fact.status.toLowerCase()}`}>
        <header><span className="breed-id">{fact.id}</span><span>{TOPIC_LABEL[fact.topic] ?? fact.topic}</span><span className="breed-status">{FACT_LABEL[fact.status]}</span></header>
        <p>{fact.fact}</p>
        {fact.note && <p className="breed-note">{fact.note}</p>}
        <ul>{fact.sources.map((source: any) => <li key={source.url}><a href={source.url} target="_blank" rel="noreferrer" title={source.title}>{site(source.url)}</a> <span className="muted">{source.title}</span></li>)}</ul>
      </article>)}</div>
    </section>
  </div>;
}

function WeeklyPlan({ data, isOwner, working, onSave }: Readonly<{ data: any; isOwner: boolean; working: boolean; onSave: (schedule: { enabled: boolean; perWeek: number }) => void }>) {
  const schedule = data.schedule;
  const queued = (data.items as any[]).filter((item) => item.status === "QUEUED");
  const thisWeek = (data.items as any[]).filter((item) => item.scheduledWeek === data.week);
  return <div className="breed-plan">
    <h3>Weekly plan</h3>
    <p className="small">{schedule.enabled ? `On: ${plural(schedule.perWeek, "breed")} a week, 3 videos each.` : "Off: breeds are researched only when you click."}</p>
    <p className="muted small">{plural(queued.length, "breed")} on the list{queued[0] ? `. Next: ${queued[0].breed}` : ""}{queued.length && schedule.enabled ? ` (about ${Math.ceil(queued.length / schedule.perWeek)} weeks of videos)` : ""}.</p>
    {thisWeek.length > 0 && <p className="muted small">This week: {thisWeek.map((item) => item.breed).join(", ")}</p>}
    {isOwner && <div className="breed-plan-controls">
      <select value={schedule.perWeek} disabled={working} onChange={(event) => onSave({ enabled: schedule.enabled, perWeek: Number(event.target.value) })}>{[1, 2, 3].map((count) => <option key={count} value={count}>{plural(count, "breed")} a week</option>)}</select>
      <button type="button" className={schedule.enabled ? "" : "primary"} disabled={working || !data.claude} onClick={() => onSave({ enabled: !schedule.enabled, perWeek: schedule.perWeek })}>{schedule.enabled ? "Pause the plan" : "Start the plan"}</button>
    </div>}
  </div>;
}

const POST_STATUS: Record<string, string> = { SENDING: "Sending to Publisher…", SCHEDULED: "Scheduled", POSTED: "Posted", FAILED: "Failed" };
const vnTime = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Breed autopilot: no approvals or clicks; finished videos post Mon/Wed/Fri 19:00 (Vietnam); only failures are told (Telegram). */
function Autopilot({ items, isOwner, onChanged }: Readonly<{ items: readonly any[]; isOwner: boolean; onChanged: () => Promise<void> }>) {
  const [view, setView] = useState<any>();
  const [accounts, setAccounts] = useState<any[]>();
  const [page, setPage] = useState("");
  const [instagram, setInstagram] = useState("");
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(async () => {
    const next = await api("/api/breed-autopilot");
    setView(next);
    return next;
  }, []);
  useEffect(() => { void load().catch((reason) => setNote(reason instanceof Error ? reason.message : "Could not load the autopilot.")); }, [load]);
  useEffect(() => {
    if (!isOwner) return;
    void api("/api/publisher/accounts").then((list: any[]) => setAccounts(list)).catch(() => setAccounts([]));
  }, [isOwner]);
  useEffect(() => {
    if (!view || !accounts) return;
    const chosen = accounts.filter((account) => view.settings.accountIds.includes(account.id));
    setPage(chosen.find((account) => account.platform === "FACEBOOK_PAGE")?.id ?? "");
    setInstagram(chosen.find((account) => account.platform === "INSTAGRAM")?.id ?? "");
  }, [view, accounts]);
  if (!view) return note ? <p className="error small">{note}</p> : null;
  const on = view.settings.enabled;
  const save = async (enabled: boolean, done: string) => {
    setWorking(true); setNote("");
    try { await api("/api/breed-autopilot", "PUT", { enabled, accountIds: [page, instagram].filter(Boolean) }); await load(); await onChanged(); setNote(done); }
    catch (reason) { setNote(reason instanceof Error ? reason.message : "Could not save."); }
    finally { setWorking(false); }
  };
  const test = async () => {
    setWorking(true); setNote("");
    try { await api("/api/breed-autopilot/test-notice", "POST", {}); setNote("Test notice sent. Check Telegram."); }
    catch (reason) { setNote(reason instanceof Error ? reason.message : "Could not send."); }
    finally { setWorking(false); }
  };
  const breedName = (id: string) => items.find((item) => item.id === id)?.breed ?? "Breed";
  const upcoming = (view.posts as any[]).filter((post) => post.status !== "POSTED" || Date.now() - Date.parse(post.scheduledAt) < 7 * 86_400_000);
  const name = (id: string) => accounts?.find((account) => account.id === id)?.name ?? "";
  return <div className="breed-plan">
    <h3>Autopilot</h3>
    <p className="small">{on ? `On: each week's breed is researched, approved, drawn and made into 3 videos with no clicks. They post Mon, Wed and Fri at 19:00 (Vietnam)${view.settings.accountIds.length ? ` on ${view.settings.accountIds.map(name).filter(Boolean).join(" and ") || "the chosen accounts"}` : ""}, with the AI label.` : "Off: you approve the scripts and click each step."}</p>
    <p className="muted small">{view.telegram ? "Failures are sent to Telegram." : "Telegram is not set up: failures only show here (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)."} The PC render worker must be on to make the videos.</p>
    {isOwner && accounts && <div className="breed-plan-controls">
      <select value={page} disabled={working} onChange={(event) => setPage(event.target.value)} aria-label="Facebook Page"><option value="">Facebook Page…</option>{accounts.filter((account) => account.platform === "FACEBOOK_PAGE").map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select>
      <select value={instagram} disabled={working} onChange={(event) => setInstagram(event.target.value)} aria-label="Instagram account"><option value="">No Instagram</option>{accounts.filter((account) => account.platform === "INSTAGRAM").map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select>
      {on ? <>
        <button type="button" disabled={working || !page} onClick={() => void save(true, "Accounts saved.")}>Save accounts</button>
        <button type="button" disabled={working} onClick={() => void save(false, "Autopilot off. Videos already scheduled in Publisher still post; cancel them there if needed.")}>Turn off</button>
      </> : <button type="button" className="primary" disabled={working || !page} onClick={() => { if (window.confirm("Turn on the autopilot? Each week it researches the next breed, approves its scripts as written, pays for the pictures and voices, and posts the videos on the chosen accounts without asking you.")) void save(true, "Autopilot on. The weekly plan is on too."); }}>Turn on</button>}
      {view.telegram && <button type="button" disabled={working} onClick={() => void test()}>Send a test notice</button>}
    </div>}
    {note && <p className="muted small">{note}</p>}
    {upcoming.length > 0 && <ul className="breed-list">{upcoming.map((post: any) => <li key={post.clipId}><span className="small">{vnTime(post.scheduledAt)} · {breedName(post.breedVideoId)} · {POST_STATUS[post.status]}{post.error ? ` · ${post.error}` : ""}{(post.links ?? []).map((link: string, index: number) => <a key={link} href={link} target="_blank" rel="noreferrer"> link {index + 1}</a>)}</span></li>)}</ul>}
    {view.notices.length > 0 && <details><summary className="small">Notices ({view.notices.length})</summary><ul className="breed-list">{(view.notices as any[]).map((notice) => <li key={notice.key}><span className="small">{vnTime(notice.createdAt)}: {notice.message}</span></li>)}</ul></details>}
  </div>;
}

/** Breed fact videos: the Marketing Agent researches breeds from the list each week and writes three scripts a breed for the owner to approve. */
export function BreedVideosPage({ sidebar, products, isOwner }: Readonly<{ sidebar: ReactNode; products: readonly any[]; isOwner: boolean }>) {
  const [data, setData] = useState<any>();
  const [selected, setSelected] = useState("");
  const [species, setSpecies] = useState("DOG");
  const [breed, setBreed] = useState("");
  const [listText, setListText] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const load = useCallback(async () => setData(await api("/api/breed-videos")), []);
  useEffect(() => { void load().catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load breed videos.")); }, [load]);
  const items: any[] = data?.items ?? [];
  const art: any[] = data?.papercut?.art ?? [];
  const clips: any[] = data?.papercut?.clips ?? [];
  const busy = items.some((item) => item.status === "PENDING" || item.status === "RUNNING") || art.some((item) => item.status === "PENDING" || item.status === "RUNNING") || clips.some((clip) => !["READY", "FAILED"].includes(clip.status));
  useEffect(() => { if (!busy) return; const timer = window.setInterval(() => void load().catch(() => undefined), 8_000); return () => window.clearInterval(timer); }, [busy, load]);
  const run = async (work: () => Promise<any>, done?: (result: any) => string) => {
    setWorking(true); setError(""); setMessage("");
    try { const result = await work(); if (done) setMessage(done(result)); await load(); return result; }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Something went wrong."); return undefined; }
    finally { setWorking(false); }
  };
  const researched = items.filter((item) => item.status !== "QUEUED");
  const queued = items.filter((item) => item.status === "QUEUED");
  const current = items.find((item) => item.id === selected) ?? researched.at(-1) ?? items[0];
  const researchAgain = (id: string) => void run(() => api(`/api/breed-videos/${id}/research`, "POST", {}), () => "Queued. Research starts in a few seconds.");
  const addOne = () => void run(() => api("/api/breed-videos", "POST", { species, breed }), (result) => `${result.breed} added. Research takes a few minutes.`)
    .then((result) => { if (result) { setBreed(""); setSelected(result.id); } });
  const addList = () => void run(() => api("/api/breed-videos/list", "POST", { species, names: listText }), (result) =>
    `${plural(result.added, "breed")} added to the list.${result.existing.length ? ` Already there: ${result.existing.join(", ")}.` : ""}${result.invalid.length ? ` Not a breed name: ${result.invalid.join(", ")}.` : ""}`)
    .then((result) => { if (result) setListText(""); });
  const row = (item: any) => <li key={item.id}><button type="button" className={current?.id === item.id ? "nav-active" : ""} onClick={() => setSelected(item.id)}>
    <b>{item.breed}</b><span className={`breed-state s-${item.status.toLowerCase()}`}>{KIND_LABEL[item.species] ?? item.species} · {STATUS_LABEL[item.status]}{item.scheduledWeek ? ` · ${item.scheduledWeek}` : ""}</span></button></li>;

  return <main className="app-shell">{sidebar}<aside className="project-browser winner-library research-filters">
    <div className="project-browser-header"><h2>Breed videos</h2></div>
    <p className="muted small">The Marketing Agent searches the web for a breed, keeps only facts two websites agree on, and writes 3 short videos about it for you to approve.</p>
    {data && <WeeklyPlan data={data} isOwner={isOwner} working={working} onSave={(schedule) => void run(() => api("/api/breed-videos/schedule", "PUT", schedule), (result) => (result.enabled ? `Weekly plan on: ${plural(result.perWeek, "breed")} a week.` : "Weekly plan paused."))} />}
    {data && <Autopilot items={items} isOwner={isOwner} onChanged={load} />}
    {data && !data.claude && <p className="error small">Claude is not set up (ANTHROPIC_API_KEY).</p>}
    <label>Kind<select value={species} onChange={(event) => setSpecies(event.target.value)}><option value="DOG">Dog</option><option value="CAT">Cat</option><option value="PLACE">Place (history video)</option></select></label>
    <form className="breed-form" onSubmit={(event) => { event.preventDefault(); addOne(); }}>
      <label>{species === "PLACE" ? "One place, researched now" : "One breed, researched now"}<input value={breed} maxLength={80} placeholder={species === "PLACE" ? "Sở Dầu, Hải Phòng" : "French Bulldog"} onChange={(event) => setBreed(event.target.value)} /></label>
      <button type="submit" className="primary" disabled={working || !breed.trim() || !data?.claude}>Research now</button>
      <p className="muted small">One paid Claude run with web search (usually under $1).</p>
    </form>
    {species !== "PLACE" && <details className="breed-form"><summary>Add a list of breeds</summary>
      <label>One breed per line. They wait for the weekly plan; nothing is paid yet.<textarea rows={8} value={listText} onChange={(event) => setListText(event.target.value)} placeholder={"Beagle\nBorder Collie\nPug"} /></label>
      <button type="button" disabled={working || !listText.trim()} onClick={addList}>Add to the list</button>
    </details>}
    {researched.length > 0 && <><h4 className="breed-group">Researched</h4><ul className="breed-list">{researched.map(row)}</ul></>}
    {queued.length > 0 && <details className="breed-queue"><summary>On the list ({queued.length})</summary><ul className="breed-list">{queued.map(row)}</ul></details>}
  </aside><section className="workspace workspace-static winner-workspace"><div className="workspace-panel">
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="research-success" role="status">{message}</p>}
    {!data ? <p className="muted">Loading…</p> : !current ? <section className="card"><h2>No breeds yet</h2><p>Add your breed list on the left, then start the weekly plan. Or research one breed now, for example French Bulldog. You will see every fact with its sources before anything is made.</p></section>
      : <>
        <div className="breed-title"><h2>{current.breed}</h2><span className="muted small">{STATUS_LABEL[current.status]}{current.usage ? ` · ${usageText(current.usage)}` : ""}</span>
          {current.status !== "RUNNING" && <button type="button" className="link-danger" disabled={working} onClick={() => { if (window.confirm(`Remove ${current.breed}${current.factSheet ? " and its facts and scripts" : " from the list"}?`)) void run(() => api(`/api/breed-videos/${current.id}`, "DELETE")).then(() => setSelected("")); }}>Remove</button>}</div>
        {current.status === "QUEUED" && <section className="card"><p>Waiting on the list (number {queued.findIndex((item) => item.id === current.id) + 1}). The weekly plan will research it in its turn.</p>
          <button type="button" disabled={working || !data.claude} onClick={() => { if (window.confirm(`Research ${current.breed} now? This is one paid Claude run (usually under $1).`)) void run(() => api(`/api/breed-videos/${current.id}/start`, "POST", {}), () => "Research starts in a few seconds."); }}>Research now</button></section>}
        {(current.status === "PENDING" || current.status === "RUNNING") && <section className="card"><p>The Marketing Agent is searching the web and checking sources. This takes a few minutes; the page updates by itself.</p></section>}
        {current.status === "FAILED" && <section className="card"><p className="error">{current.error}</p><button type="button" disabled={working} onClick={() => { if (window.confirm(`Research ${current.breed} again? This is a new paid Claude run.`)) researchAgain(current.id); }}>Research again</button></section>}
        {current.factSheet && (current.status === "READY" || current.status === "APPROVED") && <FactSheet item={current} products={products} working={working}
          onApprove={(index) => void run(() => api(`/api/breed-videos/${current.id}/scripts/${index}/approve`, "POST", {}), () => `Video ${index + 1} approved.`)}
          onAgain={() => researchAgain(current.id)}
          papercut={{
            status: data.papercut ?? {}, art: art.filter((entry) => entry.breedVideoId === current.id), clips: clips.filter((clip) => clip.breedVideoId === current.id),
            onMakeArt: () => {
              const approved = current.factSheet.scripts.filter((script: any) => script.approvedAt).length;
              const made = art.filter((entry) => entry.breedVideoId === current.id).length;
              const count = Math.max(0, 4 + approved * 2 - made);
              if (window.confirm(`Make the paper art for ${current.breed}? About ${plural(count, "new image")} from OpenAI, ${IMAGE_COST} each. They are made one by one in a few minutes.`)) void run(() => api(`/api/breed-videos/${current.id}/art`, "POST", {}), () => "The paper art is being made. The page updates by itself.");
            },
            onRedoArt: (entry: any) => { if (window.confirm(`Draw "${artLabel(entry.key)}" again? One paid OpenAI image (${IMAGE_COST}).${entry.key === "pose:sit" ? " The other poses are drawn from this one: redo them too if they should match." : ""}`)) void run(() => api(`/api/breed-art/${entry.id}/redo`, "POST", {}), () => "Drawing it again."); },
            onMakeVideo: (index: number) => { if (window.confirm(`Make video ${index + 1}? The server makes the voice (a few cents with OpenAI), then the render PC records the video.`)) void run(() => api(`/api/breed-videos/${current.id}/scripts/${index}/video`, "POST", {}), () => `Video ${index + 1} is being made. The page updates by itself.`); }
          }} />}
      </>}
  </div></section></main>;
}
