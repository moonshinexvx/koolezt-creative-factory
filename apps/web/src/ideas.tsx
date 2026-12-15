import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "./api.js";
import { artLabel, FactSheet, IMAGE_COST, plural, STATUS_LABEL, usageText } from "./breeds.js";
import "./breeds.css";

type Plan = { title: string; summary: string; audience: string; language: string; tone: string; videos: { angle: string; idea: string }[]; research: string[]; sources: string; photos: boolean; voice: string; approvedAt?: string; approvedBy?: string };
const EXAMPLE = "Farm life facts: 3 fun videos for our Farm Life page about how animals live on a farm (cows, chickens, pigs). English, warm and curious.";
const active = (status: string) => ["PLAN_PENDING", "PLAN_RUNNING", "PENDING", "RUNNING"].includes(status);

/** The agent's plan, editable by the owner: the series, its videos and what the research must find out. */
function PlanEditor({ item, working, onSave, onApprove, onAgain }: Readonly<{ item: any; working: boolean; onSave: (plan: Plan) => void; onApprove: (plan: Plan) => void; onAgain: (brief: string) => void }>) {
  const [plan, setPlan] = useState<Plan>(item.plan);
  const [brief, setBrief] = useState<string>(item.brief ?? "");
  useEffect(() => { setPlan(item.plan); setBrief(item.brief ?? ""); }, [item.id, item.updatedAt]);
  const set = (patch: Partial<Plan>) => setPlan((current) => ({ ...current, ...patch }));
  const setVideo = (index: number, patch: Partial<Plan["videos"][number]>) => set({ videos: plan.videos.map((video, position) => (position === index ? { ...video, ...patch } : video)) });
  const field = (label: string, key: "title" | "summary" | "audience" | "language" | "tone" | "sources" | "voice", rows = 1) => <label>{label}
    {rows > 1 ? <textarea rows={rows} value={plan[key]} onChange={(event) => set({ [key]: event.target.value })} /> : <input value={plan[key]} onChange={(event) => set({ [key]: event.target.value })} />}</label>;
  return <section className="card breed-form idea-plan">
    <h3>The agent's plan <span className="muted small">edit anything, then approve</span></h3>
    {field("Title", "title")}
    {field("What it is about", "summary", 2)}
    <div className="idea-row">{field("Audience", "audience")}{field("Language", "language")}{field("Tone", "tone")}</div>
    <h4>Videos ({plan.videos.length})</h4>
    <ol className="idea-videos">{plan.videos.map((video, index) => <li key={index}>
      <input aria-label={`Video ${index + 1} angle`} value={video.angle} onChange={(event) => setVideo(index, { angle: event.target.value })} />
      <textarea aria-label={`Video ${index + 1} idea`} rows={2} value={video.idea} onChange={(event) => setVideo(index, { idea: event.target.value })} />
      {plan.videos.length > 1 && <button type="button" className="link-danger" onClick={() => set({ videos: plan.videos.filter((_, position) => position !== index) })}>Remove</button>}
    </li>)}</ol>
    {plan.videos.length < 5 && <button type="button" onClick={() => set({ videos: [...plan.videos, { angle: "", idea: "" }] })}>Add a video</button>}
    <label>What the research must find out (one question per line)<textarea rows={Math.max(3, plan.research.length)} value={plan.research.join("\n")} onChange={(event) => set({ research: event.target.value.split("\n") })} /></label>
    {field("Sources to trust", "sources", 2)}
    {field("Voice", "voice")}
    <label className="idea-check"><input type="checkbox" checked={plan.photos} onChange={(event) => set({ photos: event.target.checked })} /> Look for free-licence photos (Wikimedia Commons: public domain, CC0, CC BY, CC BY-SA) to show in paper frames with a credit</label>
    <div className="winner-actions">
      <button type="button" disabled={working} onClick={() => onSave(clean(plan))}>Save plan</button>
      <button type="button" className="primary" disabled={working} onClick={() => { if (window.confirm(`Approve this plan and start the research? One paid Claude run with web search (usually under $1), then ${plural(plan.videos.filter((video) => video.angle.trim()).length, "script")} to review.`)) onApprove(clean(plan)); }}>Approve plan and research</button>
    </div>
    <details><summary className="small">Change the idea and plan again</summary>
      <label>Your idea<textarea rows={4} value={brief} maxLength={2000} onChange={(event) => setBrief(event.target.value)} /></label>
      <button type="button" disabled={working || brief.trim().length < 3} onClick={() => { if (window.confirm("Plan again from this idea? One small paid Claude call; this plan is replaced.")) onAgain(brief); }}>Plan again</button>
    </details>
  </section>;
}
const clean = (plan: Plan): Plan => ({ ...plan, videos: plan.videos.filter((video) => video.angle.trim()), research: plan.research.map((line) => line.trim()).filter(Boolean) });

