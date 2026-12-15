import { createRuntime } from "../../api/src/runtime.js";

const runtime = createRuntime();

// One job at a time: winner analysis, plan writing, and video rendering share this single loop,
// so rendering never runs in parallel with itself on the shared server.
let jobLoopRunning = false;
const runJobs = async () => {
  if (jobLoopRunning) return;
  jobLoopRunning = true;
  try {
    while (await runtime.winnerJobRunner.runOnce()) { /* keep draining due jobs */ }
  } catch (error) {
    console.error("winner job loop failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  } finally {
    jobLoopRunning = false;
  }
};
// Renders cut off by a restart start again at once; the loop waits until that is done.
jobLoopRunning = true;
void runtime.winnerJobRunner.resumeInterruptedRenders()
  .then((count) => { if (count) console.log("resumed interrupted video renders", { count }); })
  .catch((error) => console.error("could not resume interrupted renders", { errorName: error instanceof Error ? error.name : "UnknownError" }))
  .finally(() => { jobLoopRunning = false; });
const jobTimer = setInterval(() => void runJobs(), Number(process.env.WINNER_JOB_POLL_MS ?? "3000"));

let cleanupRunning = false;
const cleanupMedia = async () => {
  if (!runtime.runMediaCleanup || cleanupRunning) return;
  cleanupRunning = true;
  try {
    const count = await runtime.runMediaCleanup();
    if (count > 0) console.info("durable media cleanup completed", { count });
  } catch (error) {
    console.error("durable media cleanup failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  } finally {
    cleanupRunning = false;
  }
};
await cleanupMedia();
const cleanupTimer = setInterval(() => void cleanupMedia(), Number(process.env.MEDIA_CLEANUP_INTERVAL_MS ?? "3600000"));
cleanupTimer.unref();

// Imported Meta winners get their lifetime results refreshed daily; read-only, no paid AI calls.
const refreshMetaWinners = async () => {
  if (!runtime.metaWinners) return;
  try {
    const result = await runtime.metaWinners.refreshAll();
    if (result.refreshed || result.failed) console.info("meta winner refresh completed", result);
  } catch (error) {
    console.error("meta winner refresh failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  }
};
const metaFirstRun = setTimeout(() => void refreshMetaWinners(), 10 * 60_000);
metaFirstRun.unref();
const metaTimer = setInterval(() => void refreshMetaWinners(), Number(process.env.META_REFRESH_INTERVAL_MS ?? "86400000"));
metaTimer.unref();

// Ad Research: the sheet is read every few hours (free); new ads get a picture and then Claude's notes, one at a time.
// Notes cut off by a restart are marked failed, not repeated, because each one is a paid call.
let researchRunning = false;
const runAdResearch = async (withSync: boolean) => {
  if (researchRunning) return;
  researchRunning = true;
  try {
    if (withSync && runtime.adResearch.status().sheet) {
      const result = await runtime.adResearch.sync();
      if (result.added || result.updated) console.info("ad research sheet synced", result);
    }
    while (await runtime.adResearch.findImages()) { /* a few pictures per pass */ }
    while (!stopping && await runtime.adResearch.analyzeNext()) { /* one ad at a time */ }
  } catch (error) {
    console.error("ad research failed", { errorName: error instanceof Error ? error.name : "UnknownError", message: error instanceof Error ? error.message.slice(0, 300) : "" });
  } finally {
    researchRunning = false;
  }
};
const researchStart = runtime.adResearch.failInterrupted()
  .then((count) => { if (count) console.log("ad research notes stopped by a restart", { count }); })
  .catch(() => undefined);
const researchFirstRun = setTimeout(() => void researchStart.then(() => runAdResearch(true)), 60_000);
researchFirstRun.unref();
const researchSyncTimer = setInterval(() => void runAdResearch(true), Number(process.env.AD_RESEARCH_SYNC_MS ?? String(6 * 3_600_000)));
researchSyncTimer.unref();
// "Check the sheet now" and "Analyze again" in the app only queue work; this picks it up quickly.
const researchQueueTimer = setInterval(() => void researchStart.then(() => runAdResearch(false)), Number(process.env.AD_RESEARCH_POLL_MS ?? "20000"));
researchQueueTimer.unref();

// Breed fact videos: research starts from a click in the app or from the weekly plan (the next breeds on the list
// once per week, when the owner has switched it on); one breed at a time. A run cut off by a restart is marked
// failed, not repeated, because it is a paid call.
let breedRunning = false;
const runBreedResearch = async () => {
  if (breedRunning) return;
  breedRunning = true;
  try {
    const started = await runtime.breedVideos.runSchedule();
    if (started) console.info("weekly breed plan started research", { started });
    while (!stopping && await runtime.breedVideos.planNext()) { /* one idea plan at a time */ }
    while (!stopping && await runtime.breedVideos.researchNext()) { /* one breed at a time */ }
  } catch (error) {
    console.error("breed research failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  } finally {
    breedRunning = false;
  }
};
const breedStart = runtime.breedVideos.failInterrupted()
  .then((count) => { if (count) console.log("breed research stopped by a restart", { count }); })
  .catch(() => undefined);
const breedTimer = setInterval(() => void breedStart.then(runBreedResearch), Number(process.env.BREED_RESEARCH_POLL_MS ?? "10000"));
breedTimer.unref();

// Breed videos (Creator Agent): paper art and voices are made one at a time, only after a click in the app. Anything
// cut off by a restart is failed, not repeated (paid). The video itself is recorded by a PC render worker.
let papercutRunning = false;
const runPapercut = async () => {
  if (papercutRunning) return;
  papercutRunning = true;
  try {
    while (!stopping && await runtime.breedPapercut.runArtOnce()) { /* one image at a time */ }
    while (!stopping && await runtime.breedPapercut.prepareClipOnce()) { /* one video's voice at a time */ }
  } catch (error) {
    console.error("breed papercut failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  } finally {
    papercutRunning = false;
  }
};
const papercutStart = runtime.breedPapercut.failInterrupted()
  .then((count) => { if (count.art || count.clips) console.log("breed art or voice stopped by a restart", count); })
  .catch(() => undefined);
const papercutTimer = setInterval(() => void papercutStart.then(runPapercut), Number(process.env.BREED_PAPERCUT_POLL_MS ?? "5000"));
papercutTimer.unref();

// Breed autopilot (switched on in the app): moves the weekly breed from research to posted Reels and sends failure
// notices. It never repeats a paid step; it only does what the owner's clicks would do.
let autopilotRunning = false;
const runAutopilot = async () => {
  if (autopilotRunning || stopping) return;
  autopilotRunning = true;
  try { await runtime.breedAutopilot.runOnce(); }
  catch (error) { console.error("breed autopilot failed", { errorName: error instanceof Error ? error.name : "UnknownError" }); }
  finally { autopilotRunning = false; }
};
const autopilotTimer = setInterval(() => void papercutStart.then(runAutopilot), Number(process.env.BREED_AUTOPILOT_POLL_MS ?? "60000"));
autopilotTimer.unref();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(jobTimer);
  clearInterval(cleanupTimer);
  clearTimeout(metaFirstRun);
  clearInterval(metaTimer);
  clearTimeout(researchFirstRun);
  clearInterval(researchSyncTimer);
  clearInterval(researchQueueTimer);
  clearInterval(breedTimer);
  clearInterval(papercutTimer);
  clearInterval(autopilotTimer);
  // Let a running job finish its current step before closing the database pool.
  while (jobLoopRunning || researchRunning || breedRunning || papercutRunning) await new Promise((resolve) => setTimeout(resolve, 250));
  await runtime.pool.end();
};
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
