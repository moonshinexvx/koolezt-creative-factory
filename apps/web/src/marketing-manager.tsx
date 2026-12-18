import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";

type Metrics = { spend: number; impressions: number; purchases: number; purchaseValue: number; roas?: number; cpa?: number; hookRate?: number; linkCtr?: number };
type Results = { ads: { adId: string; adName: string; status?: string; campaignName?: string; adsetName?: string }[]; lifetime?: Metrics; last7Days?: Metrics; currency?: string };
type Notes = { verdict: "RUN" | "MAYBE" | "SKIP"; score: number; angle: string; summary: string; checks: Record<string, string>; strengths: string[]; mustFix: string[]; shouldFix: string[] };
type Review = {
  id: string; status: "PENDING" | "RUNNING" | "READY" | "FAILED"; pickCount: number; videoIds: string[]; error?: string; createdAt: string;
  notes?: Record<string, Notes>; usage?: { costUsd: number; videosReviewed: number; videosReused: number };
  picks?: { summary: string; runFirst: { videoId: string; reason: string }[]; adSets: { name: string; idea: string; videoIds: string[] }[]; pause: { videoId: string; reason: string }[]; skip: { videoId: string; reason: string }[] };
};
type Picture = { kind: "PHOTO"; photoAssetId: string } | { kind: "AI_IMAGE"; prompt: string; assetId?: string; photoAssetId: string } | { kind: "CLIP"; assetId: string };
type Scene = { caption: string; voiceLine?: string; durationMs: number; motion?: string; focusX?: number; focusY?: number; picture?: Picture };
type Script = { hookText: string; voiceover: string; ctaText: string; hookPosition?: string; hookBand?: boolean; scenes: Scene[]; adCopy?: { primaryText: string; headline: string } };
type Fix = { reasons?: string[]; notes?: Notes; id: string; videoId: string; status: "PENDING" | "RUNNING" | "PROPOSED" | "APPLIED" | "DISCARDED" | "FAILED"; before: Script; after?: Script; changes?: string[]; byHand?: string[]; error?: string; usage?: { costUsd: number }; remakeWhenReady?: boolean; updatedAt: string };
type FactCheck = { id: string; status: "PENDING" | "RUNNING" | "READY" | "FAILED"; videoIds: string[]; result?: { summary: string; videos: { videoId: string; problems: string[]; fixId?: string; skipped?: string }[] }; usage?: { costUsd: number }; error?: string; createdAt: string };
type State = {
  factCheck?: FactCheck | null; factCheckCostUsd?: number;
  configured: { manager: boolean; results: boolean }; estimate: { videos: number; toReview: number; costUsd: number };
  reviews: Review[]; results: Record<string, Results>; titles?: Record<string, string>; statuses?: Record<string, string>; fixes?: Fix[]; sync?: { syncedAt: string; ok: boolean; error?: string; ads: number; videos: number };
};

const money = (value: number | undefined, currency = "USD") => value === undefined ? "–" : new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: value >= 100 ? 0 : 2 }).format(value);
const percent = (value: number | undefined) => value === undefined ? "–" : `${Math.round(value * 1000) / 10}%`;
const CHECK_LABEL: Record<string, string> = { hook: "Hook", product: "Product", message: "Message", watchability: "Watchability", risk: "Risk" };

