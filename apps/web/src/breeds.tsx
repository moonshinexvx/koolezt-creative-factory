import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "./api.js";
import "./breeds.css";

const TOPIC_LABEL: Record<string, string> = { ORIGIN: "Origin", HISTORY: "History", SIZE: "Size", LIFESPAN: "Lifespan", COAT: "Coat", TEMPERAMENT: "Temperament", CARE: "Care", HEALTH: "Health", FUN_FACT: "Fun fact" };
const STATUS_LABEL: Record<string, string> = { PENDING: "Waiting", RUNNING: "Researching…", READY: "Ready to review", FAILED: "Failed", APPROVED: "Approved" };
const FACT_LABEL: Record<string, string> = { VERIFIED: "Checked: 2+ websites agree", ONE_SOURCE: "Only one source", CONFLICT: "Sources disagree" };
const FACT_ORDER = ["VERIFIED", "CONFLICT", "ONE_SOURCE"];
// Claude list prices per million tokens (input, output, cache read); web searches are billed on top.
const PRICES: Record<string, readonly [number, number, number]> = { "claude-opus-5-5": [4, 20, 0.2], "claude-sonnet-5-5": [2, 10, 0.1] };
const site = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

export function usageText(usage: any): string {
  if (!usage) return "";
  const price = PRICES[usage.model];
  const dollars = price ? (usage.inputTokens * price[0] + usage.outputTokens * price[1] + usage.cacheReadTokens * price[2]) / 1_000_000 : undefined;
  const claude = dollars !== undefined ? `Claude ≈ $${dollars.toFixed(2)}` : `${usage.inputTokens + usage.outputTokens} tokens`;
  return `${claude} · ${usage.webSearches} web search${usage.webSearches === 1 ? "" : "es"} · ${usage.webFetches} page${usage.webFetches === 1 ? "" : "s"} read`;
}

