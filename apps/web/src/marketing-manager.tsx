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
type State = {
  configured: { manager: boolean; results: boolean }; estimate: { videos: number; toReview: number; costUsd: number };
  reviews: Review[]; results: Record<string, Results>; titles?: Record<string, string>; sync?: { syncedAt: string; ok: boolean; error?: string; ads: number; videos: number };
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

/**
 * The Marketing Manager for one product: asks Claude to review the finished videos and pick the ones to run first,
 * and shows the Meta results of the ads that already run them. It only recommends; nothing is posted.
 */
export function MarketingManager({ productId, productName, titles = {} }: Readonly<{ productId: string; productName?: string; titles?: Readonly<Record<string, string>> }>) {
  const [state, setState] = useState<State | undefined>();
  const [pickCount, setPickCount] = useState(5);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState(false);
  const load = useCallback(() => api(`/api/marketing?productId=${productId}`).then(setState).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load the Marketing Manager.")), [productId]);
  useEffect(() => { void load(); }, [load]);
  const latest = state?.reviews[0];
  const busy = latest?.status === "PENDING" || latest?.status === "RUNNING";
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => void load(), 6_000);
    return () => window.clearInterval(timer);
  }, [busy, load]);
  const run = async (action: () => Promise<unknown>, failure: string) => {
    setWorking(true); setError("");
    try { await action(); await load(); } catch (reason) { setError(reason instanceof Error ? reason.message : failure); } finally { setWorking(false); }
  };
  if (!state) return error ? <p className="error">{error}</p> : null;
  const title = (id: string) => state.titles?.[id] ?? titles[id] ?? "A video no longer in this list";
  const notes = latest?.notes ?? {};
  const verdict = (id: string) => notes[id] ? <span className={`mm-verdict ${notes[id]!.verdict.toLowerCase()}`}>{notes[id]!.verdict} · {notes[id]!.score}/10</span> : null;
  const estimate = state.estimate;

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
      <button className="compact" onClick={() => setDetails(!details)}>{details ? "Hide the notes on each video" : "Show the notes on each video"}</button>
      {details && <div className="mm-notes">{latest.videoIds.filter((id) => notes[id]).map((id) => { const n = notes[id]!; return <div key={id} className="mm-note">
        <div><b>{title(id)}</b> {verdict(id)} <span className="muted">· {n.angle}</span></div>
        <div>{n.summary}</div>
        <div className="mm-checks">{Object.entries(n.checks).map(([key, value]) => <span key={key} className={`mm-check ${value.toLowerCase()}`}>{CHECK_LABEL[key] ?? key}: {value}</span>)}</div>
        {n.strengths.length > 0 && <div className="small"><b>Strengths:</b> {n.strengths.join(" · ")}</div>}
        {n.mustFix.length > 0 && <div className="small mm-must"><b>Must fix:</b> {n.mustFix.join(" · ")}</div>}
        {n.shouldFix.length > 0 && <div className="small"><b>Should fix:</b> {n.shouldFix.join(" · ")}</div>}
        <div className="small"><ResultsLine results={state.results[id]} /></div>
      </div>; })}</div>}
    </>}
  </section>;
}
