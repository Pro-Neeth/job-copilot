import { DatabaseSync } from "node:sqlite";
import type { Board, Evaluation, JobFacts, JobType, Posting, Verdict } from "./types.ts";
import type { Fit } from "./score.ts";
import { wantsGradStudent } from "./requirements.ts";
import { jobKey, withoutPlace } from "./text.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL, title TEXT NOT NULL, locations TEXT NOT NULL,
  type_hint TEXT, terms TEXT NOT NULL, degrees TEXT NOT NULL,
  description TEXT, posted_at INTEGER, first_seen INTEGER NOT NULL,
  track TEXT, type TEXT, verdict TEXT, notes TEXT, score INTEGER,
  status TEXT NOT NULL DEFAULT 'new'
);
CREATE TABLE IF NOT EXISTS postings (
  source TEXT NOT NULL, external_id TEXT NOT NULL,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  identity TEXT, board TEXT, url TEXT NOT NULL,
  live INTEGER NOT NULL DEFAULT 1, closed_by_board INTEGER NOT NULL DEFAULT 0,
  posted_at INTEGER, last_seen INTEGER NOT NULL,
  PRIMARY KEY (source, external_id)
);
CREATE INDEX IF NOT EXISTS postings_identity ON postings(identity);
CREATE INDEX IF NOT EXISTS postings_board ON postings(board);
CREATE INDEX IF NOT EXISTS postings_job ON postings(job_id);
CREATE TABLE IF NOT EXISTS left_to_you (host TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY, ats TEXT NOT NULL, token TEXT NOT NULL, company TEXT NOT NULL,
  last_ok INTEGER, failures INTEGER NOT NULL DEFAULT 0, next_check INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS page_reads (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  url TEXT NOT NULL, result TEXT NOT NULL, read_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (job_id, kind)
);
CREATE TABLE IF NOT EXISTS applications (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  state TEXT NOT NULL, url TEXT NOT NULL, needs TEXT NOT NULL, note TEXT NOT NULL, updated_at INTEGER NOT NULL, submitted_at INTEGER
);
CREATE TABLE IF NOT EXISTS answers (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  key TEXT NOT NULL, answer TEXT NOT NULL, PRIMARY KEY (job_id, key)
);
CREATE TABLE IF NOT EXISTS signins (host TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS accounts (host TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS older_accounts (host TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS etags (url TEXT PRIMARY KEY, etag TEXT NOT NULL, prefs TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, boards INTEGER NOT NULL, summary TEXT);
CREATE TABLE IF NOT EXISTS follow_ups (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  key TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, sender TEXT NOT NULL, received_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, unclear INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, key)
);
CREATE TABLE IF NOT EXISTS mail_checks (id INTEGER PRIMARY KEY, finished_at INTEGER NOT NULL, summary TEXT NOT NULL);
`;

/** Columns added after the first version; older databases get them when opened. */
const ADDED_COLUMNS: Record<string, string> = { fit: "INTEGER", qualifies: "TEXT", fit_reason: "TEXT", fit_missing: "TEXT", fit_key: "TEXT", fit_at: "INTEGER", pay: "TEXT" };
const ADDED_TO_APPLICATIONS: Record<string, string> = { stage: "TEXT", stage_at: "INTEGER" };
const ADDED_TO_FOLLOW_UPS: Record<string, string> = { unclear: "INTEGER NOT NULL DEFAULT 0" };

export type Status = "new" | "saved" | "hidden" | "applied";
export type View = "best" | "possible" | "adjacent" | "saved" | "filtered";
export interface ApplyJob { id: number; title: string; company: string; description: string; pay: string | null; url: string; type: string; locations: string[]; /** What Claude noted as missing. */ missing: string[] }
/** Something on a form that is left for you, and why. */
export interface Need { label: string; why: string }
export type ApplicationState = "ready" | "signin" | "submitted" | "skipped" | "failed";
/** Where an application you've sent stands. You choose this; the app only sets the first one. */
export const STAGES = ["applied", "assessment", "interview", "offer", "accepted", "rejected", "withdrawn"] as const;
export type Stage = (typeof STAGES)[number];
/** The newest email about an application. Unclear means it could be about another job you applied to there. */
export interface LastEmail { kind: string; subject: string; at: number; unclear: 0 | 1 }
export interface SavedAnswers { get(key: string): string[] | null; set(key: string, answer: string[]): void }
export interface Application { state: ApplicationState; url: string; needs: Need[]; note: string }
export interface UnreadJob { id: number; title: string; company: string; url: string }
export interface ScoreJob { id: number; title: string; company: string; locations: string[]; description: string }

/** Who fills in a job's form: the app, you with answers the app wrote, or you alone. "stuck" is one the app tried and couldn't do. */
export type Fills = "app" | "answers" | "you" | "stuck";

export interface JobRow {
  id: number; company: string; title: string; locations: string[]; track: string; type: JobType; verdict: string;
  notes: string[]; score: number; postedAt: number | null; firstSeen: number; status: Status;
  url: string; sources: string[]; open: boolean; hasDescription: boolean;
  /** Claude's judgment, once the job has been scored. */
  fit: number | null; fitReason: string | null; missing: string[];
  fills: Fills;
}
export interface JobQuery { view: View; track?: string; type?: string; onlyYes?: boolean; fills?: Exclude<Fills, "stuck">; newSince?: number; search?: string; limit: number; offset: number }

type Row = Record<string, string | number | null>;
const list = (v: unknown): string[] => JSON.parse(String(v ?? "[]")) as string[];
const union = (a: string[], b: string[]): string[] => {
  const seen = new Set(a.map((x) => x.toLowerCase()));
  return [...a, ...b.filter((x) => !seen.has(x.toLowerCase()))];
};

const LIVE = "EXISTS (SELECT 1 FROM postings p WHERE p.job_id = j.id AND p.live = 1 AND p.closed_by_board = 0)";
/** The rules can rule a job out; otherwise Claude's reading of it counts for more. */
const VERDICT = "(CASE WHEN j.verdict = 'no' OR j.qualifies = 'no' THEN 'no' WHEN j.qualifies = 'yes' THEN 'yes' WHEN j.qualifies = 'maybe' THEN 'check' ELSE j.verdict END)";
/** Scored jobs rank by fit. Unscored ones sit around the middle until they are scored. */
const RANK = "COALESCE(j.fit, MIN(j.score, 100) * 0.6)";
/** Prefer the employer's own page, then a direct application link, then Jobright's page. */
const BEST_URL = `(SELECT p.url FROM postings p WHERE p.job_id = j.id ORDER BY (p.live = 1 AND p.closed_by_board = 0) DESC,
  CASE WHEN p.source LIKE 'jobright%' THEN 2 WHEN p.source LIKE 'simplify%' THEN 1 ELSE 0 END LIMIT 1)`;

/**
 * When the newest posting that's still open went up. The same posting can be in several places, and a list may have
 * found it late, so each posting counts from its earliest date.
 */
const POSTED = `COALESCE((SELECT MAX(first) FROM (SELECT MIN(p.posted_at) AS first FROM postings p
  WHERE p.job_id = j.id AND p.live = 1 AND p.closed_by_board = 0 AND p.identity IS NOT NULL GROUP BY p.identity)), j.posted_at)`;

/** Postings with a form the app can open. Employers on Workday can be narrowed to the ones you've signed in to. */
const formsOf = (anyWorkday: boolean): string => `FROM postings p WHERE p.job_id = j.id AND p.closed_by_board = 0 AND (p.url LIKE 'https://%greenhouse.io/%/jobs/%' OR p.url LIKE 'https://jobs.%lever.co/%'
  OR p.url LIKE 'https://jobs.ashbyhq.com/%' OR (p.url LIKE 'https://%.eightfold.ai/careers/job/%' AND NOT EXISTS (SELECT 1 FROM left_to_you y WHERE p.url LIKE 'https://' || y.host || '/%')) OR ${anyWorkday ? "p.url LIKE 'https://%.myworkdayjobs.com/%'" : "EXISTS (SELECT 1 FROM signins s WHERE p.url LIKE 'https://' || s.host || '/%')"})`;
const FIRST_FORM = "ORDER BY p.url LIKE '%.myworkdayjobs.com/%' LIMIT 1";
const FILLS = `(CASE WHEN EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id AND a.state = 'failed') THEN 'stuck'
  ELSE COALESCE((SELECT CASE WHEN p.url LIKE 'https://jobs.%lever.co/%' THEN 'answers' ELSE 'app' END ${formsOf(true)} ${FIRST_FORM}), 'you') END)`;

const ACTIVE = `j.status = 'new' AND ${LIVE}`;
const IN_VIEW = {
  best: `${ACTIVE} AND ${VERDICT} = 'yes' AND j.track <> 'adjacent'`,
  possible: `${ACTIVE} AND ${VERDICT} = 'check' AND j.track <> 'adjacent'`,
  adjacent: `${ACTIVE} AND ${VERDICT} <> 'no' AND j.track = 'adjacent'`,
};
/** Jobs with no description but a link to the employer's own site. Pages that couldn't be read are tried again later. */
const DIRECT = "FROM postings p WHERE p.job_id = j.id AND p.live = 1 AND p.closed_by_board = 0 AND p.source NOT LIKE 'jobright%'";
const UNREAD = `FROM jobs j WHERE j.description IS NULL AND j.verdict <> 'no' AND j.status <> 'hidden' AND EXISTS (SELECT 1 ${DIRECT})
  AND NOT EXISTS (SELECT 1 FROM page_reads r WHERE r.job_id = j.id AND r.read_at > :now - (CASE WHEN r.result = 'error' THEN 1 ELSE 14 END) * 86400000)`;
const SCORABLE = `j.description IS NOT NULL AND j.verdict <> 'no' AND j.status <> 'hidden' AND ${LIVE}`;

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    const have = new Set((this.db.prepare("PRAGMA table_info(jobs)").all() as Row[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) if (!have.has(name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
    const haveApplied = new Set((this.db.prepare("PRAGMA table_info(applications)").all() as Row[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_TO_APPLICATIONS)) if (!haveApplied.has(name)) this.db.exec(`ALTER TABLE applications ADD COLUMN ${name} ${type}`);
    const haveMail = new Set((this.db.prepare("PRAGMA table_info(follow_ups)").all() as Row[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_TO_FOLLOW_UPS)) if (!haveMail.has(name)) this.db.exec(`ALTER TABLE follow_ups ADD COLUMN ${name} ${type}`);
    // Lever only resends a list that changed, so its boards are read in full once to pick up the pay.
    if (!have.has("pay")) this.db.exec("DELETE FROM etags WHERE url LIKE 'https://api.lever.co/%'");
  }
  close(): void { this.db.close(); }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Adds a posting, merging it with the same job from another source. */
  upsert(p: Posting, now: number): { jobId: number; added: boolean; needsDescription: boolean } {
    const known = this.db.prepare("SELECT job_id FROM postings WHERE source = ? AND external_id = ?").get(p.source, p.externalId) as Row | undefined;
    const twin = known ?? (p.identity ? (this.db.prepare("SELECT job_id FROM postings WHERE identity = ? LIMIT 1").get(p.identity) as Row | undefined) : undefined);
    const key = jobKey(p.company, p.title);
    const job = (twin
      ? this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(twin.job_id as number)
      : this.db.prepare("SELECT * FROM jobs WHERE key = ?").get(key)) as Row | undefined;

    let jobId: number;
    if (job) {
      jobId = job.id as number;
      // A list that says "new grad" outranks one that says nothing; the title still decides first.
      this.db.prepare(`UPDATE jobs SET locations = ?, terms = ?, degrees = ?, type_hint = COALESCE(type_hint, ?),
        description = COALESCE(?, description), pay = COALESCE(?, pay), posted_at = COALESCE(MIN(posted_at, ?), posted_at, ?) WHERE id = ?`).run(
        JSON.stringify(union(list(job.locations), p.locations)), JSON.stringify(union(list(job.terms), p.terms)),
        JSON.stringify(union(list(job.degrees), p.degrees)), p.typeHint, p.description, p.pay ?? null, p.postedAt, p.postedAt, jobId);
    } else {
      jobId = Number(this.db.prepare(`INSERT INTO jobs (key, company, title, locations, type_hint, terms, degrees, description, pay, posted_at, first_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, p.company, p.title, JSON.stringify(p.locations), p.typeHint,
        JSON.stringify(p.terms), JSON.stringify(p.degrees), p.description, p.pay ?? null, p.postedAt, now).lastInsertRowid);
    }
    this.db.prepare(`INSERT INTO postings (source, external_id, job_id, identity, board, url, posted_at, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source, external_id) DO UPDATE SET url = excluded.url, identity = excluded.identity, board = excluded.board, live = 1, last_seen = excluded.last_seen`)
      .run(p.source, p.externalId, jobId, p.identity, p.board, p.url, p.postedAt, now);
    return { jobId, added: !job, needsDescription: !p.description && !job?.description };
  }

  /** Marks a source's postings closed when the source no longer lists them. */
  closeMissing(source: string, seen: Set<string>): number {
    return this.closeWhere("source = ? AND live = 1", [source], (r) => !seen.has(String(r.external_id)), "live = 0");
  }

  /** The company's own board is the final word on whether a posting is open, wherever else it is listed. */
  reconcileBoard(board: string, openIdentities: Set<string>): number {
    this.db.prepare("UPDATE postings SET closed_by_board = 0 WHERE board = ? AND closed_by_board = 1 AND identity IN (SELECT value FROM json_each(?))")
      .run(board, JSON.stringify([...openIdentities]));
    return this.closeWhere("board = ? AND closed_by_board = 0 AND identity IS NOT NULL", [board], (r) => !openIdentities.has(String(r.identity)), "closed_by_board = 1");
  }

  /** Lists that only show recent jobs can't tell us when one closes, so those age out. */
  ageOut(sourcePrefix: string, before: number): void {
    this.db.prepare("UPDATE postings SET live = 0 WHERE source LIKE ? || '%' AND COALESCE(posted_at, last_seen) < ?").run(sourcePrefix, before);
  }

  private closeWhere(where: string, args: string[], gone: (r: Row) => boolean, change: string): number {
    const rows = (this.db.prepare(`SELECT source, external_id, identity FROM postings WHERE ${where}`).all(...args) as Row[]).filter(gone);
    const stmt = this.db.prepare(`UPDATE postings SET ${change} WHERE source = ? AND external_id = ?`);
    for (const r of rows) stmt.run(r.source!, r.external_id!);
    return rows.length;
  }

  /** Re-applies the "same job" rule to saved jobs, folding any that now match into one. */
  mergeDuplicates(): number {
    let merged = 0;
    const keep = new Map<string, number>();
    for (const row of this.db.prepare("SELECT * FROM jobs ORDER BY (status = 'applied') DESC, (status <> 'new') DESC, id").all() as Row[]) {
      const id = row.id as number;
      const title = withoutPlace(row.title as string);
      const key = jobKey(row.company as string, title);
      const first = keep.get(key);
      if (first === undefined) { keep.set(key, id); continue; }
      const into = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(first) as Row;
      this.db.prepare("UPDATE postings SET job_id = ? WHERE job_id = ?").run(first, id);
      this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
      this.db.prepare("UPDATE jobs SET title = ?, locations = ?, terms = ?, description = COALESCE(description, ?), pay = COALESCE(pay, ?), posted_at = COALESCE(MIN(posted_at, ?), posted_at, ?) WHERE id = ?")
        .run(title, JSON.stringify(union(list(into.locations), list(row.locations))), JSON.stringify(union(list(into.terms), list(row.terms))), row.description!, row.pay!, row.posted_at!, row.posted_at!, first);
      merged++;
    }
    const setKey = this.db.prepare("UPDATE jobs SET key = ? WHERE id = ? AND key <> ?");
    for (const [key, id] of keep) setKey.run(key, id, key);
    return merged;
  }

  setDescription(jobId: number, text: string): void { this.db.prepare("UPDATE jobs SET description = ? WHERE id = ?").run(text, jobId); }

  facts(jobId: number): JobFacts | null {
    const r = this.db.prepare(`SELECT j.*, ${POSTED} AS posted FROM jobs j WHERE j.id = ?`).get(jobId) as Row | undefined;
    return r ? toFacts(r) : null;
  }
  *allFacts(): Generator<{ id: number; facts: JobFacts }> {
    for (const { id } of this.db.prepare("SELECT id FROM jobs").all() as { id: number }[]) {
      const facts = this.facts(id);
      if (facts) yield { id, facts };
    }
  }
  setEvaluation(jobId: number, e: Evaluation): void {
    this.db.prepare("UPDATE jobs SET track = ?, type = ?, verdict = ?, notes = ?, score = ? WHERE id = ?").run(e.track, e.type, e.verdict, JSON.stringify(e.notes), e.score, jobId);
  }

  unreadJobs(now: number): UnreadJob[] {
    return this.db.prepare(`SELECT j.id, j.title, j.company, (SELECT p.url ${DIRECT} ORDER BY p.source LIKE 'simplify%' LIMIT 1) AS url
      ${UNREAD.replace(":now", "?")} ORDER BY j.score DESC, j.id`).all(now) as unknown as UnreadJob[];
  }
  pageRead(jobId: number, url: string, result: string, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO page_reads (job_id, url, result, read_at) VALUES (?, ?, ?, ?)").run(jobId, url, result, now);
  }
  /** The employer's page says the job is gone. */
  closeJob(jobId: number): void { this.db.prepare("UPDATE postings SET closed_by_board = 1 WHERE job_id = ?").run(jobId); }

  /** Jobs Claude hasn't judged in their current form, most promising first. */
  jobsToScore(keyFor: (description: string) => string): ScoreJob[] {
    const rows = this.db.prepare(`SELECT j.id, j.title, j.company, j.locations, j.description, j.fit_key FROM jobs j WHERE ${SCORABLE} ORDER BY j.verdict = 'yes' DESC, j.score DESC, j.id`).all() as Row[];
    return rows.filter((r) => r.fit_key !== keyFor(r.description as string))
      .map((r) => ({ id: r.id as number, title: r.title as string, company: r.company as string, locations: list(r.locations), description: r.description as string }));
  }
  setFit(jobId: number, f: Fit, key: string, now: number): void {
    this.db.prepare("UPDATE jobs SET fit = ?, qualifies = ?, fit_reason = ?, fit_missing = ?, fit_key = ?, fit_at = ? WHERE id = ?").run(f.fit, f.qualifies, f.reason, JSON.stringify(f.missing), key, now, jobId);
  }
  scoredSince(t: number): number { return (this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE fit_at >= ?").get(t) as Row).n as number; }

  /** Jobs whose form the app can fill: saved ones first, then best matches by fit. */
  /** With a Workday password saved, employers you have no account with yet are included too. */
  jobsToApply(newAccounts = false): ApplyJob[] { return this.applyRows(`(${IN_VIEW.best} OR j.status = 'saved') AND ${LIVE} AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id)`, newAccounts); }
  /** What's done after those: jobs Claude wasn't sure you qualify for but scored this high, unless they want a current grad student. */
  maybesToApply(newAccounts: boolean, from: number): ApplyJob[] {
    return this.applyRows(`${IN_VIEW.possible} AND j.status <> 'saved' AND j.fit >= ? AND ${LIVE} AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id)`, newAccounts, from).filter((j) => !wantsGradStudent(j.description, j.missing));
  }
  applyJob(id: number): ApplyJob | null { return this.applyRows("j.id = ?", true, id)[0] ?? null; }
  /** Remembers an employer whose Workday you have signed in to, so its other jobs can be prepared too. */
  /** Employers where you have a Workday account, whether or not its email is verified yet. */
  addAccount(host: string): void { this.db.prepare("INSERT OR IGNORE INTO accounts (host) VALUES (?)").run(host); }
  hasAccount(host: string): boolean { return this.db.prepare("SELECT 1 FROM accounts WHERE host = ?1 UNION SELECT 1 FROM signins WHERE host = ?1").get(host) !== undefined; }
  /** Employers where you already had an account before this app made one, so you may have applied there before. */
  addOlderAccount(host: string): void { this.db.prepare("INSERT OR IGNORE INTO older_accounts (host) VALUES (?)").run(host); }
  hadAccount(host: string): boolean { return this.db.prepare("SELECT 1 FROM older_accounts WHERE host = ?").get(host) !== undefined; }
  hasSignIn(host: string): boolean { return this.db.prepare("SELECT 1 FROM signins WHERE host = ?").get(host) !== undefined; }
  /** Remembers an employer whose form the app can't use, so its other jobs are left to you as well. */
  leaveToYou(host: string): void { this.db.prepare("INSERT OR IGNORE INTO left_to_you (host) VALUES (?)").run(host); }
  addSignIn(host: string): void { this.db.prepare("INSERT OR IGNORE INTO signins (host) VALUES (?)").run(host); }
  private applyRows(where: string, anyWorkday: boolean, ...args: number[]): ApplyJob[] {
    const form = formsOf(anyWorkday);
    return (this.db.prepare(`SELECT j.id, j.title, j.company, j.description, j.pay, j.type, j.locations, COALESCE(j.fit_missing, '[]') AS missing, (SELECT p.url ${form} ${FIRST_FORM}) AS url FROM jobs j
      WHERE ${where} AND j.description IS NOT NULL AND EXISTS (SELECT 1 ${form}) ORDER BY j.status = 'saved' DESC, ${RANK} DESC, j.id`).all(...args) as Row[]).map((r) => ({ ...r, locations: JSON.parse(r.locations as string) as string[], missing: JSON.parse(r.missing as string) as string[] }) as unknown as ApplyJob);
  }
  saveApplication(jobId: number, a: Application, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO applications (job_id, state, url, needs, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(jobId, a.state, a.url, JSON.stringify(a.needs), a.note, now);
  }
  /** Answers written for one application, so opening the form again fills in the same ones. */
  answers(jobId: number): SavedAnswers {
    return {
      get: (key) => { const r = this.db.prepare("SELECT answer FROM answers WHERE job_id = ? AND key = ?").get(jobId, key) as Row | undefined; return r ? JSON.parse(r.answer as string) as string[] : null; },
      set: (key, answer) => { this.db.prepare("INSERT OR REPLACE INTO answers (job_id, key, answer) VALUES (?, ?, ?)").run(jobId, key, JSON.stringify(answer)); },
    };
  }
  /** Puts a note first on an application you haven't sent, once, and moves it to the top of the list. */
  addNote(jobId: number, note: string, now: number): void {
    this.db.prepare("UPDATE applications SET note = trim(?1 || ' ' || note), updated_at = ?2 WHERE job_id = ?3 AND state <> 'submitted' AND instr(note, ?1) = 0").run(note, now, jobId);
  }
  /** Records that you sent an application or skipped it. "ready" takes back a submission that didn't happen. */
  markApplication(jobId: number, state: "submitted" | "skipped" | "ready", now: number): void {
    this.db.prepare("UPDATE applications SET state = ?, updated_at = ?, submitted_at = ?, stage = NULL, stage_at = NULL WHERE job_id = ?").run(state, now, state === "submitted" ? now : null, jobId);
    this.setStatus(jobId, state === "submitted" ? "applied" : state === "skipped" ? "hidden" : "new");
  }
  /** Saves how far a sent application has got. False if there is no such application. */
  setStage(jobId: number, stage: Stage, now: number): boolean {
    return this.db.prepare("UPDATE applications SET stage = ?, stage_at = ? WHERE job_id = ? AND state = 'submitted'").run(stage, now, jobId).changes > 0;
  }
  applications(): (Application & { jobId: number; title: string; company: string; type: JobType | null; postedAt: number | null; updatedAt: number; submittedAt: number | null; stage: Stage; stageAt: number | null; papers: string[]; lastEmail: LastEmail | null })[] {
    const lastEmail = "(SELECT json_object('kind', f.kind, 'subject', f.subject, 'at', f.received_at, 'unclear', f.unclear) FROM follow_ups f WHERE f.job_id = a.job_id AND f.kind NOT IN ('other') ORDER BY f.received_at DESC LIMIT 1)";
    return (this.db.prepare(`SELECT a.*, j.title, j.company, j.type, ${POSTED} AS posted, (SELECT json_group_array(d.kind) FROM documents d WHERE d.job_id = a.job_id) AS papers, ${lastEmail} AS last_email FROM applications a JOIN jobs j ON j.id = a.job_id ORDER BY a.updated_at DESC`).all() as Row[]).map((r) => ({
      jobId: r.job_id as number, title: r.title as string, company: r.company as string, type: r.type as JobType | null, state: r.state as ApplicationState, url: r.url as string,
      needs: JSON.parse(r.needs as string) as Need[], note: r.note as string, postedAt: r.posted as number | null, updatedAt: r.updated_at as number, submittedAt: r.submitted_at as number | null,
      stage: (r.stage ?? "applied") as Stage, stageAt: r.stage_at as number | null, papers: list(r.papers),
      lastEmail: r.last_email ? JSON.parse(r.last_email as string) as LastEmail : null }));
  }

  /** Whether this email was already read for any of these applications, so it never counts twice. */
  followUpSeen(jobIds: number[], key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM follow_ups WHERE key = ? AND job_id IN (SELECT value FROM json_each(?))").get(key, JSON.stringify(jobIds));
  }
  saveFollowUp(jobId: number, m: { key: string; kind: string; subject: string; from: string; at: number; unclear: boolean }, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO follow_ups (job_id, key, kind, subject, sender, received_at, seen_at, unclear) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(jobId, m.key, m.kind, m.subject.slice(0, 300), m.from.slice(0, 300), m.at, now, Number(m.unclear));
  }
  finishMailCheck(now: number, summary: unknown): void { this.db.prepare("INSERT INTO mail_checks (finished_at, summary) VALUES (?, ?)").run(now, JSON.stringify(summary)); }
  lastMailCheck(): { at: number; summary: unknown } | null {
    const r = this.db.prepare("SELECT finished_at, summary FROM mail_checks ORDER BY finished_at DESC LIMIT 1").get() as Row | undefined;
    return r ? { at: r.finished_at as number, summary: JSON.parse(r.summary as string) } : null;
  }

  addBoards(boards: Board[]): void {
    const stmt = this.db.prepare("INSERT INTO boards (id, ats, token, company) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET company = excluded.company");
    for (const b of boards) stmt.run(`${b.ats}:${b.token}`, b.ats, b.token, b.company);
  }
  /** Boards due for a check, starting with those that already have jobs you'd want. */
  dueBoards(now: number): Board[] {
    return this.db.prepare(`SELECT ats, token, company FROM boards b WHERE next_check <= ?
      ORDER BY (SELECT COUNT(*) FROM postings p JOIN jobs j ON j.id = p.job_id WHERE p.board = b.id AND j.verdict <> 'no') DESC, id`).all(now) as unknown as Board[];
  }
  boardChecked(id: string, now: number, ok: boolean, everyMs: number): void {
    if (ok) this.db.prepare("UPDATE boards SET last_ok = ?, failures = 0, next_check = ? WHERE id = ?").run(now, now + everyMs, id);
    // Boards that keep failing have usually been taken down; look again less and less often.
    else this.db.prepare("UPDATE boards SET failures = failures + 1, next_check = ? + ? * MIN(30, 1 << MIN(failures, 5)) WHERE id = ?").run(now, everyMs, id);
  }

  /** The saved version tag, unless preferences changed since: then everything is read again. */
  etag(url: string, prefs: string): string | null {
    return ((this.db.prepare("SELECT etag FROM etags WHERE url = ? AND prefs = ?").get(url, prefs) as Row | undefined)?.etag as string) ?? null;
  }
  saveEtag(url: string, etag: string | null, prefs: string): void {
    if (etag) this.db.prepare("INSERT OR REPLACE INTO etags (url, etag, prefs) VALUES (?, ?, ?)").run(url, etag, prefs);
  }

  startRun(now: number, boards: boolean): number { return Number(this.db.prepare("INSERT INTO runs (started_at, boards) VALUES (?, ?)").run(now, boards ? 1 : 0).lastInsertRowid); }
  finishRun(id: number, now: number, summary: unknown): void { this.db.prepare("UPDATE runs SET finished_at = ?, summary = ? WHERE id = ?").run(now, JSON.stringify(summary), id); }
  lastFinished(boards: boolean): number | null {
    return ((this.db.prepare("SELECT MAX(finished_at) AS t FROM runs WHERE boards >= ? AND json_extract(summary, '$.error') IS NULL").get(boards ? 1 : 0) as Row).t as number) ?? null;
  }

  /** One page of a list, with how many jobs it has in all and how many of those the app can fill in. */
  jobs(q: JobQuery): { total: number; fillable: number; jobs: JobRow[] } {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.view === "saved") where.push("j.status = 'saved'");
    else if (q.view === "filtered") where.push(`(${VERDICT} = 'no' OR j.status = 'hidden') AND ${LIVE}`);
    else where.push(IN_VIEW[q.view]);
    if (q.track) { where.push("j.track = ?"); args.push(q.track); }
    if (q.type) { where.push("j.type = ?"); args.push(q.type); }
    if (q.onlyYes) where.push(`${VERDICT} = 'yes'`);
    if (q.fills) where.push(`${FILLS} IN (${q.fills === "you" ? "'you', 'stuck'" : `'${q.fills}'`})`);
    if (q.newSince) { where.push(`COALESCE(${POSTED}, j.first_seen) >= ?`); args.push(q.newSince); }
    for (const word of (q.search ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) {
      where.push("instr(lower(j.title || ' ' || j.company || ' ' || j.locations), ?) > 0");
      args.push(word);
    }
    const from = `FROM jobs j WHERE ${where.join(" AND ")}`;
    const all = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${FILLS} = 'app'), 0) AS fillable ${from}`).get(...args) as Row;
    const rows = this.db.prepare(`SELECT j.*, ${POSTED} AS posted, ${BEST_URL} AS url, ${LIVE} AS is_open, ${VERDICT} AS shown_verdict, ${FILLS} AS fills,
      (SELECT json_group_array(DISTINCT p.source) FROM postings p WHERE p.job_id = j.id) AS sources
      ${from} ORDER BY ${RANK} DESC, COALESCE(j.posted_at, j.first_seen) DESC, j.id LIMIT ? OFFSET ?`).all(...args, q.limit, q.offset) as Row[];
    return { total: all.n as number, fillable: all.fillable as number, jobs: rows.map(toJobRow) };
  }

  job(id: number): (JobRow & { description: string | null }) | null {
    const r = this.db.prepare(`SELECT j.*, ${POSTED} AS posted, ${BEST_URL} AS url, ${LIVE} AS is_open, ${VERDICT} AS shown_verdict, ${FILLS} AS fills,
      (SELECT json_group_array(DISTINCT p.source) FROM postings p WHERE p.job_id = j.id) AS sources FROM jobs j WHERE j.id = ?`).get(id) as Row | undefined;
    return r ? { ...toJobRow(r), description: r.description as string | null } : null;
  }

  saveDocument(jobId: number, kind: string, data: unknown, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO documents (job_id, kind, data, created_at) VALUES (?, ?, ?, ?)").run(jobId, kind, JSON.stringify(data), now);
  }
  document<T>(jobId: number, kind: string): { data: T; createdAt: number } | null {
    const r = this.db.prepare("SELECT data, created_at FROM documents WHERE job_id = ? AND kind = ?").get(jobId, kind) as Row | undefined;
    return r ? { data: JSON.parse(r.data as string) as T, createdAt: r.created_at as number } : null;
  }

  setStatus(id: number, status: Status): boolean { return this.db.prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, id).changes > 0; }

  counts(): Record<View, number> & { applied: number; unread: number; unscored: number; boards: number; boardsRead: number } {
    const n = (sql: string) => (this.db.prepare(sql).get() as Row).n as number;
    const inView = (v: keyof typeof IN_VIEW) => n(`SELECT COUNT(*) AS n FROM jobs j WHERE ${IN_VIEW[v]}`);
    return {
      best: inView("best"), possible: inView("possible"), adjacent: inView("adjacent"),
      saved: n("SELECT COUNT(*) AS n FROM jobs WHERE status = 'saved'"),
      applied: n("SELECT COUNT(*) AS n FROM applications WHERE state = 'submitted'"),
      filtered: n(`SELECT COUNT(*) AS n FROM jobs j WHERE (${VERDICT} = 'no' OR j.status = 'hidden') AND ${LIVE}`),
      unread: n(`SELECT COUNT(*) AS n ${UNREAD.replace(":now", String(Date.now()))}`),
      unscored: n(`SELECT COUNT(*) AS n FROM jobs j WHERE ${SCORABLE} AND j.fit_key IS NULL`),
      boards: n("SELECT COUNT(*) AS n FROM boards"),
      boardsRead: n("SELECT COUNT(*) AS n FROM boards WHERE last_ok IS NOT NULL"),
    };
  }
}

function toFacts(r: Row): JobFacts {
  return {
    company: r.company as string, title: r.title as string, locations: list(r.locations), typeHint: r.type_hint as JobType | null,
    terms: list(r.terms), degrees: list(r.degrees), description: r.description as string | null, postedAt: r.posted as number | null,
  };
}

function toJobRow(r: Row): JobRow {
  return {
    id: r.id as number, company: r.company as string, title: r.title as string, locations: list(r.locations), track: r.track as string,
    type: r.type as JobType, verdict: r.shown_verdict as Verdict, notes: list(r.notes), score: r.score as number, postedAt: r.posted as number | null,
    firstSeen: r.first_seen as number, status: r.status as Status, url: r.url as string,
    sources: list(r.sources), open: r.is_open === 1, hasDescription: r.description !== null,
    fit: r.fit as number | null, fitReason: r.fit_reason as string | null, missing: list(r.fit_missing), fills: r.fills as Fills,
  };
}