function FactSheet({ item, products, working, onApprove, onAgain }: Readonly<{ item: any; products: readonly any[]; working: boolean; onApprove: () => void; onAgain: () => void }>) {
  const sheet = item.factSheet;
  const facts: any[] = sheet.facts;
  const known = new Set(facts.map((fact) => fact.id));
  const product = products.find((entry) => entry.id === sheet.script.productId);
  const again = () => { if (window.confirm(`Research ${item.breed} again? This is a new paid Claude run and replaces this fact sheet${item.status === "APPROVED" ? " and its approval" : ""}.`)) onAgain(); };
  return <div className="breed-sheet">
    <section className="card breed-script">
      <h3>Script · about {Math.round(sheet.script.seconds)} s ({sheet.script.words} words)</h3>
      <ol>
        <li className="breed-hook"><b>Hook</b> {sheet.script.hook}</li>
        {sheet.script.beats.map((beat: any) => <li key={beat.text}>{beat.text}<span className="breed-cite">{beat.factIds.filter((id: string) => known.has(id)).map((id: string) => <a key={id} href={`#fact-${id}`}>{id}</a>)}</span></li>)}
        <li className="breed-hook"><b>Ending</b> {sheet.script.ending}{product && <span className="breed-product"> → {product.name}</span>}</li>
      </ol>
      {sheet.droppedBeats.length > 0 && <p className="muted small">Left out because the fact was not confirmed by two websites: {sheet.droppedBeats.join(" · ")}</p>}
      {item.status === "APPROVED" && <p className="research-success">Approved by {item.approvedBy} on {new Date(item.approvedAt).toLocaleString()}. Next: the Creator Agent makes the papercut video (coming in the next step).</p>}
      <div className="winner-actions">
        {item.status === "READY" && <button type="button" className="primary" disabled={working} onClick={onApprove}>Approve facts and script</button>}
        <button type="button" disabled={working} onClick={again}>Research again</button>
      </div>
    </section>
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

/** Breed fact videos: the Marketing Agent researches a breed and writes a script; the owner checks and approves it. */
export function BreedVideosPage({ sidebar, products }: Readonly<{ sidebar: ReactNode; products: readonly any[] }>) {
  const [data, setData] = useState<any>();
  const [selected, setSelected] = useState("");
  const [species, setSpecies] = useState("DOG");
  const [breed, setBreed] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const load = useCallback(async () => setData(await api("/api/breed-videos")), []);
  useEffect(() => { void load().catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load breed videos.")); }, [load]);
  const items: any[] = data?.items ?? [];
  const busy = items.some((item) => item.status === "PENDING" || item.status === "RUNNING");
  useEffect(() => { if (!busy) return; const timer = window.setInterval(() => void load().catch(() => undefined), 8_000); return () => window.clearInterval(timer); }, [busy, load]);
  const run = async (work: () => Promise<any>, done?: (result: any) => string) => {
    setWorking(true); setError(""); setMessage("");
    try { const result = await work(); if (done) setMessage(done(result)); await load(); return result; }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Something went wrong."); return undefined; }
    finally { setWorking(false); }
  };
  const current = items.find((item) => item.id === selected) ?? items[0];
  const researchAgain = (id: string) => void run(() => api(`/api/breed-videos/${id}/research`, "POST", {}), () => "Queued. Research starts in a few seconds.");
  const add = () => void run(() => api("/api/breed-videos", "POST", { species, breed }), (result) => `${result.breed} added. Research takes a few minutes.`)
    .then((result) => { if (result) { setBreed(""); setSelected(result.id); } });

  return <main className="app-shell">{sidebar}<aside className="project-browser winner-library research-filters">
    <div className="project-browser-header"><h2>Breed videos</h2></div>
    <p className="muted small">The Marketing Agent searches the web for one breed, keeps only facts two websites agree on, and writes a 15-second script for you to approve.</p>
    <form className="breed-form" onSubmit={(event) => { event.preventDefault(); add(); }}>
      <label>Animal<select value={species} onChange={(event) => setSpecies(event.target.value)}><option value="DOG">Dog</option><option value="CAT">Cat</option></select></label>
      <label>Breed<input value={breed} maxLength={80} placeholder="French Bulldog" onChange={(event) => setBreed(event.target.value)} /></label>
      <button type="submit" className="primary" disabled={working || !breed.trim() || !data?.claude}>Research this breed</button>
      <p className="muted small">One paid Claude run with web search (usually under $1).</p>
    </form>
    {data && !data.claude && <p className="error small">Claude is not set up (ANTHROPIC_API_KEY).</p>}
    <ul className="breed-list">{items.map((item) => <li key={item.id}><button type="button" className={current?.id === item.id ? "nav-active" : ""} onClick={() => setSelected(item.id)}>
      <b>{item.breed}</b><span className={`breed-state s-${item.status.toLowerCase()}`}>{item.species === "DOG" ? "Dog" : "Cat"} · {STATUS_LABEL[item.status]}</span></button></li>)}</ul>
  </aside><section className="workspace workspace-static winner-workspace"><div className="workspace-panel">
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="research-success" role="status">{message}</p>}
    {!data ? <p className="muted">Loading…</p> : !current ? <section className="card"><h2>No breeds yet</h2><p>Add a breed on the left, for example French Bulldog. You will see every fact with its sources before anything is made.</p></section>
      : <>
        <div className="breed-title"><h2>{current.breed}</h2><span className="muted small">{STATUS_LABEL[current.status]}{current.usage ? ` · ${usageText(current.usage)}` : ""}</span>
          {current.status !== "RUNNING" && <button type="button" className="link-danger" disabled={working} onClick={() => { if (window.confirm(`Remove ${current.breed} and its fact sheet?`)) void run(() => api(`/api/breed-videos/${current.id}`, "DELETE")).then(() => setSelected("")); }}>Remove</button>}</div>
        {(current.status === "PENDING" || current.status === "RUNNING") && <section className="card"><p>The Marketing Agent is searching the web and checking sources. This takes a few minutes; the page updates by itself.</p></section>}
        {current.status === "FAILED" && <section className="card"><p className="error">{current.error}</p><button type="button" disabled={working} onClick={() => { if (window.confirm(`Research ${current.breed} again? This is a new paid Claude run.`)) researchAgain(current.id); }}>Research again</button></section>}
        {current.factSheet && (current.status === "READY" || current.status === "APPROVED") && <FactSheet item={current} products={products} working={working}
          onApprove={() => void run(() => api(`/api/breed-videos/${current.id}/approve`, "POST", {}), () => "Approved.")}
          onAgain={() => researchAgain(current.id)} />}
      </>}
  </div></section></main>;
}
