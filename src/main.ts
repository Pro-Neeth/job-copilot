import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createApplier } from "./apply.ts";
import { openBrowser } from "./browser.ts";
import { createClaude } from "./claude.ts";
import { collect, idleProgress, rankAll, type TaskKind } from "./collect.ts";
import { Store } from "./db.ts";
import { createDocuments } from "./documents.ts";
import { createFetcher } from "./http.ts";
import { readPages } from "./pages.ts";
import { loadPreferences } from "./preferences.ts";
import { loadResume, resumeText } from "./resume.ts";
import { scoreJobs } from "./score.ts";
import { createApp } from "./server.ts";

const HOUR = 3_600_000;
const root = new URL("../", import.meta.url);
const prefsPath = fileURLToPath(new URL("config/preferences.json", root));
const dataDir = process.env.JOB_COPILOT_DATA ?? fileURLToPath(new URL("data", root));
const port = Number(process.env.JOB_COPILOT_PORT ?? 4310);

mkdirSync(dataDir, { recursive: true });
const store = new Store(`${dataDir}/jobs.db`);
const progress = idleProgress();
const fetcher = createFetcher();
let prefs = loadPreferences(prefsPath);
// Picks up rule and preference changes made while the app was closed.
rankAll(store, prefs, Date.now());

const { ask, plan } = createClaude(`${tmpdir()}/job-copilot-claude`, () => prefs.claude.pauseAtPercent / 100);
const documents = createDocuments({ store, ask, dataDir, settingsPath: fileURLToPath(new URL("config/cover-letter.json", root)), prefs: () => prefs });
const applier = createApplier({ store, documents, ask, plan, dataDir, filesDir: fileURLToPath(root), prefs: () => prefs });

let stopper = new AbortController();

const tasks: Record<TaskKind, (count: number | null) => Promise<string>> = {
  async check() {
    // Company boards keep their own schedule; Workday's job indexes are read about once a day.
    const daily = Date.now() - (store.lastFinished(true) ?? 0) > prefs.schedule.boardsEveryHours * HOUR;
    await collect({ store, prefs, fetcher, progress, daily });
    return `${progress.added} new, ${progress.closed} closed`;
  },
  async read() {
    const opener = await openBrowser();
    try { await readPages({ store, prefs, fetcher, progress, opener, stop: stopper.signal }); } finally { await opener.close(); }
    return progress.stages[0]?.note ?? "nothing to read";
  },
  async score(count) {
    const resume = resumeText(loadResume(`${dataDir}/master-resume.json`));
    const used = await scoreJobs({ store, ask, progress, settings: prefs.claude, resume, limit: count, stop: stopper.signal });
    return `${progress.stages[0]?.note ?? "nothing to score"}; ${used.inputTokens + used.cachedTokens} tokens in, ${used.outputTokens} out`;
  },
};

async function run(kind: TaskKind, count: number | null = null): Promise<void> {
  try {
    prefs = loadPreferences(prefsPath);
    console.log(`${kind} finished: ${await tasks[kind](count)}`);
  } catch (err) {
    progress.error = err instanceof Error ? err.message : String(err);
    console.error(`${kind} stopped: ${progress.error}`);
  } finally {
    progress.running = false;
    progress.finishedAt = Date.now();
  }
}

/** One task at a time. The count is how many jobs to score, and null is all of them. */
function start(kind: TaskKind, count: number | null = null): boolean {
  if (progress.running) return false;
  stopper = new AbortController();
  Object.assign(progress, idleProgress(), { running: true, kind, startedAt: Date.now() });
  void run(kind, count);
  return true;
}

if (process.argv.includes("--once")) {
  await run("check");
  store.close();
  process.exit(progress.error ? 1 : 0);
}

const server = createApp({ store, progress, tracks: () => prefs.tracks.map(({ id, label }) => ({ id, label })), start, stop: () => stopper.abort(), documents, applier });
server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use. Job Copilot may already be open at http://127.0.0.1:${port}` : err.message);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => console.log(`Job Copilot is running at http://127.0.0.1:${port}\nKeep this window open. Press Ctrl+C to stop.`));

// Employers' replies are read from Gmail about once a day, when that's turned on, for as long as the app is open.
setInterval(() => {
  const { enabled, everyHours } = prefs.followUps;
  const { running, at } = applier.mailState();
  if (enabled && !running && Date.now() - (at ?? 0) > everyHours * HOUR) {
    void applier.checkMail().then((m) => console.log(m.error ? `Email check stopped: ${m.error}` : `Email check finished: ${m.looked} new email${m.looked === 1 ? "" : "s"}, ${m.changed.length} status${m.changed.length === 1 ? "" : "es"} changed`));
  }
}, 10 * 60_000).unref();

// The first check waits for you to press the button; after that they run on schedule.
setInterval(() => {
  const last = store.lastFinished(false);
  if (last && Date.now() - last > prefs.schedule.listsEveryHours * HOUR) start("check");
}, 5 * 60_000).unref();