/** The approved plan, read-only, above the facts and scripts. */
function PlanSummary({ plan }: Readonly<{ plan: Plan }>) {
  return <details className="card idea-plan-summary"><summary><b>Plan</b> <span className="muted small">{plan.summary} · approved by {plan.approvedBy}{plan.approvedAt ? ` on ${new Date(plan.approvedAt).toLocaleString()}` : ""}</span></summary>
    <p className="small">Audience: {plan.audience} · Language: {plan.language} · Tone: {plan.tone} · Photos: {plan.photos ? "yes, free licence only" : "no"}</p>
    <ol className="small">{plan.videos.map((video, index) => <li key={index}><b>{video.angle}</b>: {video.idea}</li>)}</ol>
    <p className="small">Research: {plan.research.join(" · ")}</p>
  </details>;
}

/** Idea videos: the owner types any idea; the agent plans it, researches it after the plan is approved, and writes checked scripts. */
export function IdeaVideosPage({ sidebar, products }: Readonly<{ sidebar: ReactNode; products: readonly any[] }>) {
  const [data, setData] = useState<any>();
  const [selected, setSelected] = useState("");
  const [brief, setBrief] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const load = useCallback(async () => setData(await api("/api/idea-videos")), []);
  useEffect(() => { void load().catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load idea videos.")); }, [load]);
  const items: any[] = data?.items ?? [];
  const art: any[] = data?.papercut?.art ?? [];
  const clips: any[] = data?.papercut?.clips ?? [];
  const busy = items.some((item) => active(item.status)) || art.some((item) => item.status === "PENDING" || item.status === "RUNNING") || clips.some((clip) => !["READY", "FAILED"].includes(clip.status));
  useEffect(() => { if (!busy) return; const timer = window.setInterval(() => void load().catch(() => undefined), 6_000); return () => window.clearInterval(timer); }, [busy, load]);
  const run = async (work: () => Promise<any>, done?: (result: any) => string) => {
    setWorking(true); setError(""); setMessage("");
    try { const result = await work(); if (done) setMessage(done(result)); await load(); return result; }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Something went wrong."); return undefined; }
    finally { setWorking(false); }
  };
  const current = items.find((item) => item.id === selected) ?? [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const add = () => void run(() => api("/api/idea-videos", "POST", { brief }), () => "The agent is planning your idea. This takes under a minute.").then((result) => { if (result) { setBrief(""); setSelected(result.id); } });
  const planAgain = (id: string, text: string) => void run(() => api(`/api/idea-videos/${id}/plan/again`, "POST", { brief: text }), () => "Planning again.");
  const researchAgain = (id: string) => void run(() => api(`/api/breed-videos/${id}/research`, "POST", {}), () => "Queued. Research starts in a few seconds.");
  const sorted = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return <main className="app-shell">{sidebar}<aside className="project-browser winner-library research-filters">
    <div className="project-browser-header"><h2>Idea videos</h2></div>
    <p className="muted small">Type any idea. The agent writes a plan for you to edit and approve, then researches it on the web, keeps only facts two websites agree on, and writes the scripts. The Creator then makes papercut videos.</p>
    {data && !data.claude && <p className="error small">Claude is not set up (ANTHROPIC_API_KEY).</p>}
    <form className="breed-form" onSubmit={(event) => { event.preventDefault(); add(); }}>
      <label>Your idea<textarea rows={5} value={brief} maxLength={2000} placeholder={EXAMPLE} onChange={(event) => setBrief(event.target.value)} /></label>
      <button type="submit" className="primary" disabled={working || brief.trim().length < 3 || !data?.claude}>Make a plan</button>
      <p className="muted small">One small paid Claude call (a few cents). Nothing else is paid until you approve the plan.</p>
    </form>
    {sorted.length > 0 && <ul className="breed-list">{sorted.map((item) => <li key={item.id}><button type="button" className={current?.id === item.id ? "nav-active" : ""} onClick={() => setSelected(item.id)}>
      <b>{item.breed}</b><span className={`breed-state s-${item.status.toLowerCase()}`}>{STATUS_LABEL[item.status] ?? item.status}</span></button></li>)}</ul>}
  </aside><section className="workspace workspace-static winner-workspace"><div className="workspace-panel">
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="research-success" role="status">{message}</p>}
    {!data ? <p className="muted">Loading…</p> : !current ? <section className="card"><h2>No ideas yet</h2><p>Type an idea on the left, for example: {EXAMPLE}</p><p className="muted small">Videos made here are never posted automatically: download them from this page.</p></section>
      : <>
        <div className="breed-title"><h2>{current.breed}</h2><span className="muted small">{STATUS_LABEL[current.status] ?? current.status}{current.usage ? ` · ${usageText(current.usage)}` : ""}</span>
          {!["RUNNING", "PLAN_RUNNING"].includes(current.status) && <button type="button" className="link-danger" disabled={working} onClick={() => { if (window.confirm(`Remove ${current.breed} with its plan, facts, scripts, art and videos?`)) void run(() => api(`/api/breed-videos/${current.id}`, "DELETE")).then(() => setSelected("")); }}>Remove</button>}</div>
        {current.brief && <p className="muted small idea-brief">Your idea: {current.brief}</p>}
        {(current.status === "PLAN_PENDING" || current.status === "PLAN_RUNNING") && <section className="card"><p>The agent is planning your idea. This takes under a minute; the page updates by itself.</p></section>}
        {current.status === "PLAN_READY" && current.plan && <PlanEditor item={current} working={working}
          onSave={(plan) => void run(() => api(`/api/idea-videos/${current.id}/plan`, "PUT", { updatedAt: current.updatedAt, plan }), () => "Plan saved.")}
          onApprove={(plan) => void run(() => api(`/api/idea-videos/${current.id}/plan/approve`, "POST", { updatedAt: current.updatedAt, plan }), () => "Plan approved. The research takes a few minutes.")}
          onAgain={(text) => planAgain(current.id, text)} />}
        {current.plan?.approvedAt && current.status !== "PLAN_READY" && <PlanSummary plan={current.plan} />}
        {(current.status === "PENDING" || current.status === "RUNNING") && <section className="card"><p>The Marketing Agent is researching the plan on the web and checking sources. This takes a few minutes; the page updates by itself.</p></section>}
        {current.status === "FAILED" && <section className="card"><p className="error">{current.error}</p>
          {current.plan?.approvedAt
            ? <button type="button" disabled={working} onClick={() => { if (window.confirm(`Research ${current.breed} again? This is a new paid Claude run.`)) researchAgain(current.id); }}>Research again</button>
            : <button type="button" disabled={working} onClick={() => planAgain(current.id, current.brief ?? current.breed)}>Plan again</button>}</section>}
        {current.factSheet && (current.status === "READY" || current.status === "APPROVED") && <>
          <FactSheet item={current} products={products} working={working}
            onApprove={(index) => void run(() => api(`/api/breed-videos/${current.id}/scripts/${index}/approve`, "POST", {}), () => `Video ${index + 1} approved.`)}
            onAgain={() => researchAgain(current.id)}
            papercut={{
              status: data.papercut ?? {}, art: art.filter((entry) => entry.breedVideoId === current.id), clips: clips.filter((clip) => clip.breedVideoId === current.id),
              onMakeArt: () => {
                const lines = (current.factSheet.scripts as any[]).filter((script) => script.approvedAt).reduce((sum, script) => sum + 1 + script.beats.filter((beat: any) => !beat.photo).length, 0);
                if (window.confirm(`Make the pictures for ${current.breed}? Up to ${plural(lines, "paper scene")} from OpenAI (${IMAGE_COST} each), plus the free photos in their frames. Pictures already made are kept.`)) void run(() => api(`/api/breed-videos/${current.id}/art`, "POST", {}), () => "The pictures are being made. The page updates by itself.");
              },
              onRedoArt: (entry: any) => { if (window.confirm(`Make "${artLabel(entry.key)}" again?${entry.key.startsWith("photo:") ? " The photo is framed again (free)." : ` One paid OpenAI image (${IMAGE_COST}).`}`)) void run(() => api(`/api/breed-art/${entry.id}/redo`, "POST", {}), () => "Making it again."); },
              onMakeVideo: (index: number) => { if (window.confirm(`Make video ${index + 1}? The server makes the voice (a few cents with OpenAI), then the render PC records the video.`)) void run(() => api(`/api/breed-videos/${current.id}/scripts/${index}/video`, "POST", {}), () => `Video ${index + 1} is being made. The page updates by itself.`); }
            }} />
          {current.status !== "RUNNING" && <details className="card"><summary className="small">Change the idea and plan again</summary>
            <p className="muted small">A new plan, then a new research run when you approve it; these facts, scripts and approvals are replaced.</p>
            <button type="button" disabled={working} onClick={() => { if (window.confirm("Plan this idea again? One small paid Claude call.")) planAgain(current.id, current.brief ?? current.breed); }}>Plan again</button>
          </details>}
        </>}
      </>}
  </div></section></main>;
}
