import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "./api.js";
import "./breeds.css";

const TOPIC_LABEL: Record<string, string> = { ORIGIN: "Origin", HISTORY: "History", SIZE: "Size", LIFESPAN: "Lifespan", COAT: "Coat", TEMPERAMENT: "Temperament", CARE: "Care", HEALTH: "Health", FUN_FACT: "Fun fact" };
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

function ScriptCard({ script, index, byId, products, working, onApprove }: Readonly<{ script: any; index: number; byId: Map<string, any>; products: readonly any[]; working: boolean; onApprove: () => void }>) {
  const product = products.find((entry) => entry.id === script.productId);
  return <section className={`card breed-script${script.approvedAt ? " approved" : ""}`}>
    <h3>Video {index + 1}: {script.angle} <span className="muted small">about {Math.round(script.seconds)} s · {script.words} words</span></h3>
    <ol>
      <li className="breed-hook"><b>Hook</b> {script.hook}</li>
      {script.beats.map((beat: any) => <li key={beat.text}>{beat.text}<span className="breed-cite">{beat.factIds.filter((id: string) => byId.has(id)).map((id: string) => <a key={id} href={`#fact-${id}`} title={byId.get(id).fact}>{id}</a>)}</span></li>)}
      <li className="breed-hook"><b>Ending</b> {script.ending}{product && <span className="breed-product"> → {product.name}</span>}</li>
    </ol>
    {script.dropped.length > 0 && <p className="muted small">Left out (fact not confirmed by two websites, or used in another video): {script.dropped.join(" · ")}</p>}
    {script.approvedAt ? <p className="breed-approved">Approved by {script.approvedBy} on {new Date(script.approvedAt).toLocaleString()}</p>
      : <button type="button" className="primary" disabled={working} onClick={onApprove}>Approve video {index + 1}</button>}
  </section>;
}

function FactSheet({ item, products, working, onApprove, onAgain }: Readonly<{ item: any; products: readonly any[]; working: boolean; onApprove: (index: number) => void; onAgain: () => void }>) {
  const sheet = item.factSheet;
  const facts: any[] = sheet.facts;
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const anyApproved = sheet.scripts.some((script: any) => script.approvedAt);
  const again = () => { if (window.confirm(`Research ${item.breed} again? This is a new paid Claude run and replaces these facts and scripts${anyApproved ? ", including the approvals" : ""}.`)) onAgain(); };
  return <div className="breed-sheet">
    <div className="breed-scripts">{sheet.scripts.map((script: any, index: number) => <ScriptCard key={script.angle + index} script={script} index={index} byId={byId} products={products} working={working} onApprove={() => onApprove(index)} />)}</div>
    {sheet.skippedScripts.length > 0 && <p className="muted small">Not enough checked facts for: {sheet.skippedScripts.map((skipped: any) => `${skipped.angle} (${skipped.reason})`).join(" · ")}</p>}
    {item.status === "APPROVED" && <p className="research-success">All scripts approved. Next: the Creator Agent makes the papercut videos (coming in the next step).</p>}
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
  const busy = items.some((item) => item.status === "PENDING" || item.status === "RUNNING");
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
    <b>{item.breed}</b><span className={`breed-state s-${item.status.toLowerCase()}`}>{item.species === "DOG" ? "Dog" : "Cat"} · {STATUS_LABEL[item.status]}{item.scheduledWeek ? ` · ${item.scheduledWeek}` : ""}</span></button></li>;

  return <main className="app-shell">{sidebar}<aside className="project-browser winner-library research-filters">
    <div className="project-browser-header"><h2>Breed videos</h2></div>
    <p className="muted small">The Marketing Agent searches the web for a breed, keeps only facts two websites agree on, and writes 3 short videos about it for you to approve.</p>
    {data && <WeeklyPlan data={data} isOwner={isOwner} working={working} onSave={(schedule) => void run(() => api("/api/breed-videos/schedule", "PUT", schedule), (result) => (result.enabled ? `Weekly plan on: ${plural(result.perWeek, "breed")} a week.` : "Weekly plan paused."))} />}
    {data && !data.claude && <p className="error small">Claude is not set up (ANTHROPIC_API_KEY).</p>}
    <label>Animal<select value={species} onChange={(event) => setSpecies(event.target.value)}><option value="DOG">Dog</option><option value="CAT">Cat</option></select></label>
    <form className="breed-form" onSubmit={(event) => { event.preventDefault(); addOne(); }}>
      <label>One breed, researched now<input value={breed} maxLength={80} placeholder="French Bulldog" onChange={(event) => setBreed(event.target.value)} /></label>
      <button type="submit" className="primary" disabled={working || !breed.trim() || !data?.claude}>Research now</button>
      <p className="muted small">One paid Claude run with web search (usually under $1).</p>
    </form>
    <details className="breed-form"><summary>Add a list of breeds</summary>
      <label>One breed per line. They wait for the weekly plan; nothing is paid yet.<textarea rows={8} value={listText} onChange={(event) => setListText(event.target.value)} placeholder={"Beagle\nBorder Collie\nPug"} /></label>
      <button type="button" disabled={working || !listText.trim()} onClick={addList}>Add to the list</button>
    </details>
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
          onAgain={() => researchAgain(current.id)} />}
      </>}
  </div></section></main>;
}