/** One video's ad results in one line. */
function ResultsLine({ results }: Readonly<{ results?: Results }>) {
  if (!results?.lifetime) return <span className="muted">Not run as an ad yet</span>;
  const m = results.lifetime, c = results.currency;
  return <span className="mm-results">
    <b>{money(m.spend, c)}</b> spent · <b>{m.purchases}</b> sale{m.purchases === 1 ? "" : "s"} · ROAS <b>{m.roas ?? 0}</b>{m.cpa !== undefined && <> · CPA {money(m.cpa, c)}</>} · hook {percent(m.hookRate)}
    {results.last7Days && results.last7Days.spend > 0 && <span className="muted"> (last 7 days: {money(results.last7Days.spend, c)}, {results.last7Days.purchases} sales)</span>}
    <span className="muted"> · {results.ads.length} ad{results.ads.length === 1 ? "" : "s"}</span>
  </span>;
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
const MOTION: Record<string, string> = { ZOOM_IN: "slow zoom in", ZOOM_OUT: "slow zoom out", PAN_LEFT: "pan left", PAN_RIGHT: "pan right", PAN_UP: "pan up", PAN_DOWN: "pan down", DRIFT: "slow drift" };
const HOOK_AT: Record<string, string> = { TOP: "Top", MIDDLE: "Middle", BOTTOM: "Bottom" };
const samePicture = (a?: Picture, b?: Picture) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const point = (scene?: Scene) => `${Math.round((scene?.focusX ?? 0.5) * 100)}% across, ${Math.round((scene?.focusY ?? 0.5) * 100)}% down`;

/** A scene's picture: a thumbnail of what it shows, or the description of a new AI image still to be made. */
function PictureView({ picture }: Readonly<{ picture?: Picture }>) {
  if (!picture) return <span className="muted">(unknown)</span>;
  if (picture.kind === "CLIP") return <div className="mm-pic"><video src={`/api/assets/${picture.assetId}`} muted playsInline preload="metadata" /><span className="small">Uploaded clip</span></div>;
  if (picture.kind === "PHOTO") return <div className="mm-pic"><img src={`/api/assets/${picture.photoAssetId}`} alt="Product photo" /><span className="small">Product photo</span></div>;
  if (picture.assetId) return <div className="mm-pic"><img src={`/api/assets/${picture.assetId}`} alt="AI scene image" /><span className="small">AI scene image</span></div>;
  return <div className="mm-pic new"><img src={`/api/assets/${picture.photoAssetId}`} alt="Made from this product photo" /><span className="small"><b>New AI image</b> (paid, made after you approve) from this photo</span></div>;
}

/** One line of the before/after: the old text, and the new text the owner can still change. */
function Row({ label, before, after, onChange, max, long, changed }: Readonly<{ label: string; before: string; after: string; onChange: (value: string) => void; max: number; long?: boolean; changed: boolean }>) {
  return <div className={`mm-fix-row${changed ? " changed" : ""}`}>
    <div className="mm-fix-label">{label}</div>
    <div className="mm-fix-before">{before || <span className="muted">(empty)</span>}</div>
    <div className="mm-fix-after">{long
      ? <textarea value={after} maxLength={max} rows={Math.min(8, Math.max(2, Math.ceil(after.length / 70)))} onChange={(event) => onChange(event.target.value)} />
      : <input value={after} maxLength={max} onChange={(event) => onChange(event.target.value)} />}</div>
  </div>;
}

/** Claude's rewritten script next to the current one. Nothing changes until the owner approves. */
function FixPanel({ fix, working, onApply, onDiscard, planOnly }: Readonly<{ fix: Fix; working: boolean; onApply: (after: Script, remake: boolean) => void; onDiscard: () => void; planOnly?: boolean }>) {
  const [draft, setDraft] = useState<Script>(() => structuredClone(fix.after!));
  const [everything, setEverything] = useState(false);
  const before = fix.before;
  const show = (old: string | number | undefined, now: string | number | undefined) => everything || String(old ?? "") !== String(now ?? "");
  const set = (patch: Partial<Script>) => setDraft((current) => ({ ...current, ...patch }));
  const setScene = (index: number, patch: Partial<Script["scenes"][number]>) => setDraft((current) => ({ ...current, scenes: current.scenes.map((scene, i) => i === index ? { ...scene, ...patch } : scene) }));
  const total = (script: Script) => script.scenes.reduce((sum, scene) => sum + scene.durationMs, 0);
  const ad = draft.adCopy, oldAd = before.adCopy;
  const newImages = draft.scenes.filter((scene) => scene.picture?.kind === "AI_IMAGE" && !scene.picture.assetId).length;
  return <div className="mm-fix">
    <b>Suggested changes</b>
    {fix.changes && fix.changes.length > 0 && <ul className="small">{fix.changes.map((change) => <li key={change}>{change}</li>)}</ul>}
    {fix.byHand && fix.byHand.length > 0 && <div className="small mm-must"><b>Still to fix by hand:</b> {fix.byHand.join(" · ")}</div>}
    <div className="mm-fix-grid">
      <div className="mm-fix-row head"><div /><div>Now</div><div>Suggested (you can edit)</div></div>
      {show(before.hookText, draft.hookText) && <Row label="On-screen hook" before={before.hookText} after={draft.hookText} max={60} changed={before.hookText !== draft.hookText} onChange={(hookText) => set({ hookText })} />}
      {show(before.hookPosition ?? "TOP", draft.hookPosition ?? "TOP") || show(String(before.hookBand === true), String(draft.hookBand === true))
        ? <div className={`mm-fix-row${(before.hookPosition ?? "TOP") !== (draft.hookPosition ?? "TOP") || (before.hookBand === true) !== (draft.hookBand === true) ? " changed" : ""}`}>
          <div className="mm-fix-label">Hook look</div>
          <div className="mm-fix-before">{HOOK_AT[before.hookPosition ?? "TOP"]}{before.hookBand ? ", dark band" : ", outlined text"}</div>
          <div className="mm-fix-after"><select value={draft.hookPosition ?? "TOP"} onChange={(event) => set({ hookPosition: event.target.value === "TOP" ? undefined : event.target.value })}>{Object.entries(HOOK_AT).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
            <label className="check"><input type="checkbox" checked={draft.hookBand === true} onChange={(event) => set({ hookBand: event.target.checked || undefined })} /> Dark band</label></div>
        </div> : null}
      {show(before.voiceover, draft.voiceover) && <Row label="Voiceover" before={before.voiceover} after={draft.voiceover} max={900} long changed={before.voiceover !== draft.voiceover} onChange={(voiceover) => set({ voiceover })} />}
      {show(before.ctaText, draft.ctaText) && <Row label="Call to action" before={before.ctaText} after={draft.ctaText} max={40} changed={before.ctaText !== draft.ctaText} onChange={(ctaText) => set({ ctaText })} />}
      {draft.scenes.map((scene, index) => { const old = before.scenes[index]; return <div key={index} className="mm-fix-scene">
        {show(old?.caption, scene.caption) && <Row label={`Scene ${index + 1} caption`} before={old?.caption ?? ""} after={scene.caption} max={80} changed={old?.caption !== scene.caption} onChange={(caption) => setScene(index, { caption })} />}
        {show(old?.voiceLine, scene.voiceLine) && <Row label={`Scene ${index + 1} spoken line`} before={old?.voiceLine ?? ""} after={scene.voiceLine ?? ""} max={300} long changed={(old?.voiceLine ?? "") !== (scene.voiceLine ?? "")} onChange={(voiceLine) => setScene(index, { voiceLine })} />}
        {(everything || !samePicture(old?.picture, scene.picture)) && <div className={`mm-fix-row${!samePicture(old?.picture, scene.picture) ? " changed" : ""}`}>
          <div className="mm-fix-label">Scene {index + 1} picture</div>
          <div className="mm-fix-before"><PictureView picture={old?.picture} /></div>
          <div className="mm-fix-after"><PictureView picture={scene.picture} />
            {scene.picture?.kind === "AI_IMAGE" && !scene.picture.assetId && <textarea value={scene.picture.prompt} maxLength={1500} rows={3} onChange={(event) => setScene(index, { picture: { ...(scene.picture as Extract<Picture, { kind: "AI_IMAGE" }>), prompt: event.target.value } })} />}
            {!samePicture(old?.picture, scene.picture) && <button className="link" onClick={() => setScene(index, old?.picture ? { picture: old.picture } : {})}>Keep the current picture</button>}
          </div>
        </div>}
        {show(old?.motion, scene.motion) && <div className={`mm-fix-row${old?.motion !== scene.motion ? " changed" : ""}`}>
          <div className="mm-fix-label">Scene {index + 1} motion</div><div className="mm-fix-before">{MOTION[old?.motion ?? ""] ?? old?.motion}</div>
          <div className="mm-fix-after"><select value={scene.motion ?? old?.motion ?? "ZOOM_IN"} onChange={(event) => setScene(index, { motion: event.target.value })}>{Object.entries(MOTION).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
        </div>}
        {show(point(old), point(scene)) && <div className={`mm-fix-row${point(old) !== point(scene) ? " changed" : ""}`}>
          <div className="mm-fix-label">Scene {index + 1} zoom point</div><div className="mm-fix-before">{point(old)}</div>
          <div className="mm-fix-after">{point(scene)} {point(old) !== point(scene) && <button className="link" onClick={() => setScene(index, { focusX: old?.focusX, focusY: old?.focusY })}>Keep the current point</button>}</div>
        </div>}
        {show(old?.durationMs, scene.durationMs) && <div className={`mm-fix-row${old?.durationMs !== scene.durationMs ? " changed" : ""}`}>
          <div className="mm-fix-label">Scene {index + 1} length</div><div className="mm-fix-before">{old ? seconds(old.durationMs) : ""}</div>
          <div className="mm-fix-after"><input type="number" min={1} max={15} step={0.1} value={scene.durationMs / 1000} onChange={(event) => setScene(index, { durationMs: Math.round(Number(event.target.value) * 1000) })} /> seconds</div>
        </div>}
      </div>; })}
      {ad && show(oldAd?.primaryText, ad.primaryText) && <Row label="Ad primary text" before={oldAd?.primaryText ?? ""} after={ad.primaryText} max={2000} long changed={oldAd?.primaryText !== ad.primaryText} onChange={(primaryText) => set({ adCopy: { ...ad, primaryText } })} />}
      {ad && show(oldAd?.headline, ad.headline) && <Row label="Ad headline" before={oldAd?.headline ?? ""} after={ad.headline} max={255} changed={oldAd?.headline !== ad.headline} onChange={(headline) => set({ adCopy: { ...ad, headline } })} />}
    </div>
    <div className="small muted">Length: {seconds(total(before))} now, {seconds(total(draft))} suggested. <button className="link" onClick={() => setEverything(!everything)}>{everything ? "Show only the changes" : "Show the whole script"}</button></div>
    <div className="make-controls">
      <button className="primary" disabled={working} onClick={() => onApply(draft, true)}>{planOnly ? "Approve and make the video" : "Approve and remake the video"}</button>
      <button disabled={working} onClick={() => onApply(draft, false)}>Approve only (edit more first)</button>
      <button className="danger" disabled={working} onClick={onDiscard}>Discard</button>
    </div>
    {newImages > 0 && <p className="notice small">Approving makes {newImages} new AI image{newImages === 1 ? "" : "s"} first (paid, about a minute). With "{planOnly ? "Approve and make" : "Approve and remake"}", the video is made on its own once they are ready.</p>}
    {planOnly ? <p className="muted small">Approving changes the plan. "Approve only" leaves it for you to edit or to make later with the other plans.</p> : <p className="muted small">Remaking records a new voiceover and makes a new video file; photos, AI images and clips stay. Ads already running keep the old video: send the new one to Publisher for a new ad. Ask the Marketing Manager again afterwards to review the new video.</p>}
  </div>;
}

/**
 * The Marketing Manager for one product: asks Claude to review the finished videos and pick the ones to run first,
 * and shows the Meta results of the ads that already run them. It only recommends; nothing is posted.
 */
export function MarketingManager({ productId, productName, titles = {} }: Readonly<{ productId: string; productName?: string; titles?: Readonly<Record<string, string>> }>) {
  const [state, setState] = useState<State | undefined>();
  const [pickCount, setPickCount] = useState(5);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState<boolean | undefined>();
  const load = useCallback(() => api(`/api/marketing?productId=${productId}`).then(setState).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load the Marketing Manager.")), [productId]);
  useEffect(() => { void load(); }, [load]);
  // The product form asks a fact check after the facts change; show it here at once.
  useEffect(() => {
    const reload = (event: Event) => { if ((event as CustomEvent<string>).detail === productId) void load(); };
    window.addEventListener("kcf:fact-check", reload);
    return () => window.removeEventListener("kcf:fact-check", reload);
  }, [productId, load]);
  const latest = state?.reviews[0];
  const busy = latest?.status === "PENDING" || latest?.status === "RUNNING";
  const fixing = Boolean(state?.fixes?.some((fix) => fix.status === "PENDING" || fix.status === "RUNNING" || fix.remakeWhenReady)) || state?.factCheck?.status === "PENDING" || state?.factCheck?.status === "RUNNING";
  useEffect(() => {
    if (!busy && !fixing) return;
    const timer = window.setInterval(() => void load(), 6_000);
    return () => window.clearInterval(timer);
  }, [busy, fixing, load]);
  const run = async (action: () => Promise<unknown>, failure: string) => {
    setWorking(true); setError("");
    try { await action(); await load(); } catch (reason) { setError(reason instanceof Error ? reason.message : failure); } finally { setWorking(false); }
  };
  if (!state) return error ? <p className="error">{error}</p> : null;
  const title = (id: string) => state.titles?.[id] ?? titles[id] ?? "A video no longer in this list";
  const notes = latest?.notes ?? {};
  const verdict = (id: string) => notes[id] ? <span className={`mm-verdict ${notes[id]!.verdict.toLowerCase()}`}>{notes[id]!.verdict} · {notes[id]!.score}/10</span> : null;
  const estimate = state.estimate;
  const open = details ?? Boolean(state.fixes?.some((fix) => fix.status !== "DISCARDED"));
  const fixOf = (id: string) => state.fixes?.find((fix) => fix.videoId === id);
  const STATUS: Record<string, string> = { QUEUED: "waiting to be remade", RENDERING: "being remade", PLANNED: "approved, not remade yet: click Make video on its plan", FAILED: "the remake failed: see its plan" };
  const fixBox = (id: string, n: Notes) => {
    const fix = fixOf(id), status = state.statuses?.[id];
    // After an approved fix was remade, the new file can be reviewed and fixed again in one go.
    const remade = fix?.status === "APPLIED" && !fix.remakeWhenReady && status === "READY";
    const canAsk = state.configured.manager && (remade || n.mustFix.length > 0 || n.shouldFix.length > 0) && status !== "QUEUED" && status !== "RENDERING";
    const ask = <button className="compact" disabled={working} onClick={() => void run(() => api("/api/marketing/fixes", "POST", { videoId: id }), "Could not ask for a fix.")}>Fix this video (about $0.15)</button>;
    if (fix?.reasons?.length && (fix.status === "PENDING" || fix.status === "RUNNING" || fix.status === "PROPOSED")) return <p className="muted small">A fix from the fact check is waiting: see "Check against the product facts" above.</p>;
    if (fix?.status === "PENDING" || fix?.status === "RUNNING") return <p className="notice small">Claude is looking at the video and rewriting its plan… about a minute{fix.notes ? "" : " or two"}.</p>;
    if (fix?.status === "PROPOSED") return <>{fix.notes && <div className="small"><b>New review of this video:</b> <span className={`mm-verdict ${fix.notes.verdict.toLowerCase()}`}>{fix.notes.verdict} · {fix.notes.score}/10</span> {fix.notes.summary}{fix.notes.mustFix.length > 0 && <div className="mm-must"><b>Must fix:</b> {fix.notes.mustFix.join(" · ")}</div>}</div>}<FixPanel key={fix.id} fix={fix} working={working}
      onApply={(after, remake) => void run(() => api(`/api/marketing/fixes/${fix.id}/apply`, "POST", { after, remake }), "Could not apply the fix.")}
      onDiscard={() => void run(() => api(`/api/marketing/fixes/${fix.id}/discard`, "POST", {}), "Could not discard the fix.")} /></>;
    return <div className="small">
      {fix?.status === "APPLIED" && fix.remakeWhenReady && <span className="notice">Approved; making the new AI images, then the video is remade. </span>}
      {fix?.status === "APPLIED" && fix.error && <span className="error">{fix.error} </span>}
      {fix?.status === "APPLIED" && !fix.remakeWhenReady && <span className="mm-applied">Script fix approved {new Date(fix.updatedAt).toLocaleString()}{status && STATUS[status] ? ` · ${STATUS[status]}` : status === "READY" ? " · remade" : ""}. </span>}
      {fix?.status === "FAILED" && <span className="error">The script fix failed: {fix.error} </span>}
      {canAsk && fix?.status !== "APPLIED" && ask}
      {canAsk && remade && <button className="compact" disabled={working} onClick={() => void run(() => api("/api/marketing/fixes", "POST", { videoId: id }), "Could not ask for a fix.")}>Review the remade video and fix it (about $0.25)</button>}
    </div>;
  };

  return <section className="card marketing-manager">
    <h3>Marketing Manager{productName ? `: ${productName}` : ""}</h3>
    <p className="muted">Claude reviews every finished video (the first seconds, the product, the message, the risks and, once a video runs, its real Meta results) and picks the ones to run first, spread over different angles. It looks at all of this product's finished videos, from the product page and from every winner. It only recommends: nothing is posted or changed on Meta.</p>
    <div className="mm-sync small">
      {state.configured.results
        ? state.sync
          ? state.sync.ok ? <span>Ad results: <b>{state.sync.ads}</b> ads on <b>{state.sync.videos}</b> videos, updated {new Date(state.sync.syncedAt).toLocaleString()}.</span>
            : <span className="error">Ad results could not be updated: {state.sync.error}</span>
          : <span className="muted">Ad results have not been read yet (they update once a day).</span>
        : <span className="muted">Ad results are off: the server needs the Meta ads token and Publisher.</span>}
      {state.configured.results && <button className="compact" disabled={working} onClick={() => void run(() => api("/api/marketing/results/sync", "POST", {}), "Could not update the results.")}>Update results now</button>}
    </div>
    {state.configured.manager && <div className="mm-facts">
      <b>Check against the product facts</b>
      <p className="muted small">After you change the description or facts, Claude reads every plan and video of this product (words and each scene's picture description), compares them with the facts and the store photos, and writes a fix for each one that no longer matches. You approve each fix.</p>
      {(() => {
        const check = state.factCheck, fixOfId = (fixId?: string) => state.fixes?.find((fix) => fix.id === fixId);
        const asking = <button className="compact" disabled={working} onClick={() => void run(() => api("/api/marketing/fact-checks", "POST", { productId }), "Could not ask for the fact check.")}>Check plans and videos against the facts (about ${(state.factCheckCostUsd ?? 0.15).toFixed(2)}, plus about $0.15 for each fix)</button>;
        if (!check) return asking;
        if (check.status === "PENDING" || check.status === "RUNNING") return <p className="notice small">The Marketing Manager is checking {check.videoIds.length} plans and videos against the facts… about a minute. Fixes follow, one at a time.</p>;
        if (check.status === "FAILED") return <><p className="error small">The last fact check failed: {check.error}</p>{asking}</>;
        const found = check.result?.videos ?? [];
        return <>
          <p className="small"><b>Checked {new Date(check.createdAt).toLocaleString()}:</b> {check.result?.summary} {found.length === 0 && "Nothing to change."}</p>
          {found.map((item) => { const fix = fixOfId(item.fixId), status = state.statuses?.[item.videoId]; return <div key={item.videoId} className="mm-plan-review">
            <b>{title(item.videoId)}</b>{status && <span className="muted small"> · {status === "READY" ? "made" : status === "PLANNED" ? "plan" : status.toLowerCase()}</span>}
            <div className="small mm-must"><b>Does not match:</b> {item.problems.join(" · ")}</div>
            {item.skipped && <p className="muted small">No fix asked: {item.skipped}</p>}
            {fix && (fix.status === "PENDING" || fix.status === "RUNNING") && <p className="notice small">Writing the fix…</p>}
            {fix?.status === "PROPOSED" && fix.after && <FixPanel key={fix.id} fix={fix} working={working} planOnly={status !== "READY"}
              onApply={(after, remake) => void run(() => api(`/api/marketing/fixes/${fix.id}/apply`, "POST", { after, remake }), "Could not apply the fix.")}
              onDiscard={() => void run(() => api(`/api/marketing/fixes/${fix.id}/discard`, "POST", {}), "Could not discard the fix.")} />}
            {fix?.status === "APPLIED" && <p className="mm-applied small">Fix approved {new Date(fix.updatedAt).toLocaleString()}{fix.remakeWhenReady ? " · making the new AI images, then the video" : ""}</p>}
            {fix?.status === "DISCARDED" && <p className="muted small">Fix discarded.</p>}
            {fix?.status === "FAILED" && <p className="error small">The fix failed: {fix.error}</p>}
          </div>; })}
          {asking}
        </>;
      })()}
    </div>}
    {state.configured.manager ? <div className="make-controls mm-ask">
      <label>Videos to run first<select value={pickCount} onChange={(event) => setPickCount(Number(event.target.value))}>{[3, 4, 5, 6, 8, 10].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
      <button className="primary" disabled={working || busy || !estimate.videos} onClick={() => void run(() => api("/api/marketing/reviews", "POST", { productId, pickCount }), "Could not ask the Marketing Manager.")}>
        {busy ? "Reviewing…" : latest ? "Ask again" : "Ask the Marketing Manager"}</button>
      <span className="muted small">{estimate.videos ? `${estimate.videos} finished video${estimate.videos === 1 ? "" : "s"}; ${estimate.toReview ? `${estimate.toReview} new to review, about $${estimate.costUsd.toFixed(2)}` : `all reviewed before, about $${estimate.costUsd.toFixed(2)} to choose again`}.` : "No finished videos yet."}</span>
    </div> : <p className="muted">The Marketing Manager is off: the server needs ANTHROPIC_API_KEY.</p>}
    {error && <p className="error" role="alert">{error}</p>}

    {latest && busy && <p className="notice">Reviewing {Object.keys(notes).length} of {latest.videoIds.length} videos… It takes a few minutes; you can leave this page.</p>}
    {latest?.status === "FAILED" && <p className="error">The last review stopped: {latest.error} Videos it already reviewed are not paid for again.</p>}

    {latest?.status === "READY" && latest.picks && <div className="mm-report">
      <p className="mm-summary">{latest.picks.summary}</p>
      <h4>Run these first</h4>
      <ol className="mm-picks">{latest.picks.runFirst.map((pick) => <li key={pick.videoId}>
        <b>{title(pick.videoId)}</b> {verdict(pick.videoId)}<div>{pick.reason}</div><div className="small"><ResultsLine results={state.results[pick.videoId]} /></div>
      </li>)}</ol>
      {latest.picks.adSets.length > 0 && <><h4>Suggested ad sets</h4><div className="mm-adsets">{latest.picks.adSets.map((set) => <div key={set.name} className="mm-adset">
        <b>{set.name}</b><div className="muted small">{set.idea}</div><ul>{set.videoIds.map((id) => <li key={id}>{title(id)}</li>)}</ul>
      </div>)}</div></>}
      {latest.picks.pause.length > 0 && <><h4>Pause these ads</h4><ul>{latest.picks.pause.map((item) => <li key={item.videoId}><b>{title(item.videoId)}</b>: {item.reason}<div className="small"><ResultsLine results={state.results[item.videoId]} /></div></li>)}</ul></>}
      {latest.picks.skip.length > 0 && <><h4>Don't run</h4><ul>{latest.picks.skip.map((item) => <li key={item.videoId}><b>{title(item.videoId)}</b>: {item.reason}</li>)}</ul></>}
      <p className="muted small">Reviewed {new Date(latest.createdAt).toLocaleString()} · {latest.usage ? `${latest.usage.videosReviewed} new, ${latest.usage.videosReused} reused · cost $${latest.usage.costUsd.toFixed(2)}` : ""}</p>
    </div>}

    {latest && Object.keys(notes).length > 0 && <>
      <button className="compact" onClick={() => setDetails(!open)}>{open ? "Hide the notes on each video" : "Show the notes on each video (and fix them)"}</button>
      {open && <div className="mm-notes">{latest.videoIds.filter((id) => notes[id]).map((id) => { const n = notes[id]!; return <div key={id} className="mm-note">
        <div><b>{title(id)}</b> {verdict(id)} <span className="muted">· {n.angle}</span></div>
        <div>{n.summary}</div>
        <div className="mm-checks">{Object.entries(n.checks).map(([key, value]) => <span key={key} className={`mm-check ${value.toLowerCase()}`}>{CHECK_LABEL[key] ?? key}: {value}</span>)}</div>
        {n.strengths.length > 0 && <div className="small"><b>Strengths:</b> {n.strengths.join(" · ")}</div>}
        {n.mustFix.length > 0 && <div className="small mm-must"><b>Must fix:</b> {n.mustFix.join(" · ")}</div>}
        {n.shouldFix.length > 0 && <div className="small"><b>Should fix:</b> {n.shouldFix.join(" · ")}</div>}
        <div className="small"><ResultsLine results={state.results[id]} /></div>
        {fixBox(id, n)}
      </div>; })}</div>}
    </>}
  </section>;
}

const PLAN_STATUS: Record<string, string> = { QUEUED: "waiting to be made", RENDERING: "being made", READY: "made", PLANNED: "not made yet", FAILED: "making it failed" };

/**
 * The Marketing Manager before videos are made: reviews each written plan in a set (with this product's past ad results)
 * and suggests a fix the owner approves, edits or discards. Nothing is made or posted by itself.
 */
export function PlanReviews({ batchId, titles, statuses, onChanged }: Readonly<{ batchId: string; titles: Readonly<Record<string, string>>; statuses: Readonly<Record<string, string>>; onChanged: () => void }>) {
  const [state, setState] = useState<{ configured: boolean; plans: number; costUsd: number; fixes: Fix[] } | undefined>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => api(`/api/marketing/plan-reviews/${batchId}`).then(setState).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load the plan reviews.")), [batchId]);
  useEffect(() => { void load(); }, [load]);
  const waiting = Boolean(state?.fixes.some((fix) => fix.status === "PENDING" || fix.status === "RUNNING" || fix.remakeWhenReady));
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => void load(), 6_000);
    return () => window.clearInterval(timer);
  }, [waiting, load]);
  const run = async (action: () => Promise<unknown>, failure: string, changed = false) => {
    setWorking(true); setError("");
    try { await action(); await load(); if (changed) onChanged(); } catch (reason) { setError(reason instanceof Error ? reason.message : failure); } finally { setWorking(false); }
  };
  if (!state?.configured) return error ? <p className="error small">{error}</p> : null;
  const shown = state.fixes.filter((fix) => !fix.reasons?.length && fix.status !== "DISCARDED" && (fix.notes || fix.status === "PENDING" || fix.status === "RUNNING" || fix.status === "FAILED"));
  const running = state.fixes.filter((fix) => fix.status === "PENDING" || fix.status === "RUNNING").length;
  return <div className="mm-plans">
    <b>Marketing Manager · review before making</b>
    <p className="muted small">Claude reviews each written plan like a media buyer (hook, product, message, pacing, claims), using this product's past ad results, and suggests a fix for you to approve, edit or discard. Nothing is made until you say so.</p>
    {state.plans > 0 && <button className="compact" disabled={working} onClick={() => void run(() => api(`/api/marketing/plan-reviews/${batchId}`, "POST", {}), "Could not ask for the reviews.")}>
      Review {state.plans} plan{state.plans === 1 ? "" : "s"} (about ${state.costUsd.toFixed(2)})</button>}
    {running > 0 && <p className="notice small">Reviewing {running} plan{running === 1 ? "" : "s"}, one at a time (about a minute each). This box refreshes by itself.</p>}
    {error && <p className="error small">{error}</p>}
    {shown.map((fix) => {
      const n = fix.notes, title = titles[fix.videoId] ?? "A plan", status = statuses[fix.videoId];
      return <div key={fix.id} className="mm-plan-review">
        <div><b>{title}</b>{n && <span className={`mm-verdict ${n.verdict.toLowerCase()}`}>{n.verdict === "RUN" ? "MAKE" : n.verdict === "SKIP" ? "SKIP" : "FIX FIRST"} · {n.score}/10</span>}
          {status && fix.status === "APPLIED" ? <span className="muted small"> · {PLAN_STATUS[status] ?? status}</span> : null}</div>
        {(fix.status === "PENDING" || fix.status === "RUNNING") && <p className="muted small">{fix.status === "RUNNING" ? "Reviewing now…" : "Waiting its turn…"}</p>}
        {n && <p className="small">{n.summary}</p>}
        {n && n.mustFix.length > 0 && <div className="small mm-must"><b>Must fix:</b> {n.mustFix.join(" · ")}</div>}
        {n && n.shouldFix.length > 0 && fix.status === "PROPOSED" && <div className="small muted"><b>Could be better:</b> {n.shouldFix.join(" · ")}</div>}
        {fix.status === "FAILED" && <p className="error small">The review failed: {fix.error}</p>}
        {fix.status === "PROPOSED" && fix.after && <FixPanel key={fix.id} fix={fix} working={working} planOnly
          onApply={(after, make) => void run(() => api(`/api/marketing/fixes/${fix.id}/apply`, "POST", { after, remake: make }), "Could not apply the fix.", true)}
          onDiscard={() => void run(() => api(`/api/marketing/fixes/${fix.id}/discard`, "POST", {}), "Could not discard the fix.")} />}
        {fix.status === "APPLIED" && <p className="mm-applied small">Fix approved {new Date(fix.updatedAt).toLocaleString()}{fix.remakeWhenReady ? " · making the new AI images, then the video" : ""}{fix.error ? ` · ${fix.error}` : ""}</p>}
      </div>;
    })}
  </div>;
}
