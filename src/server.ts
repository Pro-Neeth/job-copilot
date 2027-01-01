import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { STAGES, type JobQuery, type Stage, type Status, type Store, type View } from "./db.ts";
import type { Progress, TaskKind } from "./collect.ts";
import type { DocumentKind, Documents } from "./documents.ts";
import type { Applier } from "./apply.ts";
import { QUESTIONS } from "./applicant.ts";

export interface App {
  store: Store;
  progress: Progress;
  tracks: () => { id: string; label: string }[];
  /** Starts a task, with how many jobs to score if you set that; false if one is already running. */
  start: (kind: TaskKind, count?: number | null) => boolean;
  stop: () => void;
  documents: Documents;
  applier: Applier;
}

const WEB = new URL("../web/", import.meta.url);
const FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/ui.js": ["ui.js", "text/javascript; charset=utf-8"],
  "/apply.js": ["apply.js", "text/javascript; charset=utf-8"],
  "/applied.js": ["applied.js", "text/javascript; charset=utf-8"],
  "/answers.js": ["answers.js", "text/javascript; charset=utf-8"],
  "/watch.js": ["watch.js", "text/javascript; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const VIEWS: View[] = ["best", "possible", "adjacent", "saved", "filtered"];
const STATUSES: Status[] = ["new", "saved", "hidden"];
const HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export function createApp(app: App): Server {
  return createServer((req, res) => {
    handle(app, req, res).catch((err: unknown) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: "Something went wrong. See the terminal window for details." });
    });
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

async function handle(app: App, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Only this PC's own address is accepted, so another website can't reach the app by pointing a domain at it.
  const port = req.socket.localPort;
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return send(res, 403, { error: "Not allowed" });
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

  if (req.method === "GET") {
    const file = FILES[url.pathname];
    if (file) {
      res.writeHead(200, { ...HEADERS, "content-type": file[1] }).end(await readFile(new URL(file[0], WEB)));
      return;
    }
    if (url.pathname === "/api/status") return send(res, 200, { counts: app.store.counts(), progress: app.progress, lastCheck: app.store.lastFinished(false), tracks: app.tracks() });
    if (url.pathname === "/api/jobs") {
      const q = readQuery(url.searchParams);
      return q ? send(res, 200, app.store.jobs(q)) : send(res, 400, { error: "Unknown filter" });
    }
    if (url.pathname === "/api/apply") return send(res, 200, { ...app.applier.state(), questions: QUESTIONS });
    const docs = /^\/api\/jobs\/(\d+)\/documents$/.exec(url.pathname)?.[1];
    if (docs) return send(res, 200, app.documents.get(Number(docs)));
    const pdf = /^\/documents\/(\d+)\/(resume|letter)\.pdf$/.exec(url.pathname);
    if (pdf) {
      const file = app.documents.pdf(Number(pdf[1]), pdf[2] as DocumentKind);
      if (!file) return send(res, 404, { error: "Not found" });
      res.writeHead(200, { "content-type": "application/pdf", "content-disposition": `inline; filename="${file.name}"`, "x-content-type-options": "nosniff", "cache-control": "no-store" }).end(file.bytes);
      return;
    }
    const form = /^\/documents\/(\d+)\/form\.png$/.exec(url.pathname)?.[1];
    if (form) {
      const image = await app.applier.picture(Number(form));
      if (!image) return send(res, 404, { error: "Not found" });
      res.writeHead(200, { ...HEADERS, "content-type": "image/png" }).end(image);
      return;
    }
    const filled = /^\/api\/applications\/(\d+)\/answers$/.exec(url.pathname)?.[1];
    if (filled) {
      const answers = await app.applier.answers(Number(filled));
      return answers ? send(res, 200, answers) : send(res, 404, { error: "No answers are saved for this one yet" });
    }
    const id = /^\/api\/jobs\/(\d+)$/.exec(url.pathname)?.[1];
    const job = id ? app.store.job(Number(id)) : null;
    return job ? send(res, 200, job) : send(res, 404, { error: "Not found" });
  }

  if (req.method === "POST") {
    // Browsers won't let another site send this header without permission, which is never given.
    if (req.headers["x-job-copilot"] !== "1") return send(res, 403, { error: "Not allowed" });
    const task = /^\/api\/(check|read|score)$/.exec(url.pathname)?.[1] as TaskKind | undefined;
    if (task) {
      const count = task === "score" ? ((await readJson(req)) as { count?: unknown } | null)?.count : null;
      if (count != null && !(Number.isInteger(count) && (count as number) > 0)) return send(res, 400, { error: "Set how many to score as a whole number, or leave it blank for all of them" });
      return app.start(task, (count as number | undefined) ?? null) ? send(res, 202, { started: true }) : send(res, 409, { error: "Something is already running" });
    }
    if (url.pathname === "/api/stop") {
      app.stop();
      return send(res, 202, { stopping: true });
    }
    if (url.pathname === "/api/apply/start") {
      const { jobId, jobIds, count } = ((await readJson(req)) ?? {}) as { jobId?: unknown; jobIds?: unknown; count?: unknown };
      if (Array.isArray(jobIds)) {
        if (!jobIds.length || !jobIds.every((n) => Number.isInteger(n))) return send(res, 400, { error: "List the jobs by number" });
        app.applier.startList(jobIds as number[]);
        return send(res, 202, { started: true });
      }
      if (count != null && !(Number.isInteger(count) && (count as number) > 0)) return send(res, 400, { error: "Set how many to do as a whole number, or leave it blank for all of them" });
      return app.applier.start(typeof jobId === "number" ? jobId : undefined, (count as number | undefined) ?? null) ? send(res, 202, { started: true }) : send(res, 409, { error: "Already going through your postings" });
    }
    if (url.pathname === "/api/apply/stop") { app.applier.stop(); return send(res, 202, { stopping: true }); }
    if (url.pathname === "/api/apply/password") {
      const p = ((await readJson(req)) as { password?: unknown } | null)?.password;
      if (typeof p !== "string" || p.length > 200) return send(res, 400, { error: "Type a password first" });
      try { await app.applier.savePassword(p); return send(res, 200, { ok: true }); } catch (err) { return send(res, 400, { error: (err as Error).message }); }
    }
    if (url.pathname === "/api/apply/gmail") { const why = await app.applier.connectMail(); return why ? send(res, 409, { error: why }) : send(res, 200, { ok: true }); }
    // Reading Gmail can take a few minutes, so it carries on after this answers; the Applied tab shows how it went.
    if (url.pathname === "/api/applications/check-mail") { void app.applier.checkMail(); return send(res, 202, { checking: true }); }
    if (url.pathname === "/api/apply/details") return send(res, 200, app.applier.saveDetails(((await readJson(req)) ?? {}) as Record<string, unknown>));
    const application = /^\/api\/applications\/(\d+)\/(show|submitted|skipped|undo|stage)$/.exec(url.pathname);
    if (application) {
      const jobId = Number(application[1]);
      if (application[2] === "show") return send(res, 200, { open: await app.applier.show(jobId) });
      if (application[2] === "stage") {
        const stage = ((await readJson(req)) as { stage?: Stage } | null)?.stage;
        if (!stage || !STAGES.includes(stage)) return send(res, 400, { error: "Unknown status" });
        return app.store.setStage(jobId, stage, Date.now()) ? send(res, 200, { ok: true }) : send(res, 404, { error: "Not found" });
      }
      app.applier.mark(jobId, application[2] === "undo" ? "ready" : (application[2] as "submitted" | "skipped"));
      return send(res, 200, { ok: true });
    }
    const doc = /^\/api\/jobs\/(\d+)\/(resume|letter|letter-text)$/.exec(url.pathname);
    if (doc) {
      const body = (await readJson(req)) as { instructions?: unknown; text?: unknown } | null;
      const jobId = Number(doc[1]);
      try {
        if (doc[2] === "letter-text") {
          if (typeof body?.text !== "string" || !body.text.trim()) return send(res, 400, { error: "The letter is empty" });
          await app.documents.saveLetter(jobId, body.text);
        } else await app.documents.make(jobId, doc[2] as DocumentKind, typeof body?.instructions === "string" ? body.instructions : "");
      } catch (err) {
        return send(res, 502, { error: err instanceof Error ? err.message : String(err) });
      }
      return send(res, 200, app.documents.get(jobId));
    }
    const id = /^\/api\/jobs\/(\d+)$/.exec(url.pathname)?.[1];
    if (id) {
      const status = ((await readJson(req)) as { status?: Status } | null)?.status;
      if (!status || !STATUSES.includes(status)) return send(res, 400, { error: "Unknown status" });
      return app.store.setStatus(Number(id), status) ? send(res, 200, { ok: true }) : send(res, 404, { error: "Not found" });
    }
  }
  send(res, 404, { error: "Not found" });
}

function readQuery(p: URLSearchParams): JobQuery | null {
  const view = (p.get("view") ?? "best") as View;
  if (!VIEWS.includes(view)) return null;
  const whole = (name: string, fallback: number, max: number) => {
    const n = Number(p.get(name) ?? fallback);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
  };
  const days = whole("days", 0, 365);
  const fills = p.get("fills") || undefined;
  if (fills && !["app", "answers", "you"].includes(fills)) return null;
  return {
    view, track: p.get("track") || undefined, type: p.get("type") || undefined, onlyYes: p.get("yes") === "1", fills: fills as JobQuery["fills"],
    newSince: days ? Date.now() - days * 86_400_000 : undefined, search: p.get("q") ?? undefined,
    limit: whole("limit", 50, 200), offset: whole("offset", 0, 1_000_000),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > 20_000) return null;
  }
  try { return JSON.parse(body); } catch { return null; }
}
