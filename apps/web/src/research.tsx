import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "./api.js";
import "./research.css";

type Sort = "STRENGTH" | "NEWEST" | "LONGEST";
const NICHE_TONES = ["#1d4f86", "#7a3d8c", "#1f5f3a", "#8a4b12", "#7a1f3d", "#245b6b"];
const toneOf = (niche: string) => NICHE_TONES[[...niche].reduce((sum, char) => sum + char.charCodeAt(0), 0) % NICHE_TONES.length];
const monthsLabel = (months?: number) => (months === undefined ? "Run time unknown" : months >= 1 ? `Running ${Math.round(months)} month${Math.round(months) === 1 ? "" : "s"}` : "Running under a month");

function CopyText({ text, label = "Copy" }: Readonly<{ text: string; label?: string }>) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className="copy-small" onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); })}>{copied ? "Copied" : label}</button>;
}

function Notes({ ad, products, working, onUseIdea }: Readonly<{ ad: any; products: readonly any[]; working: boolean; onUseIdea: (productId: string) => void }>) {
  const notes = ad.analysis;
  const product = products.find((item) => item.id === notes.productId);
  return <div className="research-notes">
    <section><h5>Why it works</h5><ul>{notes.whyItWorks.map((reason: string) => <li key={reason}>{reason}</li>)}</ul>
      <dl><dt>Hook</dt><dd>{notes.hook}</dd><dt>Angle</dt><dd>{notes.angle}</dd><dt>Emotion</dt><dd>{notes.emotion}</dd><dt>Audience</dt><dd>{notes.audience}</dd></dl></section>
    <section><h5>Idea for {product ? product.name : "our products"}</h5><p>{notes.productIdea}</p>
      {product && <button type="button" disabled={working} title={`Replaces the "Focus for new ads" of ${product.name}`} onClick={() => { if (!product.creativeNotes || window.confirm(`Replace the current "Focus for new ads" of ${product.name}?\n\n${product.creativeNotes}`)) onUseIdea(product.id); }}>Use as focus for {product.name}</button>}</section>
    <section><h5>Hook lines</h5><ol>{notes.hookLines.map((line: string) => <li key={line}><span>{line}</span><CopyText text={line} /></li>)}</ol></section>
    <section><h5>Ad copy <CopyText text={`${notes.primaryText}\n\nHeadline: ${notes.headline}`} label="Copy all" /></h5><p className="research-copy">{notes.primaryText}</p><p><b>Headline:</b> {notes.headline}</p></section>
    <p className="research-watch"><b>Watch out:</b> {notes.watchOut}</p>
  </div>;
}

function AdCard({ ad, products, working, onAnalyze, onUseIdea }: Readonly<{ ad: any; products: readonly any[]; working: boolean; onAnalyze: () => void; onUseIdea: (productId: string) => void }>) {
  const [open, setOpen] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const strength = ad.strength;
  const landing = ad.landingPage ? (/^https?:\/\//i.test(ad.landingPage) ? ad.landingPage : `https://${ad.landingPage}`) : "";
  return <article className={`research-card${open ? " open" : ""}`}>
    <div className="research-visual" style={{ background: toneOf(ad.niche || "ad") }}>
      {ad.imageUrl && !imageFailed ? <img src={ad.imageUrl} alt={ad.product || ad.advertiser} loading="lazy" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} />
        : <blockquote>{ad.headline || ad.hook || ad.product}</blockquote>}
      <span className={`research-strength s-${strength.label.replace(/\s+/g, "-").toLowerCase()}`}>{strength.label} · {strength.score}</span>
    </div>
    <div className="research-body">
      <div className="chips"><span>{ad.niche || "Other"}</span><span>{monthsLabel(strength.monthsRunning)}</span>{ad.adCopies > 1 && <span>{ad.adCopies}+ copies</span>}<span>{ad.videoLength || "Format unknown"}</span></div>
      <h4>{ad.advertiser}</h4>
      <p className="muted small">{ad.product}{ad.runningSince ? ` · since ${new Date(ad.runningSince).toLocaleDateString(undefined, { month: "short", year: "numeric" })}` : ""} · {ad.week}</p>
      {ad.headline && <p className="research-headline">{ad.headline}</p>}
      {ad.mainText && <p className="research-text">{ad.mainText}</p>}
      <div className="winner-actions">
        <a className="research-link" href={ad.adLink} target="_blank" rel="noreferrer">Open in Ad Library</a>
        {landing && <a className="research-link" href={landing} target="_blank" rel="noreferrer">Landing page</a>}
        {ad.analysisStatus === "DONE" && <button type="button" className="primary" onClick={() => setOpen(!open)}>{open ? "Hide marketing help" : "Marketing help"}</button>}
      </div>
      {ad.analysisStatus === "PENDING" && <p className="muted small">Waiting for Claude's notes…</p>}
      {ad.analysisStatus === "RUNNING" && <p className="muted small">Claude is writing the notes…</p>}
      {ad.analysisStatus === "FAILED" && <p className="error small">Notes failed: {ad.analysisError} <button type="button" disabled={working} onClick={onAnalyze}>Analyze again</button></p>}
      {open && ad.analysis && <Notes ad={ad} products={products} working={working} onUseIdea={onUseIdea} />}
    </div>
  </article>;
}

/** Winning US ads that Muse finds weekly in the Meta Ad Library, with Claude's marketing help for our products. */
export function AdResearchPage({ sidebar, products, onProductsChanged }: Readonly<{ sidebar: ReactNode; products: readonly any[]; onProductsChanged: () => Promise<void> }>) {
  const [data, setData] = useState<any>();
  const [niche, setNiche] = useState("");
  const [week, setWeek] = useState("");
  const [sort, setSort] = useState<Sort>("STRENGTH");
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => setData(await api("/api/ad-research")), []);
  useEffect(() => { void load().catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load Ad Research.")); }, [load]);
  const busy = (data?.ads ?? []).some((ad: any) => ad.analysisStatus === "PENDING" || ad.analysisStatus === "RUNNING");
  useEffect(() => { if (!busy) return; const timer = window.setInterval(() => void load().catch(() => undefined), 10_000); return () => window.clearInterval(timer); }, [busy, load]);
  const run = async (work: () => Promise<unknown>, done?: (result: any) => string) => {
    setWorking(true); setError(""); setMessage("");
    try { const result = await work(); if (done) setMessage(done(result)); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Something went wrong."); }
    finally { setWorking(false); }
  };
  const ads: any[] = data?.ads ?? [];
  const niches = useMemo(() => [...new Set(ads.map((ad) => ad.niche || "Other"))].sort(), [ads]);
  const weeks = useMemo(() => [...new Set(ads.map((ad) => ad.week))], [ads]);
  const shown = ads.filter((ad) => (!niche || (ad.niche || "Other") === niche) && (!week || ad.week === week)).sort((a, b) =>
    sort === "STRENGTH" ? b.strength.score - a.strength.score : sort === "LONGEST" ? (b.strength.monthsRunning ?? 0) - (a.strength.monthsRunning ?? 0) : String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)));

  return <main className="app-shell">{sidebar}<aside className="project-browser winner-library research-filters">
    <div className="project-browser-header"><h2>Ad Research</h2></div>
    <p className="muted small">Winning US ads Muse finds each week in the Meta Ad Library. An ad that runs for months is making money; more copies means it is being scaled.</p>
    <button type="button" className="primary" disabled={working || !data?.sheet} onClick={() => void run(() => api("/api/ad-research/sync", "POST", {}), (result) => `Read ${result.tabs} tab${result.tabs === 1 ? "" : "s"}: ${result.added} new ad${result.added === 1 ? "" : "s"}, ${result.updated} updated.${result.added ? " Pictures and Claude's notes follow in a few minutes." : ""}`)}>{working ? "Working…" : "Check the sheet now"}</button>
    <label>Niche<select value={niche} onChange={(event) => setNiche(event.target.value)}><option value="">All niches</option>{niches.map((item) => <option key={item}>{item}</option>)}</select></label>
    <label>Week<select value={week} onChange={(event) => setWeek(event.target.value)}><option value="">All weeks</option>{weeks.map((item) => <option key={item}>{item}</option>)}</select></label>
    <label>Sort<select value={sort} onChange={(event) => setSort(event.target.value as Sort)}><option value="STRENGTH">Strongest first</option><option value="LONGEST">Longest running</option><option value="NEWEST">Newest found</option></select></label>
    <p className="muted small">{shown.length} of {ads.length} ads{busy ? " · Claude is writing notes" : ""}</p>
    {data && !data.sheet && <p className="error small">The sheet is not connected yet (AD_RESEARCH_SHEET_ID and the Google key in the server settings).</p>}
    {data && !data.claude && <p className="error small">Claude is not set up, so no marketing notes are written.</p>}
    {data?.sheetEmail && <p className="muted small">Share the sheet with {data.sheetEmail} (Viewer).</p>}
  </aside><section className="workspace workspace-static winner-workspace"><div className="workspace-panel">
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="research-success" role="status">{message}</p>}
    {!data ? <p className="muted">Loading…</p> : ads.length === 0 ? <section className="card"><h2>No researched ads yet</h2><p>When Muse has filled this week's tab, click "Check the sheet now". The sheet is also read automatically every few hours.</p></section>
      : <div className="research-grid">{shown.map((ad) => <AdCard key={ad.id} ad={ad} products={products} working={working}
        onAnalyze={() => void run(() => api(`/api/ad-research/${ad.id}/analyze`, "POST", {}), () => "Claude will write the notes again in a minute.")}
        onUseIdea={(productId) => void run(async () => { await api(`/api/ad-research/${ad.id}/use-idea`, "POST", { productId }); await onProductsChanged(); }, () => "Saved as the product's focus. New briefs and scripts for it will follow this idea.")} />)}</div>}
  </div></section></main>;
}
