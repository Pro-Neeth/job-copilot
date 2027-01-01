import { setTimeout as sleep } from "node:timers/promises";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type BrowserContext, type Frame, type Locator, type Page } from "playwright-core";
import { asksPay, payAnswer, withPay } from "./pay.ts";
import { addEntries, backToQuestions, closeLists, emptyUpload, entryAnswer, fillWidget, isSkills, isWorkday, OPTION, positions, relevantSkills, READ_WORKDAY, readRules, saveAndContinue, settle, stepNow, stepOf, workdayAllows, workdayApplyUrl, type Step } from "./workday.ts";
import { askAnswers, asksApplied, asksNoAi, markFollowUps, asksOwnDraft, asksWhy, extraTerms, isAgreement, isPersonal, pickOption, refuses, ruleAnswer, saysMore, wrongStatus, type Plan, MAJOR } from "./answers.ts";
import { startAnswer, startDate, enrolledIn, home, loadDetails, saveDetails, type Details } from "./applicant.ts";
import { isGuest, openForSignIn, openReset, openSignIn, openVerification, SavedPassword, signIn } from "./account.ts";
import { fileKind, hideContact, holdsBoth, mayMatch, textAround, unclear, workOut, type Clue, type Stuck } from "./backup.ts";
import { ClaudeUnavailable, partialTexts, type AskClaude, type PlanUsage } from "./claude.ts";
import type { ApplyJob, Need, Store } from "./db.ts";
import { fullHeading, sources, type DocumentKind, type Documents } from "./documents.ts";
import { READ_FORM, type Field } from "./forms.ts";
import { interpretPage } from "./pages.ts";
import type { Preferences } from "./preferences.ts";
import { robotsAllow } from "./robots.ts";
import { loadResume } from "./resume.ts";
import { companyKey, titleKey } from "./text.ts";
import { tooOld } from "./evaluate.ts";
import { checkFollowUps, type FollowUp, type Unclear } from "./followups.ts";

/** What the live view shows. */
export interface Live {
  running: boolean; step: string; note: string; waitingUntil: number | null;
  job: { id: number; title: string; company: string; byHand: boolean } | null;
  resume: { heading: string; lines: string[] }[]; letter: string[];
  fields: { label: string; answer: string; yours: boolean }[];
  prepared: number;
  /** How far along the batch is, when you've set how many to do. */
  batch: { done: number; of: number } | null;
}
const idle = (): Live => ({ running: false, step: "", note: "", waitingUntil: null, job: null, resume: [], letter: [], fields: [], prepared: 0, batch: null });

/** Eightfold runs the careers pages of many large employers. Its form is a single page, and most don't want an account. */
export const isEightfold = (url: string): boolean => /^https:\/\/[\w-]+\.eightfold\.ai(?:\/|$)/i.test(url);

/** The address of the application form itself, for the services whose forms the app knows. */
export function formUrl(url: string): string {
  const u = new URL(url);
  const path = u.pathname.replace(/\/+$/, "");
  if (u.hostname.endsWith("lever.co") && !path.endsWith("/apply")) u.pathname = `${path}/apply`;
  if (u.hostname.endsWith("ashbyhq.com")) { u.pathname = path.endsWith("/application") ? path : `${path}/application`; u.searchParams.delete("embed"); }
  const eightfold = isEightfold(url) && /^\/careers\/job\/(\d+)/.exec(path)?.[1];
  if (eightfold) return `${u.origin}/careers/apply?pid=${eightfold}`;
  return u.href;
}

/**
 * Whether you finish this one yourself. Lever's hidden check for programs turns the app's Chrome away at Submit, so its
 * forms are only read: the answers are worked out and set aside for you to copy across in your normal browser.
 */
export const byHand = (url: string): boolean => /(?:^|\.)lever\.co$/.test(new URL(url).hostname);

/** What was signed or worked out for you, so you know what to look at before submitting. */
interface Done { agreed: string[]; guessed: string[]; /** The employer whose Workday password was reset to the saved one. */ reset?: string }
const noteOf = (d: Done): string => {
  const list = (xs: string[]) => xs.map((a) => (a.length > 110 ? `${a.slice(0, 110).trim()}…` : a)).join("; ");
  return [d.reset ? `I reset your ${d.reset} password to the one saved here.` : "", d.guessed.length ? `Claude helped me read these, so check them: ${list(d.guessed)}.` : "", d.agreed.length ? `Agreed to or signed for you: ${list(d.agreed)}` : ""].filter(Boolean).join(" ");
};

const SENT = /application (?:has been |was |is )?(?:successfully )?(?:submitted|received|sent)|thank(?:s| you) for (?:applying|your (?:application|interest|submission))|we(?:'ve| have) received your application/i;
/** What a site says when its hidden check for programs turns this window away. The check is left alone: you finish that one yourself. */
const CHECK_FAILED = /error verifying your application|captcha (?:check |verification )?(?:failed|was unsuccessful)|failed (?:the )?captcha/i;
export const CHECK_NOTE = "Their site's check for programs turned this window away. Press Submit once more there. If it fails again, press Copy answers and finish it in your normal browser.";
const SENT_URL = /\/(?:confirmation|thanks|thank-you|submitted)\b/i;
/** While the app is typing, nothing on the page may send the form. */
const HOLD = `window.__hold ??= (e) => { e.preventDefault(); e.stopImmediatePropagation(); }; document.addEventListener("submit", window.__hold, true)`;
/** Notes when you change something on a form, so it is never closed to make room. */
const WATCH = `window.__yours ??= (addEventListener("input", () => { window.__changed = true; }, true), ["pointerdown", "keydown", "wheel"].forEach((k) => addEventListener(k, () => { window.__seen = Date.now(); }, true)), true)`;
const RELEASE = `window.__hold && document.removeEventListener("submit", window.__hold, true)`;

/** Less free memory than this, and filled forms are closed early. */
const LOW_MEMORY = 2 * 1024 ** 3;

/** How many times a form that Workday signed you out of is signed in to again by itself, so one left open for days doesn't go on forever. */
const SIGN_INS = 3;
const GUEST = "You're not signed in on this one, so Workday forgets it if it's left open. Submit it soon.";

/** A choice in an open list. Lever's list of places isn't marked as one. */
const CHOICE = `${OPTION}, .dropdown-location:visible`;

/** The tab went away while it was being used. That says nothing about the application, so what was saved about it stays. */
class TabClosed extends Error { constructor() { super("The tab was closed before I finished, so open it again"); } }
/** Whether the tab is gone. Word of that can come a moment after the first thing that fails because of it. */
const isGone = async (page: Page, said: unknown): Promise<boolean> => {
  if (!page.isClosed() && /has been closed/.test(String(said))) await page.waitForEvent("close", { timeout: 1000 }).catch(() => {});
  return page.isClosed();
};

/** An application form that has been opened and looked over, but not filled in. */
interface Opened { page: Page; url: string; status: number; frame: Frame | null; /** The employer wants your own first draft. */ own: boolean; /** What the employer says about not using AI. */ noAi: string | null; /** Why the form was left alone, and whether that goes for the employer's other jobs too. */ refused?: { why: string; always: boolean } }

/**
 * On macOS, Playwright gives Chrome a stand-in keychain, so sign-ins made in normal Chrome (Connect Gmail) can't be
 * read. The app's Chrome uses the real one, as normal Chrome does.
 */
const KEYCHAIN = process.platform === "darwin" ? { ignoreDefaultArgs: ["--use-mock-keychain"] } : {};

export interface MailCheck { running: boolean; at: number | null; looked: number; changed: FollowUp[]; /** Emails that didn't say which job they're about. */ unclear: Unclear[]; error: string | null }

export interface ApplierOptions {
  store: Store; documents: Documents; ask: AskClaude; plan: PlanUsage; dataDir: string; prefs: () => Preferences;
  /** Where to look for a transcript you've saved. */
  filesDir?: string;
  launch?: () => Promise<BrowserContext>; pauseMs?: number;
  /** How long to wait for an email, for tests. */
  mailWaitMs?: number;
  /** Free memory in bytes, for tests. */
  freeMemory?: () => number;
}

export function createApplier(o: ApplierOptions) {
  const live = idle();
  const detailsPath = `${o.dataDir}/applicant.json`;
  const pause = o.pauseMs ?? 200;
  let context: BrowserContext | null = null;
  let stopper = new AbortController();
  const tabs = new Map<number, Page>();
  const wanted: number[] = [];
  /** Off when you asked for one job, so it doesn't carry on to the rest. */
  let all = false;
  /** The jobs picked for this batch that aren't done yet. One you asked for by itself doesn't count toward it. */
  const picked = new Set<number>();
  const batchDone = (): boolean => live.batch !== null && live.batch.done >= live.batch.of;
  /** How many forms can be open at once. A batch you set the size of stops by itself, so it isn't held to the usual number. */
  const places = (): number => (live.batch ? Infinity : o.prefs().apply.maxOpenForms);
  /** Whether memory is too low for another form. Without a list to go through, it only counts for forms past the usual number. */
  const lowMemory = (): boolean => tabs.size >= (makeRoom ? 4 : o.prefs().apply.maxOpenForms) && (o.freeMemory ?? freemem)() < LOW_MEMORY;
  const isFull = (): boolean => tabs.size >= places() || lowMemory();
  /** On while going through a list of jobs. Filled forms are then closed to make room, since opening one again refills it from the saved answers. */
  let makeRoom = false;

  /** The next job, opened behind the one being filled in so its resume and letter can be written in the meantime. */
  let ahead: { id: number; opened: Promise<Opened> } | null = null;
  const dropAhead = (): void => { void ahead?.opened.then(({ page }) => page.close()).catch(() => {}); ahead = null; };

  const password = new SavedPassword(`${o.dataDir}/workday-password.txt`);
  /** While you're signing in to Gmail in the app's Chrome, nothing else can use it. */
  let mailOpen = false;

  /** While Gmail is read with no form window open, a hidden Chrome holds the profile, and the form window waits for it. */
  let reading: Promise<unknown> | null = null;
  const last = o.store.lastMailCheck();
  const mail: MailCheck = { running: false, at: last?.at ?? null, looked: 0, changed: [], unclear: [], error: null, ...(last?.summary as Partial<MailCheck> | undefined), ...(last ? { at: last.at } : {}) };

  const browser = async (): Promise<BrowserContext> => {
    while (reading) await reading.catch(() => {});
    if (mailOpen) {
      live.step = "Waiting for you to sign in to Gmail and close that window";
      while (mailOpen && !stopper.signal.aborted) await sleep(500);
      if (stopper.signal.aborted) throw new Error("Stopped");
    }
    if (context) return context;
    // A separate Chrome profile that belongs to this app, so your everyday one is never touched.
    context = await (o.launch?.() ?? chromium.launchPersistentContext(`${o.dataDir}/browser-profile`, { channel: "chrome", headless: false, viewport: null, chromiumSandbox: true, args: ["--window-size=1100,900"], ...KEYCHAIN }));
    if (!o.launch) await besideTheApp(context).catch(() => {});
    if (!o.launch) context.setDefaultTimeout(8000);
    context.on("close", () => { context = null; ahead = null; tabs.clear(); if (live.running) { live.note = "The Chrome window was closed, so I stopped."; stopper.abort(); } });
    return context;
  };

  /** Opens a tab behind the one that's showing, so what you're doing in Chrome isn't interrupted. */
  const tabBehind = async (c: BrowserContext): Promise<Page> => {
    const showing = c.pages()[0];
    if (!showing) return c.newPage();
    const cdp = await c.newCDPSession(showing);
    try {
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      const url = `about:blank#${Date.now()}`;
      const [page] = await Promise.all([c.waitForEvent("page", { predicate: (x) => x.url() === url, timeout: 8000 }), cdp.send("Target.createTarget", { url, background: true, browserContextId: targetInfo.browserContextId })]);
      return page;
    } finally { await cdp.detach().catch(() => {}); }
  };

  /** Puts the form window on the right half of the screen, so the app can be watched on the left. */
  const besideTheApp = async (c: BrowserContext) => {
    const page = c.pages()[0] ?? (await c.newPage());
    const screen = (await page.evaluate("({ width: window.screen.availWidth, height: window.screen.availHeight })")) as { width: number; height: number };
    const cdp = await c.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    const left = Math.floor(screen.width / 2);
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { left, top: 0, width: screen.width - left, height: screen.height } });
  };

  /** The frame holding the application form; some companies embed it in their own page. */
  const findForm = async (page: Page): Promise<Frame | null> => {
    for (let i = 0; i < 30; i++) {
      for (const f of page.frames()) if (await f.locator('input[type="file"]').count().catch(() => 0)) { await sleep(1200); return f; }
      await sleep(400);
    }
    return null;
  };
  const read = (frame: Frame) => frame.evaluate(isWorkday(frame.url()) ? READ_WORKDAY : READ_FORM) as Promise<Field[]>;
  /** The choices of one menu. Eightfold names them after their box, so another menu that's still open can't be taken for it. */
  const choicesOf = async (frame: Frame, box: Locator): Promise<Locator> => {
    const own = isEightfold(frame.url()) ? await box.getAttribute("aria-controls", { timeout: 1000 }).catch(() => null) : null;
    return frame.locator(own ? `[id^="${own}-option-"]:visible` : CHOICE);
  };
  const options = async (frame: Frame, waitMs: number, list = frame.locator(CHOICE)): Promise<string[]> => {
    for (let t = 0; t < waitMs; t += 150) { if (await list.count()) break; await sleep(150); }
    return (await list.allInnerTexts()).map((s) => s.replace(/\s+/g, " ").trim());
  };

  const chooseFrom = async (frame: Frame, f: Field, use: string[], loose: boolean): Promise<string | null> => {
    const box = frame.locator(`[data-jc="${f.id}"]`);
    const isPlace = /location|city/i.test(f.label);
    const [town = "", state = ""] = isPlace ? (use[0] ?? "").toLowerCase().split(",").map((s) => s.trim()) : [];
    // Some place lists only find the town by itself, so then the state has to match too.
    const samePlace = (x: string, search: string) => x.toLowerCase().startsWith(town) && (search.toLowerCase() !== town || (state !== "" && ` ${x.toLowerCase().replace(/[^a-z]+/g, " ")} `.includes(` ${state} `)));
    // Lists of majors can be too long to show at once. "Engineering" brings up the right part, and plain "Engineering" is only taken when no closer one turns up.
    const isMajor = use[0] === MAJOR[0];
    const closer = use.filter((u) => u !== "Engineering");
    const searches: [string, string[]][] = isMajor ? [["Engineering", closer], ["Electrical", closer], ["Engineering", use], ["", use]]
      : (isPlace ? [...use, use[0]!.split(",")[0]!.trim(), ""] : ["", ...use]).map((s) => [s, use]);
    let covered = false;
    for (const [search, wanted] of searches) {
      // A cookie banner can lie on top of either one, and it stays there for the next search.
      if (!covered) await box.click({ timeout: 2500 }).catch(() => { covered = true; });
      if (covered) await box.focus();
      // Typed key by key: some search boxes ignore text that appears all at once.
      await box.fill("");
      if (search) await box.pressSequentially(search, { delay: 20 });
      const menu = await choicesOf(frame, box);
      let list = await options(frame, !search ? 900 : isMajor && search === "Electrical" ? 1200 : 3500, menu);
      // The list from before the search can stay up while the results load.
      for (let t = 0; isMajor && list.length && !pickOption(list, wanted, loose) && t < 900; t += 150) { await sleep(150); list = await options(frame, 0, menu); }
      const o = pickOption(list, wanted, loose) ?? (isPlace && search ? list.find((x) => samePlace(x, search)) ?? null : null);
      if (o && wrongStatus(o)) break;
      if (o) {
        // Results can still be arriving, so make sure this is the same option before clicking it.
        const at = menu.nth(list.indexOf(o));
        if ((await at.innerText()).replace(/\s+/g, " ").trim() !== o) continue;
        await at.click({ timeout: 2500 }).catch(() => press(at));
        // What the box says now is what would be sent, so that is what counts.
        if (isEightfold(frame.url())) { await sleep(150); if ((await box.inputValue()).replace(/\s+/g, " ").trim() !== o) continue; }
        return o;
      }
    }
    await box.fill("");
    await box.press("Escape");
    return null;
  };

  /** Clicks the control itself rather than a spot on the screen, so nothing lying on top of it can be hit instead. */
  const press = (at: Locator) => at.evaluate((e) => (e as unknown as { click(): void }).click());
  const tick = async (at: Locator): Promise<boolean> => {
    if (!(await at.isChecked())) await press(at);
    return at.isChecked();
  };

  /** Greenhouse starts with boxes for one job. This adds more until every position on the resume has its own. */
  const addJobs = async (frame: Frame, count: number): Promise<void> => {
    const jobs = frame.locator(".employment--container");
    const entries = jobs.locator('input[id^="company-name-"]');
    const add = jobs.getByRole("button", { name: /^add another$/i });
    for (let have = await entries.count(); have > 0 && have < count; have++) {
      if (!(await add.count())) return;
      await press(add.last());
      for (let t = 0; t < 3000 && (await entries.count()) <= have; t += 100) await sleep(100);
      if ((await entries.count()) <= have) return;
    }
  };

  /** Clears every box in a question, including ones the site ticked for you. */
  const untick = async (frame: Frame, f: Field): Promise<boolean> => {
    const boxes = await frame.locator(`[data-jc="${f.id}"]`).all();
    for (const b of boxes) if (await b.isChecked()) await press(b);
    return (await Promise.all(boxes.map((b) => b.isChecked()))).every((on) => !on);
  };

  /** Fills one question and returns what went in, or null if it couldn't be filled. */
  const fill = async (frame: Frame, f: Field, use: string[], loose: boolean): Promise<string | null> => {
    const at = frame.locator(`[data-jc="${f.id}"]`);
    // Centered, so cookie banners and sticky headers don't cover it.
    await at.first().evaluate((e) => (e as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: "center" }));
    if (f.widget) return fillWidget(frame, f, use, loose);
    if (f.kind === "combobox") return chooseFrom(frame, f, use, loose);
    if (f.kind === "select" || f.kind === "radio" || f.kind === "buttons") {
      const o = pickOption(f.options, use, loose);
      if (!o || wrongStatus(o)) return null;
      if (f.kind === "select") await at.selectOption({ label: o }).catch(() => at.selectOption({ index: f.options.indexOf(o) }));
      else if (f.kind === "radio") return (await tick(at.nth(f.options.indexOf(o)))) ? o : null;
      else await press(at.nth(f.options.indexOf(o)));
      return o;
    }
    if (f.kind === "checkboxes") {
      const picked = use.map((w) => pickOption(f.options, [w])).filter((x) => x !== null);
      for (const o of picked) if (!(await tick(at.nth(f.options.indexOf(o))))) return null;
      return picked.join("; ") || null;
    }
    if (f.kind === "date" && !/^\d{4}-\d\d-\d\d$/.test(use[0]!)) return null;
    await at.fill(use[0]!);
    if (f.kind === "text" && /[a-z]/i.test(use[0]!)) {
      // Some boxes quietly drop everything but digits, which would turn "$22 to $30" into 2230.
      await at.blur();
      await sleep(60);
      if (!/[a-z]/i.test(await at.inputValue())) { f.digits = true; await at.fill(""); return null; }
    }
    return use[0]!;
  };

  /** What would go into a question, worked out without touching the form. */
  const wouldBe = (f: Field, use: string[], loose: boolean): string | null => {
    if (f.kind === "checkboxes") return use.map((w) => pickOption(f.options, [w])).filter((x) => x !== null).join("; ") || null;
    if (!f.options.length) return use[0]!;
    const o = pickOption(f.options, use, loose);
    return o && !wrongStatus(o) ? o : null;
  };

  const showDocuments = (id: number) => {
    const d = o.documents.get(id);
    if (d.resume) live.resume = d.resume.data.content.entries.map((e) => ({ heading: fullHeading(e), lines: e.bullets }));
    if (d.letter) live.letter = d.letter.data.text.split("\n\n");
  };

  /**
   * Writes the resume and the letter side by side, since neither needs the other. The next job's are written while
   * another is on screen, so nothing is shown until its own turn comes.
   */
  const writeDocuments = async (job: ApplyJob, own: boolean) => {
    const onScreen = () => live.job?.id === job.id;
    const have = o.documents.get(job.id);
    const left = new Set<DocumentKind>();
    if (!have.resume) left.add("resume");
    if (!own && !have.letter) left.add("letter");
    const say = () => {
      if (!onScreen()) return;
      showDocuments(job.id);
      if (left.size) live.step = `Writing your ${left.size > 1 ? "resume and cover letter" : left.has("resume") ? "resume" : "cover letter"}`;
    };
    say();
    const names = new Map(sources(loadResume(`${o.dataDir}/master-resume.json`)).map((s) => [s.id, fullHeading(s)]));
    const showWriting: Record<DocumentKind, (json: string) => void> = {
      resume: (json) => {
        const groups = new Map<string, string[]>();
        for (const { id, text } of partialTexts(json)) {
          const heading = names.get(id?.split(".")[0] ?? "") ?? "";
          groups.set(heading, [...(groups.get(heading) ?? []), text]);
        }
        live.resume = [...groups].map(([heading, lines]) => ({ heading, lines }));
      },
      letter: (json) => { live.letter = partialTexts(json).map((t) => t.text); },
    };
    const done = await Promise.allSettled([...left].map(async (kind) => {
      await o.documents.make(job.id, kind, "", (json) => { if (onScreen()) showWriting[kind](json); });
      left.delete(kind);
      say();
    }));
    const failed = done.flatMap((d) => (d.status === "rejected" ? [d.reason as unknown] : []));
    if (failed.length) throw failed.find((e) => e instanceof ClaudeUnavailable) ?? failed[0];
  };

  /** The tailored bullets for one research position, in the order the resume lists them. */
  const positionBullets = (jobId: number, i: number): string[] => {
    const master = loadResume(`${o.dataDir}/master-resume.json`).experience.filter((e) => !e.heading)[i];
    const tailored = o.documents.get(jobId).resume?.data.content.entries.find((e) => master && fullHeading(e).includes(master.organization));
    return tailored?.bullets.length ? tailored.bullets : master?.bullets ?? [];
  };

  const planAnswers = async (frame: Frame, fields: Field[], job: ApplyJob, details: Details, noAi: boolean, own: boolean): Promise<Map<string, Plan>> => {
    const resume = loadResume(`${o.dataDir}/master-resume.json`);
    const letter = o.documents.get(job.id).letter?.data.text ?? "";
    const plans = new Map<string, Plan>();
    const open: Field[] = [];
    let atSchool = false;
    const separate = fields.some((f) => /^\W*(?:zip|postal|state|province)\b/i.test(f.label) && f.label.length < 40);
    for (const f of fields) {
      if (f.kind === "longtext" && /cover letter/i.test(f.label)) { plans.set(f.id, letter ? { use: [letter] } : { leave: "Write this one yourself" }); continue; }
      // Dropdowns hide their options until opened. Lists that search as you type are skipped.
      const entry = entryAnswer(f, resume, details, (i) => positionBullets(job.id, i));
      if (entry) { plans.set(f.id, entry); continue; }
      if ((f.widget === "dates" || f.kind === "date") && !f.section && /graduat|(?:complete|finish|receive) (?:your|the) (?:degree|studies)/i.test(f.label) && !/\b(?:start|begin|availab\w*)\b/i.test(f.label)) {
        // The resume gives a month, and these boxes want a day too.
        const day = startDate(resume.education.graduation)?.replace(/01$/, "15");
        plans.set(f.id, day ? { use: [day] } : { leave: "Your resume doesn't say" });
        continue;
      }
      if (f.widget === "dates" && /\b(?:start|availab\w*|begin)\b/i.test(f.label)) {
        const day = startDate(details.start ?? "");
        plans.set(f.id, day ? { use: [day] } : f.required ? { leave: "Add when you can start under Your details" } : { use: [] });
        continue;
      }
      if (f.required && asksApplied(f.label) && isWorkday(job.url) && o.store.hadAccount(new URL(job.url).host)) { plans.set(f.id, { leave: "You already had an account here, so you may have applied before. Answer this one yourself" }); continue; }
      const start = startAnswer(f, job, details);
      if (start) { plans.set(f.id, { use: [start] }); continue; }
      if (isSkills(f)) {
        const made = o.documents.get(job.id).resume?.data.content;
        const groups = made?.skills?.length ? made.skills.map((g) => g.items) : Object.values(resume.skills);
        plans.set(f.id, { use: relevantSkills(groups, `${job.title}\n${job.description}`, made?.entries.flatMap((e) => e.bullets) ?? []) });
        continue;
      }
      if (f.kind === "combobox" && f.widget !== "prompt" && !/^(?:what is )?(?:your |current )*(?:location|city|school|universit\w*|college|country|degree|discipline|major|field of study)\b|which (?:school|universit\w*|college)/i.test(f.label)) {
        f.options = await listed(frame, f);
      }
      if (/^\W*(?:school|university|college)\b/i.test(f.label)) atSchool = true;
      else if (/^\W*(?:company|employer|(?:job )?title)\b/i.test(f.label)) atSchool = false;
      if (atSchool && /^\W*start date/i.test(f.label)) {
        const started = enrolledIn(details, f.label);
        plans.set(f.id, started ? { use: started } : { leave: "Add when you started at Rutgers under Your details" });
        continue;
      }
      const pay = asksPay(f) ? payAnswer(f, job, details) : "";
      if (pay) { plans.set(f.id, { use: [pay] }); continue; }
      const p = ruleAnswer(f, details, resume, o.prefs().apply.agreeToRequired, separate);
      if (p && !("use" in p && !p.loose && !isPersonal(f.label) && saysMore(f.options, p.use))) { plans.set(f.id, p); continue; }
      if (own && asksOwnDraft(f)) { plans.set(f.id, { leave: "Read their AI rules for applicants, then answer this yourself" }); continue; }
      if (own && (f.kind === "longtext" || asksWhy(f, job.company))) { plans.set(f.id, { leave: "This employer wants you to write the first draft. Claude can polish it after" }); continue; }
      if (noAi) { plans.set(f.id, { leave: "Answer this one yourself, as the employer asks" }); continue; }
      // Workday already fills some of these from your account. Extras are only worth answering among the employer's own questions.
      if (isWorkday(frame.url()) && (f.value || (!f.required && f.kind !== "longtext" && !/question/i.test(workdayPage)))) { plans.set(f.id, { use: [] }); continue; }
      open.push(f);
    }
    // Only multiple-choice answers, which follow-up questions refer to. Typed ones include your name, email and phone.
    const answered = fields.flatMap((f) => { const p = plans.get(f.id); return p && "use" in p && p.use.length && f.options.length && !isPersonal(f.label) ? [{ label: f.label, answer: p.use[0]! }] : []; });
    const asked = await askAnswers(open, { ...job, letter, answered, details: withPay(job, details), resume, model: o.prefs().claude.documentModel, saved: o.store.answers(job.id) }, o.ask);
    // "Current role" stays unticked when the same entry was given an end date.
    fields.forEach((f, i) => {
      if (f.kind !== "checkboxes" || !/^\W*(?:current (?:role|position|job)|I (?:currently|still) work here)/i.test(f.label)) return;
      const ended = fields.slice(Math.max(0, i - 6), i + 7).some((e) => { const p = asked.get(e.id); return /^\W*end date/i.test(e.label) && p && "use" in p && p.use.length > 0; });
      if (ended) asked.set(f.id, { use: [], clear: true });
    });
    return new Map([...plans, ...asked]);
  };

  const transcript = (): { name: string; bytes: Buffer } | null => {
    for (const dir of [o.dataDir, o.filesDir]) {
      const file = dir && existsSync(dir) ? readdirSync(dir).find((n) => /transcript.*\.pdf$/i.test(n)) : undefined;
      if (file) return { name: `${(loadResume(`${o.dataDir}/master-resume.json`).contact.name ?? "").replace(/\s+/g, "_")}_Transcript.pdf`, bytes: readFileSync(`${dir}/${file}`) };
    }
    return null;
  };

  /** Which page of a Workday application is being filled. */
  let workdayPage = "";

  /** What a dropdown offers, read by opening it for a moment. */
  const listed = async (frame: Frame, f: Field): Promise<string[]> => {
    if (f.widget) await closeLists(frame);
    const box = frame.locator(`[data-jc="${f.id}"]`);
    // A menu that can't be opened is one question left without its choices, not a reason to give up on the whole form.
    if (isEightfold(frame.url())) await box.click({ timeout: 2500 }).catch(() => press(box)).catch(() => {});
    else await box.click();
    const list = (await options(frame, 1200, await choicesOf(frame, box))).filter((x) => x && !/^(?:select one|no (?:items|options|results))/i.test(x));
    if (f.widget) await frame.page().keyboard.press("Escape");
    else await box.press("Escape");
    return list;
  };

  /** Eightfold fills in boxes from the resume a little after it's uploaded. This waits for that, so it can't replace an answer later. */
  const readIn = async (frame: Frame): Promise<void> => {
    const filled = (): Promise<string> => frame.evaluate(`[...document.querySelectorAll("input, textarea")].filter((e) => !["file", "radio", "checkbox", "hidden"].includes(e.type)).map((e) => e.value).join("|")`).then(String, () => "");
    let last = await filled();
    let changed = false;
    for (let t = 0, same = 0; t < (o.pauseMs === undefined ? 12_000 : 3000) && !(changed && same >= 6); t += 250) {
      await sleep(250);
      const now = await filled();
      if (now === last) { same++; continue; }
      [last, changed, same] = [now, true, 0];
    }
  };

  /**
   * Attaches your resume on Eightfold. The page only takes it once the employer's terms are accepted, in a box that covers
   * the form. Ordinary privacy terms are accepted like the other required ones. Returns what was accepted, and why the
   * resume was left to you if it was.
   */
  const attachOnEightfold = async (frame: Frame, f: Field, pdf: { name: string; bytes: Buffer }): Promise<{ accepted: string | null; why: string | null }> => {
    const boxes = frame.locator('[role="dialog"]:visible, [aria-modal="true"]:visible');
    // Some employers put a welcome message over the form, and some a summary of what was read from the resume.
    const clear = async () => { for (const b of await boxes.all()) await b.locator('button[aria-label^="close" i]').first().evaluate((e) => (e as unknown as { click(): void }).click(), undefined, { timeout: 500 }).catch(() => {}); };
    const pageText = (): Promise<string> => frame.evaluate("document.body.innerText").then(String, () => "");
    await clear();
    // The site's own reply is what says whether it has the file.
    let taken: boolean | null = null;
    void frame.page().waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/resume_upload"), { timeout: 30_000 }).then((r) => { taken = r.ok(); }, () => { taken = false; });
    await frame.locator(`[data-jc="${f.id}"]`).setInputFiles({ name: pdf.name, mimeType: "application/pdf", buffer: pdf.bytes });
    const agree = frame.locator('#confirmUploadResume:visible, [data-test-id="confirm-upload-resume"]:visible').first();
    let accepted: string | null = null;
    while (taken === null) {
      if (stopper.signal.aborted) throw new Error("Stopped");
      await sleep(250);
      if (!accepted && await agree.count()) {
        const terms = boxes.filter({ has: agree }).last();
        // Parts that are folded away count too.
        const said = ((await terms.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ");
        const extra = extraTerms(said);
        if (extra || !o.prefs().apply.agreeToRequired) {
          await press(frame.locator('#cancelUploadResume:visible, [data-test-id="cancel-upload-resume"]:visible').first()).catch(() => clear());
          return { accepted, why: `Attach your resume yourself. To take it, this employer asks you to agree to ${extra ? `terms that include ${extra}` : "its privacy terms"}. Check the answers again afterwards, because the page fills some in from the resume` };
        }
        for (const b of await terms.locator('input[type="checkbox"]').all()) if (await b.isChecked()) await press(b);
        accepted = (await terms.getByRole("heading").first().innerText({ timeout: 500 }).catch(() => "")).trim() || "Privacy terms";
        await press(agree);
      }
    }
    if (taken) await readIn(frame);
    await clear();
    const now = await pageText();
    return { accepted, why: taken && now.includes(pdf.name) && !/upload failed/i.test(now) ? null : "Attach your resume yourself. The page didn't take the file from me" };
  };

  /** Fills in what's on the page. For a form you finish by hand, it only works out what would go in. */
  const fillForm = async (frame: Frame, job: ApplyJob, noAi: string | null, own: boolean): Promise<{ needs: Need[] } & Done> => {
    const hand = byHand(job.url);
    const filling = hand ? "Working out the answers" : "Filling in the form";
    const couldNot = hand ? "I couldn't work out an answer for this one" : "I couldn't fill this one in";
    const agreed: string[] = [];
    const guessed: string[] = [];
    const details = loadDetails(detailsPath);
    const needs: Need[] = noAi ? [{ label: "This employer asks applicants not to use AI", why: noAi }] : [];
    const handled = new Set<string>();
    const workday = isWorkday(frame.url());
    const name = (f: Field) => `${f.section ? `${f.section}: ` : ""}${f.label}`.replace(/\s*[*✱]\s*/g, " ").trim().replace(/^(.{3,}) \1$/, "$1").slice(0, 200).concat(f.options.some((o) => /consent/i.test(o)) && !/consent/i.test(f.label) ? `: ${f.options[0]}` : "") || "Unlabelled question";
    const shown = new Set<string>();
    const show = (f: Field, answer: string, yours: boolean) => { shown.add(name(f)); live.fields.push({ label: name(f), answer, yours }); };

    // Your name and contact details, in every form they could appear on the page. None of it goes to Claude.
    const person = loadResume(`${o.dataDir}/master-resume.json`).contact;
    const place = home(details);
    const contact = [...Object.values(person), ...(person.name ?? "").split(/\s+/), (person.phone ?? "").replace(/\D/g, ""), details.address ?? "", place.street, place.zip, place.full].filter(Boolean);
    /** Asks Claude about boxes the rules are stuck on. If it can't help right now, they are simply left for you. */
    const askAbout = async (stuck: Stuck[]): Promise<Map<string, Clue>> => {
      if (noAi || !stuck.length) return new Map();
      live.step = "Working out a question I don't recognise";
      const clues = await workOut(stuck, { title: job.title, company: job.company, model: o.prefs().claude.documentModel, saved: o.store.answers(job.id), contact }, o.ask).catch(() => new Map<string, Clue>());
      live.step = filling;
      return clues;
    };
    const stuckOn = (fields: Field[]) => Promise.all(fields.map(async (field) => ({ field, around: await textAround(frame, field).catch(() => "") })));

    // Uploads go first: some sites read the resume and overwrite the other answers.
    live.step = filling;
    const boxes = (await read(frame)).filter((x) => x.kind === "file");
    const atExperience = workday && /experience/i.test(await frame.locator('[data-automation-id="progressBarActiveStep"]').first().innerText({ timeout: 1000 }).catch(() => ""));
    const both = new Set(boxes.filter((x) => holdsBoth(x, boxes, atExperience)));
    // A draft from before can hold your resume where the cover letter goes.
    const mine = workday && !noAi && !own ? o.documents.pdf(job.id, "resume")?.name : undefined;
    const wrong = mine ? boxes.filter((x) => !both.has(x) && fileKind(x.label) === "letter" && x.value.includes(mine)) : [];
    for (const f of wrong) if (await emptyUpload(frame, f)) f.value = "";
    const uploads = boxes.filter((x) => !x.value || both.has(x));
    const fileClues = await askAbout(await stuckOn(uploads.filter((f) => f.required && !fileKind(f.label))));
    for (const f of uploads) {
      if (both.has(f) && !noAi) {
        const box = frame.locator(`[data-jc="${f.id}"]`);
        const several = await box.evaluate((e) => (e as unknown as { multiple: boolean }).multiple);
        const files = (own ? ["resume" as const] : ["resume" as const, "letter" as const]).map((k) => o.documents.pdf(job.id, k)).filter((p) => p !== null && !f.value.includes(p.name)).map((p) => p!);
        // With room for one file, it's the resume.
        const add = several ? files : f.value ? [] : files.slice(0, 1);
        if (add.length) {
          show(f, add.map((p) => p.name).join(" ; "), false);
          if (hand) continue;
          await box.setInputFiles(add.map((p) => ({ name: p.name, mimeType: "application/pdf", buffer: p.bytes })));
          await sleep(2500);
        }
        if (add.length || f.value) continue;
      }
      const kind = fileKind(f.label) ?? fileClues.get(f.id)?.file ?? null;
      const pdf = kind === "transcript" ? transcript() : kind && !noAi && !(own && kind === "letter") ? o.documents.pdf(job.id, kind) : null;
      if (!pdf) { if (f.required || kind === "resume") { needs.push({ label: name(f), why: kind === "transcript" ? "Attach your transcript. Save it as transcript.pdf in the project folder and I'll attach it from now on" : "Attach this file yourself" }); show(f, "", true); } continue; }
      if (kind === "resume" && isEightfold(job.url)) {
        const { accepted, why } = await attachOnEightfold(frame, f, pdf);
        if (accepted) agreed.push(accepted);
        if (why) needs.push({ label: name(f), why });
        show(f, why ? "" : pdf.name, why !== null);
        continue;
      }
      if (!hand) await frame.locator(`[data-jc="${f.id}"]`).setInputFiles({ name: pdf.name, mimeType: "application/pdf", buffer: pdf.bytes });
      show(f, pdf.name, false);
      if (!fileKind(f.label)) guessed.push(`${name(f)} (${pdf.name})`);
      if (!hand) await sleep(kind === "resume" ? 2500 : 800);
    }
    if (!workday && !hand) await addJobs(frame, positions(loadResume(`${o.dataDir}/master-resume.json`)).length);
    // Answering one question can reveal another, so the form is read again until nothing new shows up.
    for (let pass = 0; pass < 3; pass++) {
      const key = (f: Field) => `${f.kind}|${f.label}|${f.options.join()}`;
      const count = new Map<string, number>();
      const spot = new Map<Field, string>();
      const fresh = markFollowUps(await read(frame)).filter((f) => {
        const n = (count.get(key(f)) ?? 0) + 1;
        count.set(key(f), n);
        spot.set(f, `${key(f)}#${n}`);
        return f.kind !== "file" && !handled.has(`${key(f)}#${n}`) && !!handled.add(`${key(f)}#${n}`);
      });
      if (!fresh.length) break;
      /** Keeps what a question offered when no choice fitted, for working out why. */
      const noteChoices = (f: Field): void => { if (f.options.length) appendFileSync(`${o.dataDir}/workday-log.txt`, `${new Date().toLocaleString()} ${job.company}: No good match for “${name(f)}”. It offers: ${f.options.slice(0, 40).join("; ")}\n`); };
      /** Some sites redraw their boxes while they're being filled. This finds each one again by its question. */
      const find = async (f: Field): Promise<void> => {
        if (await frame.locator(`[data-jc="${f.id}"]`).count()) return;
        const seen = new Map<string, number>();
        const now = new Map<string, string>();
        for (const x of await read(frame)) { const n = (seen.get(key(x)) ?? 0) + 1; seen.set(key(x), n); now.set(`${key(x)}#${n}`, x.id); }
        for (const x of fresh) x.id = now.get(spot.get(x)!) ?? "gone";
      };
      const put = async (f: Field, use: string[], loose: boolean): Promise<string | null> => {
        if (hand) return wouldBe(f, use, loose);
        await find(f);
        const went = await fill(frame, f, use, loose).catch(() => null);
        if (went !== null || f.digits || (await frame.locator(`[data-jc="${f.id}"]`).count())) return went;
        await find(f);
        return fill(frame, f, use, loose).catch(() => null);
      };
      // A question with no readable label gets one, and then goes through the same rules as any other.
      const vague = fresh.filter((f) => f.required && !f.value && unclear(f));
      const clues = await askAbout(await stuckOn(vague));
      const mystery = new Map<string, string>();
      for (const f of vague) {
        const question = clues.get(f.id)?.question;
        if (!question) { mystery.set(f.id, "I couldn't tell what this one is asking"); continue; }
        shown.add(name(f));
        f.label = question;
        // Nothing is agreed to or signed on the strength of a guess, and personal questions stay with you.
        if (isAgreement(f) || isPersonal(question)) mystery.set(f.id, "Read this one and answer it yourself. The form doesn't label it clearly");
      }
      live.step = "Working out the answers";
      const plans = await planAnswers(frame, fresh.filter((f) => !mystery.has(f.id)), job, details, noAi !== null, own);
      live.step = filling;
      const misses: { f: Field; wanted: string }[] = [];
      const leave = (f: Field, why: string) => { needs.push({ label: name(f), why }); show(f, "", true); };
      // Settled before filling starts, because redrawing a page changes which box is which.
      const planned = fresh.map((f): [Field, Plan, boolean] => [f, mystery.has(f.id) ? { leave: mystery.get(f.id)! } : plans.get(f.id) ?? null, clues.has(f.id)]);
      for (const [f, p, helped] of planned) {
        if (stopper.signal.aborted) throw new Error("Stopped");
        if (p && "use" in p) {
          if (!p.use.length) {
            if (!p.clear) continue;
            if (hand) { show(f, f.value ? "Untick this" : "Leave this unticked", false); continue; }
            await find(f);
            if (await untick(frame, f).catch(() => false)) show(f, refuses(f.label) || /agree|consent|receive|retain|text|email|contact|updates|future/i.test(`${f.label} ${f.options.join(" ")}`) ? "Declined" : "Left unticked", false);
            else { needs.push({ label: name(f), why: "Untick this one. I couldn't" }); show(f, "", true); }
            continue;
          }
          const plain = f.digits;
          let went = await put(f, p.use, p.loose ?? false);
          if (went === null && f.digits && !plain && asksPay(f)) went = await put(f, [payAnswer(f, job, details)], false);
          if (went !== null) {
            if (isAgreement(f) && !refuses(went)) agreed.push(name(f));
            show(f, went, false);
            if (helped) guessed.push(`${name(f)} (${went})`);
            if (/^other\b/i.test(went) && /\bhear\b/i.test(f.label)) { if (!f.options.length && f.kind === "combobox") f.options = await listed(frame, f).catch(() => []); noteChoices(f); }
            if (!hand) await sleep(pause);
            continue;
          }
          // The answer is known, but none of the options is worded like it.
          if (f.required && !f.value && !noAi && (p.use.length === 1 || f.kind !== "checkboxes")) {
            if (!f.options.length && f.kind === "combobox") f.options = await listed(frame, f).catch(() => []);
            if (mayMatch(f, p.use[0]!, contact)) { misses.push({ f, wanted: p.use[0]! }); continue; }
          }
        }
        const why = p && "leave" in p ? p.leave : couldNot;
        if (workday && f.value) continue;
        if (f.required && p && !("leave" in p)) noteChoices(f);
        if (f.required || (!workday && p && "leave" in p && f.kind === "checkboxes")) leave(f, why);
      }
      const matches = await askAbout(misses.map(({ f, wanted }) => ({ field: f, around: "", wanted })));
      for (const [f, option] of misses.map(({ f }) => [f, matches.get(f.id)?.option] as const)) {
        const went = option ? await put(f, [option], false) : null;
        if (went === null) { noteChoices(f); leave(f, couldNot); continue; }
        if (/^other\b/i.test(went)) noteChoices(f);
        show(f, went, false);
        guessed.push(`${name(f)} (${went})`);
      }
    }
    // Nothing required is ever skipped without telling you.
    const told = new Set([...needs.map((n) => n.label), ...shown]);
    for (const f of await read(frame)) if (f.required && !f.value && !told.has(name(f))) { needs.push({ label: name(f), why: "This is required and still empty" }); show(f, "", true); }
    return { needs, agreed, guessed };
  };

  /** Opens a job's form and reads it over, without filling anything in. */
  const openForm = async (job: ApplyJob, page: Page): Promise<Opened> => {
    try {
      const url = formUrl(job.url);
      if (isEightfold(url)) {
        const rules = await readRules(page, new URL(url).origin);
        const refused = rules === null ? { why: "I couldn't check this employer's rules for programs. Try again later", always: false } : robotsAllow(rules, url.slice(new URL(url).origin.length)) ? undefined : { why: "This employer doesn't allow programs on its careers site, so apply from your own browser", always: true };
        if (refused) { if (page.isClosed()) throw new TabClosed(); return { page, url, status: 0, frame: null, own: false, noAi: null, refused }; }
      }
      const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const status = res?.status() ?? 0;
      // Some employers send you on to a site of their own, which has rules of its own.
      const moved = () => isEightfold(url) && !isEightfold(page.url());
      const frame = status < 400 && !moved() ? await findForm(page) : null;
      if (moved()) return { page, url, status, frame: null, own: false, noAi: null, refused: { why: "This employer's form is on its own site, so apply from your own browser", always: true } };
      // A posting that's gone sends you to the list of jobs, which has a place for a resume too. That isn't this job's form.
      if (isEightfold(url) && !/\/careers\/apply\b/.test(new URL(page.url()).pathname)) return { page, url, status, frame: null, own: false, noAi: null, refused: { why: "Their site went to its list of jobs instead of this form, which usually means the posting has closed", always: false } };
      if (!frame) return { page, url, status, frame, own: false, noAi: null };
      const first = await read(frame);
      const labels = first.map((f) => `${f.label}\n${f.help ?? ""}\n${f.options.join("\n")}`).join("\n");
      await frame.evaluate(HOLD);
      return { page, url, status, frame, own: first.some(asksOwnDraft), noAi: asksNoAi(`${job.description}\n${labels}`) };
    } catch (err) {
      const gone = await isGone(page, err);
      await page.close().catch(() => {});
      throw gone ? new TabClosed() : err;
    }
  };

  const sameJob = (j: { company: string; title: string }): string => `${companyKey(j.company)}|${titleKey(j.title)}`;
  /** What Start applying has left, leaving out the one being worked on: Best matches and saved jobs, then the strongest maybes. */
  const jobsLeft = (current?: ApplyJob): { first: ApplyJob[]; maybes: ApplyJob[] } => {
    const done = new Set([...o.store.applications(), ...(current ? [current] : [])].map(sameJob));
    // The same job can be posted more than once.
    const fresh = (jobs: ApplyJob[]) => jobs.filter((j) => !done.has(sameJob(j)) && done.add(sameJob(j)));
    const from = o.prefs().apply.maybesFrom;
    return { first: fresh(o.store.jobsToApply(password.saved)), maybes: from === null ? [] : fresh(o.store.maybesToApply(password.saved, from)) };
  };
  const bestLeft = (current?: ApplyJob): ApplyJob | null => { const { first, maybes } = jobsLeft(current); return first[0] ?? maybes[0] ?? null; };
  const counts = () => { const { first, maybes } = jobsLeft(); return { remaining: first.length + maybes.length, maybes: maybes.length, maybesFrom: o.prefs().apply.maybesFrom }; };

  /**
   * Opens the next job behind this one and has its resume and letter written while this form is filled in. The form is
   * opened first because it can ask for no AI, and then nothing is written. Workday forms are behind a sign-in, so those wait their turn.
   */
  const getAhead = (current: ApplyJob): void => {
    const job = wanted[0] !== undefined ? o.store.applyJob(wanted[0]) : all && !(live.batch && live.batch.done + picked.size >= live.batch.of) ? bestLeft(current) : null;
    if (ahead && ahead.id !== job?.id) dropAhead();
    const room = makeRoom || tabs.size + (tabs.has(current.id) ? 1 : 2) <= places();
    if (ahead || !job || job.id === current.id || isWorkday(job.url) || !room || freemem() < LOW_MEMORY || !context || stopper.signal.aborted) return;
    const opened = tabBehind(context).then((page) => openForm(job, page));
    ahead = { id: job.id, opened };
    // Whatever goes wrong here comes up again, and is dealt with, when it's this job's turn.
    void opened.then((got) => (got.frame && got.noAi === null ? writeDocuments(job, got.own) : undefined)).catch(() => {});
  };
  /** The form opened ahead of time, if it's this job's and still good. */
  const takeAhead = async (id: number): Promise<Opened | null> => {
    if (ahead?.id !== id) return null;
    const { opened } = ahead;
    ahead = null;
    const got = await opened.catch(() => null);
    if (!got || got.page.isClosed()) return null;
    if (!got.frame || got.frame.isDetached()) { await got.page.close().catch(() => {}); return null; }
    if (!byHand(got.url)) await got.page.bringToFront().catch(() => {});
    return got;
  };

  const prepare = async (job: ApplyJob): Promise<void> => {
    const hand = byHand(job.url);
    Object.assign(live, { job: { id: job.id, title: job.title, company: job.company, byHand: hand }, step: "Opening the application", resume: [], letter: [], fields: [] });
    tabs.get(job.id)?.close().catch(() => {});
    const { page, url, status, frame, own, noAi, refused } = (await takeAhead(job.id)) ?? (await openForm(job, hand ? await tabBehind(await browser()) : await (await browser()).newPage()));
    try {
      if (!frame) {
        const text = await page.locator("body").innerText().catch(() => "");
        const wall = isEightfold(url) && /create an account|sign in (?:using|with)/i.test(text);
        if (wall || refused?.always) o.store.leaveToYou(new URL(url).hostname);
        const seen = refused || wall ? "other" : interpretPage({ status, frames: [{ title: await page.title(), text, ld: [] }] }, job.title).kind;
        if (seen === "closed") o.store.closeJob(job.id);
        o.store.saveApplication(job.id, { state: "failed", url, needs: [], note: refused?.why ?? (wall ? "This employer wants you to sign in before it shows the form, so apply from your own browser" : seen === "closed" ? "The posting has closed" : seen === "blocked" ? "The site refused, so apply from your own browser" : "I couldn't find a form on this page") }, Date.now());
        await page.close();
        return;
      }
      if (!noAi) await writeDocuments(job, own);
      getAhead(job);
      const { needs, ...done } = await fillForm(frame, job, noAi, own);
      mkdirSync(`${o.dataDir}/documents`, { recursive: true });
      if (hand) {
        await record(page, job);
        o.store.saveApplication(job.id, { state: "ready", url, needs, note: noteOf(done) }, Date.now());
        live.prepared++;
        live.step = "Set aside for you to finish in your normal browser";
        await page.close();
        return;
      }
      await frame.evaluate(RELEASE);
      // Your record of what was filled in, and a way to look it over from the app.
      await page.screenshot({ path: `${o.dataDir}/documents/${job.id}-form.png`, fullPage: true }).catch(() => {});
      o.store.saveApplication(job.id, { state: "ready", url, needs, note: noteOf(done) }, Date.now());
      await record(page, job);
      tabs.set(job.id, page);
      page.on("close", () => { if (tabs.get(job.id) === page) tabs.delete(job.id); });
      live.prepared++;
      live.step = "Ready for you to check and submit";
      await sleep(pause * 10);
    } catch (err) {
      const gone = await isGone(page, err);
      await page.close().catch(() => {});
      throw gone ? new TabClosed() : err;
    }
  };

  /** Workday applications waiting for you on one of their pages, and what was agreed to before that. */
  const paused = new Map<number, { page: string; number: number; done: Done; /** Whether the employer's questions have been reached. */ asked: boolean }>();
  /** What was agreed to on each open Workday form, and how often it has been signed in to again. */
  const filled = new Map<number, { done: Done; signIns: number }>();

  /**
   * Whether Workday's "you've already applied" means the form filled in here was sent. It has to have reached Review with
   * nothing left for you, and the page has to be about the same job and not a question that only mentions it.
   */
  const wasSent = (id: number, page: Page, at: Step): boolean => {
    const a = o.store.applications().find((x) => x.jobId === id);
    const job = a && new URL(a.url).pathname.replace(/\/apply(?:\/.*)?$/, "").split("/").at(-1);
    return at.kind === "applied" && at.number === 0 && !!job && page.url().includes(job) && (a.state === "ready" || a.state === "signin") && !a.needs.length && existsSync(`${o.dataDir}/documents/${id}-form.png`);
  };

  /** Fills a Workday application page by page. Stops for signing in, for anything only you can answer, and at Review. */
  const prepareWorkday = async (job: ApplyJob): Promise<void> => {
    const before = paused.get(job.id);
    const resumed = before ? tabs.get(job.id) : undefined;
    paused.delete(job.id);
    Object.assign(live, { job: { id: job.id, title: job.title, company: job.company, byHand: false }, step: resumed ? "Carrying on with the application" : "Opening the application", resume: [], letter: [], fields: [] });
    const url = workdayApplyUrl(job.url);
    const origin = new URL(url).origin;
    const fail = (note: string) => o.store.saveApplication(job.id, { state: "failed", url, needs: [], note }, Date.now());
    if (!resumed) tabs.get(job.id)?.close().catch(() => {});
    const page = resumed ?? await (await browser()).newPage();
    if (!resumed) {
      const rules = await readRules(page, origin);
      if (rules === null || !workdayAllows(rules, url)) {
        if (page.isClosed()) throw new TabClosed();
        await page.close().catch(() => {});
        return fail(rules === null ? "I couldn't check this employer's rules for programs. Try again later" : "This employer doesn't allow programs on its Workday site, so apply from your own browser");
      }
    }
    const done: Done = resumed ? before!.done : { agreed: [], guessed: [] };
    filled.set(job.id, { done, signIns: resumed ? filled.get(job.id)?.signIns ?? 0 : 0 });
    /** Whether the form is open without an account. Null until that's been looked at. */
    let guest: boolean | null = null;
    const keep = async (state: "ready" | "signin", needs: Need[], note: string, step: string) => {
      if (await isGone(page, note)) throw new TabClosed();
      mkdirSync(`${o.dataDir}/documents`, { recursive: true });
      if (state === "ready") await page.screenshot({ path: `${o.dataDir}/documents/${job.id}-form.png`, fullPage: true }).catch(() => {});
      o.store.saveApplication(job.id, { state, url, needs, note: [note, state === "ready" && guest ? GUEST : "", noteOf(done)].filter(Boolean).join(" ") }, Date.now());
      await record(page, job);
      if (tabs.get(job.id) !== page) { tabs.set(job.id, page); page.on("close", () => { if (tabs.get(job.id) === page) { tabs.delete(job.id); paused.delete(job.id); filled.delete(job.id); } }); }
      live.step = step;
      await sleep(pause * 5);
    };
    let signedIn = false;
    let reloaded = false;
    const refused = new Set<string>();
    let askedAll = resumed ? before!.asked : false;
    const pauseAt = async ({ name, number }: Step, needs: Need[]) => {
      paused.set(job.id, { page: name, number, done, asked: askedAll });
      await keep("ready", needs, `Stopped at “${name}”. Finish that page and press Save and Continue, and I'll carry on from the next one.`, `Waiting for you at “${name}”`);
    };
    try {
      if (!resumed) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      for (let i = 0; i < 18; i++) {
        const at = await stepOf(page);
        if (stopper.signal.aborted) throw new Error("Stopped");
        const inside = at.kind === "form" || at.kind === "review" || at.kind === "assessment";
        // Some employers let you apply without an account. Workday then keeps nothing, and a form left open too long is lost, so the account comes first.
        const unsigned = inside && guest === null && !signedIn && !resumed && password.saved && await openSignIn(page);
        if (at.kind === "signin" || unsigned) {
          let why = "Save a Workday password in the app and I'll do this part for you.";
          const secret = signedIn ? null : await password.read();
          if (secret) {
            signedIn = true;
            const host = new URL(url).host;
            const note = (what: string): void => { appendFileSync(`${o.dataDir}/workday-log.txt`, `${new Date().toLocaleString()} ${job.company}: ${hideContact(what, [loadResume(`${o.dataDir}/master-resume.json`).contact.email ?? "", secret])}\n`); };
            const failed = await signIn(page, {
              url, company: job.company, email: loadResume(`${o.dataDir}/master-resume.json`).contact.email ?? "", password: secret,
              known: o.store.hasAccount(host), settled: !unsigned && o.store.hasSignIn(host), agree: o.prefs().apply.agreeToRequired,
              created: () => o.store.addAccount(host), agreed: (what) => { done.agreed.push(what); }, say: (step) => { live.step = step; },
              heard: note,
              renew: async (since) => {
                const why = await openReset(page.context(), host, job.company, since, secret, note, o.mailWaitMs ?? (o.pauseMs === undefined ? 180_000 : 15_000), o.pauseMs === undefined ? 8000 : 300);
                if (!why) { done.reset = job.company; o.store.addOlderAccount(host); }
                return why;
              },
              verify: (since, waitMs = 180_000) => openVerification(page.context(), host, job.company, since, o.mailWaitMs ?? (o.pauseMs === undefined ? waitMs : 15_000), o.pauseMs === undefined ? 8000 : 300),
            }).catch((err: unknown) => (err instanceof Error ? err.message.split("\n")[0]! : "Signing in didn't work"));
            // Signing in from the top of the page, or after being signed out, can end somewhere other than the application.
            if (!failed && (unsigned || !/\/apply(?:\/|$)/.test(new URL(page.url()).pathname))) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
            if (!failed) continue;
            why = `I couldn't sign in for you. ${failed.replace(/[.\s]+$/, "")}.`;
          }
          paused.set(job.id, { page: unsigned ? "Sign in" : at.name, number: 0, done, asked: askedAll });
          return await keep("signin", [], `Sign in or create your ${job.company} account in the Chrome window, and I'll carry on once you're in. ${why}`, `Waiting for you to sign in to ${job.company}`);
        }
        if (at.kind === "applied") {
          const sent = wasSent(job.id, page, at);
          if (sent) o.store.markApplication(job.id, "submitted", Date.now());
          else fail("Workday says you've already applied for this job. If you sent it, press I submitted it");
          live.step = sent ? "Workday says you've already applied, so it's in the Applied tab" : "Workday says you've already applied";
          tabs.delete(job.id);
          await page.close();
          return;
        }
        if (at.kind === "sent") { o.store.markApplication(job.id, "submitted", Date.now()); return; }
        if (at.kind === "loading") {
          if (/^\s*security check\b|verify (?:that )?you(?:'re| are) (?:a )?human|unusual traffic|access denied/i.test((await page.locator("body").innerText().catch(() => "")).slice(0, 600))) {
            await page.close().catch(() => {});
            return fail("Their site put up a security check, so apply from your own browser");
          }
          mkdirSync(`${o.dataDir}/documents`, { recursive: true });
          await page.screenshot({ path: `${o.dataDir}/documents/${job.id}-stuck.png` }).catch(() => {});
          appendFileSync(`${o.dataDir}/workday-log.txt`, `${new Date().toLocaleString()} ${job.company}: “${at.name || "no page name"}” didn't load${reloaded ? " again" : ", so I opened the application again"}\n`);
          if (reloaded) throw new Error("The Workday page didn't load");
          // What was filled in so far is saved as a draft, so opening it again picks up from there.
          reloaded = true;
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
          continue;
        }
        if (inside) guest ??= await isGuest(page);
        if (!guest) o.store.addSignIn(new URL(url).host);
        // An assessment is about you, so nothing on it is pressed or answered.
        if (at.kind === "assessment") return await pauseAt(at, [{ label: at.name, why: "This is an assessment, so take it yourself. Then press Save and Continue, and I'll carry on" }]);
        if (at.kind === "review" && !askedAll) {
          askedAll = true;
          if (await backToQuestions(page)) continue;
        }
        if (at.kind === "review") {
          // The answers appear a moment after the page does, and the picture should show them.
          await page.waitForFunction("document.body.innerText.length > 1500", null, { timeout: 5000 }).catch(() => {});
          await settle(page);
          await keep("ready", [], "", "Ready for you to check and submit");
          live.prepared++;
          return;
        }
        const frame = page.mainFrame();
        workdayPage = at.name;
        await settle(page);
        askedAll ||= /question/i.test(at.name);
        if (/experience/i.test(at.name)) await addEntries(page, loadResume(`${o.dataDir}/master-resume.json`));
        const fields = await read(frame);
        const own = fields.some(asksOwnDraft);
        const noAi = asksNoAi(`${job.description}\n${fields.map((f) => `${f.label}\n${f.options.join("\n")}`).join("\n")}`);
        if (!noAi) await writeDocuments(job, own);
        getAhead(job);
        const got = await fillForm(frame, job, noAi, own);
        for (const k of ["agreed", "guessed"] as const) done[k] = [...new Set([...done[k], ...got[k]])];
        if (got.needs.length) return await pauseAt(at, got.needs);
        live.step = "Going to the next page";
        const next = await saveAndContinue(page);
        // A page can still have been loading, so a refused one is filled once more before you're asked.
        if (!next.moved && !refused.has(at.name)) { refused.add(at.name); continue; }
        if (!next.moved) return await pauseAt(at, [{ label: at.name, why: `Workday didn't accept this page: ${next.why}` }]);
      }
      throw new Error("This application has more pages than expected");
    } catch (err) {
      const gone = await isGone(page, err);
      await page.close().catch(() => {});
      throw gone ? new TabClosed() : err;
    }
  };

  /** Workday signs you out of a form that's left open. It's signed in to again in the same tab, where its saved draft opens. */
  const signedOut = (id: number): void => {
    const a = o.store.applications().find((x) => x.jobId === id);
    if (a?.state !== "ready") return;
    const was = filled.get(id) ?? { done: { agreed: [], guessed: [] }, signIns: 0 };
    paused.set(id, { page: "Sign in", number: 0, done: was.done, asked: paused.get(id)?.asked ?? true });
    // After you press Stop, nothing starts by itself.
    if (password.saved && was.signIns < SIGN_INS && !(stopper.signal.aborted && !live.running)) {
      filled.set(id, { ...was, signIns: was.signIns + 1 });
      wanted.push(id);
      begin(false);
    } else o.store.saveApplication(id, { state: "signin", url: a.url, needs: a.needs, note: `Workday signed you out because this was left open. Your answers are saved there. Press Sign in again, or sign in yourself in the Chrome window, and I'll carry on. ${noteOf(was.done)}`.trim() }, Date.now());
  };

  /** Notices when you've submitted a form, from the page's own confirmation. */
  const watch = async () => {
    for (const [id, page] of tabs) {
      if (isWorkday(page.url())) {
        const at = await stepNow(page).catch(() => null);
        const stopped = paused.get(id);
        if (at && (at.kind === "sent" || wasSent(id, page, at))) { o.store.markApplication(id, "submitted", Date.now()); tabs.delete(id); paused.delete(id); }
        // You've signed in or finished the page, so it carries on. Going back to change something doesn't count.
        else if (stopped && at && (at.kind === "form" || at.kind === "review") && at.number > stopped.number && at.name !== stopped.page && !wanted.includes(id)) { wanted.unshift(id); begin(false); }
        else if (at?.kind === "signin" && stopped?.number !== 0 && !wanted.includes(id) && !(live.running && live.job?.id === id)) signedOut(id);
        continue;
      }
      const seen = (await Promise.all(page.frames().map((f) => f.evaluate(`({ form: !!document.querySelector("input[type=file]"), text: document.body.innerText.slice(0, 60000) })`).catch(() => null)))) as ({ form: boolean; text: string } | null)[];
      const sent = SENT_URL.test(page.url()) || seen.some((s) => s && !s.form && SENT.test(s.text.slice(0, 4000)));
      if (sent) { o.store.markApplication(id, "submitted", Date.now()); tabs.delete(id); }
      else if (seen.some((s) => s && CHECK_FAILED.test(s.text))) o.store.addNote(id, CHECK_NOTE, Date.now());
    }
  };
  setInterval(() => void watch().catch(() => {}), 3000).unref();

  /** Closes the oldest filled form that you haven't changed, or used in the last ten minutes. */
  const closeOldest = async (): Promise<boolean> => {
    for (const [id, page] of tabs) {
      const state = await Promise.all(page.frames().map((f) => f.evaluate("!!window.__changed || Date.now() - (window.__seen ?? 0) < 600000").catch(() => false)));
      if (state.some(Boolean)) continue;
      tabs.delete(id);
      paused.delete(id);
      await page.close().catch(() => {});
      return true;
    }
    return false;
  };

  /** Keeps what was filled in, next to the picture, so it can be looked over later. */
  const record = async (page: Page, job: ApplyJob): Promise<void> => {
    await Promise.all(page.frames().map((f) => f.evaluate(WATCH).catch(() => {})));
    writeFileSync(`${o.dataDir}/documents/${job.id}-fields.json`, JSON.stringify({ job: job.title, company: job.company, seconds: Math.round((Date.now() - began) / 1000), fields: live.fields }, null, 1));
  };
  let began = 0;

  /** Whether the next one asked for can go ahead with every place taken: its form is already open, or it's one that's only read. */
  const needsNoPlace = (): boolean => {
    const id = wanted[0];
    if (id === undefined) return false;
    if (tabs.has(id)) return true;
    const job = o.store.applyJob(id);
    return job !== null && byHand(job.url);
  };

  const wait = async (until: () => boolean) => { while (!until() && !stopper.signal.aborted) await sleep(500); };

  const run = async () => {
    const failures = { inARow: 0 };
    while (!stopper.signal.aborted) {
      if (!wanted.length && !all) break;
      if (!wanted.length && batchDone()) { live.step = `Done: ${live.batch!.of === 1 ? "1 application is" : `${live.batch!.of} applications are`} ready for you`; break; }
      if (isFull() && !needsNoPlace()) {
        if (makeRoom && await closeOldest()) continue;
        live.step = `${tabs.size} forms are waiting for you${tabs.size < places() ? " and this PC is low on memory" : ""}. I'll continue when you submit or close one`;
        await wait(() => !isFull() || needsNoPlace());
        continue;
      }
      const id = wanted.shift();
      const job = id ? o.store.applyJob(id) : bestLeft();
      if (!job) { live.step = id ? "That job's form isn't one I can fill yet" : "Done: there are no more Best matches, saved jobs or strong maybes that I can fill in"; if (id) continue; break; }
      began = Date.now();
      if (!id) picked.add(job.id);
      try {
        await (isWorkday(job.url) ? prepareWorkday(job) : prepare(job));
        failures.inARow = 0;
        // One that couldn't be prepared, such as a closed posting, doesn't use up a place in the batch.
        if (picked.delete(job.id) && live.batch && o.store.applications().find((a) => a.jobId === job.id)?.state !== "failed") live.batch.done++;
      } catch (err) {
        // Closing the whole window stops everything, and is noticed a moment after its tabs are gone.
        if (err instanceof TabClosed) for (let i = 0; i < 15 && !stopper.signal.aborted; i++) await sleep(100);
        if (stopper.signal.aborted) break;
        if (err instanceof ClaudeUnavailable && err.until) {
          wanted.unshift(job.id);
          Object.assign(live, { step: "Waiting for your Claude plan's limit to reset", note: err.message, waitingUntil: err.until });
          await wait(() => Date.now() > err.until! + 30_000);
          Object.assign(live, { note: "", waitingUntil: null });
          continue;
        }
        picked.delete(job.id);
        if (err instanceof ClaudeUnavailable) throw err;
        if (err instanceof TabClosed) {
          const before = o.store.applications().find((a) => a.jobId === job.id)?.state;
          if (before === "ready" || before === "signin") o.store.addNote(job.id, `${err.message}.`, Date.now());
          else if (!before || before === "failed") o.store.saveApplication(job.id, { state: "failed", url: formUrl(job.url), needs: [], note: err.message }, Date.now());
          continue;
        }
        o.store.saveApplication(job.id, { state: "failed", url: formUrl(job.url), needs: [], note: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : String(err) }, Date.now());
        if (++failures.inARow >= 4) throw new Error("Four applications in a row failed, so I stopped. The last reason is in the list below.");
      }
    }
  };

  /** Gets going, or lets the work already under way pick up what was added. */
  const begin = (everything: boolean, count: number | null = null): void => {
    const batch = everything && count ? { done: 0, of: count } : null;
    if (live.running) { if (everything && !all) { all = true; live.batch = batch; } return; }
    all = everything;
    picked.clear();
    stopper = new AbortController();
    Object.assign(live, idle(), { running: true, step: "Starting", batch });
    void run().then(() => { if (stopper.signal.aborted) live.step = "Stopped"; }).catch((err: unknown) => { live.step = "Stopped"; live.note = err instanceof Error ? err.message : String(err); }).finally(() => { dropAhead(); live.running = false; live.waitingUntil = null; });
  };

  return {
    /** Saves your Workday password, or forgets it when it's empty. */
    async savePassword(p: string): Promise<void> {
      await password.save(p);
      // Applications waiting at a sign-in page can go on now.
      if (p) for (const [id, at] of paused) if (at.number === 0 && tabs.has(id) && !wanted.includes(id)) { wanted.push(id); begin(false); }
    },
    /** Opens Gmail in the app's Chrome for you to sign in to. Says why not if it can't. */
    async connectMail(): Promise<string | null> {
      if (mailOpen) return "The Gmail window is already open";
      if (live.running || tabs.size) return "Finish or close the open application forms first";
      await context?.close().catch(() => {});
      context = null;
      mailOpen = true;
      try { openForSignIn(resolve(`${o.dataDir}/browser-profile`), () => { mailOpen = false; }); } catch (err) { mailOpen = false; return (err as Error).message; }
      return null;
    },
    /** Starts going through the postings, as many as `count` or all of them, or adds one job to the front of the line. */
    start(jobId?: number, count: number | null = null): boolean {
      if (jobId) { wanted.push(jobId); const f = filled.get(jobId); if (f) f.signIns = 0; }
      else if (live.running && all) return false;
      begin(jobId === undefined, count);
      return true;
    },
    /** Goes through these jobs in order, closing filled forms when there are too many open. */
    startList(jobIds: number[]): void {
      wanted.push(...jobIds.filter((id) => !wanted.includes(id)));
      makeRoom = true;
      begin(false);
    },
    stop() { stopper.abort(); wanted.length = 0; makeRoom = false; },
    /**
     * Reads Gmail for what employers sent after you applied, and moves statuses along. It uses the form window when it's
     * open, in a tab behind the one showing, and otherwise a hidden Chrome that closes when it's done.
     */
    async checkMail(dryRun = false): Promise<MailCheck> {
      if (mail.running) return mail;
      if (mailOpen) return { ...mail, error: "The Gmail sign-in window is open. Close it, then try again" };
      Object.assign(mail, { running: true, error: null });
      const work = (async () => {
        let own: BrowserContext | null = null;
        let tab: Page | null = null;
        try {
          if (context) tab = await tabBehind(context);
          else {
            own = await (o.launch?.() ?? chromium.launchPersistentContext(`${o.dataDir}/browser-profile`, { channel: "chrome", headless: true, chromiumSandbox: true, ...KEYCHAIN }));
            tab = own.pages()[0] ?? (await own.newPage());
            // Gmail turns away a browser that calls itself headless.
            const cdp = await own.newCDPSession(tab);
            const { userAgent } = await cdp.send("Browser.getVersion");
            await cdp.send("Network.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome") });
          }
          const { prefs } = o;
          const got = await checkFollowUps({ store: o.store, ask: o.ask, model: prefs().claude.model, settings: prefs().followUps, tab, dryRun, log: (line) => console.log(`Email: ${line}`) });
          const now = Date.now();
          Object.assign(mail, { at: now, looked: got.looked, changed: got.changed, unclear: got.unclear, error: got.signedOut ? "Gmail isn't signed in to the app's Chrome. Press Connect Gmail in the Apply tab" : null });
          if (!dryRun) o.store.finishMailCheck(now, { looked: got.looked, changed: got.changed, unclear: got.unclear, error: mail.error });
        } catch (err) {
          mail.error = (err as Error).message.split("\n")[0]!;
        } finally {
          if (own) await own.close().catch(() => {});
          else await tab?.close().catch(() => {});
          mail.running = false;
        }
      })();
      reading = context ? null : work;
      await work;
      reading = null;
      return mail;
    },
    mailState: (): MailCheck => mail,
    state: () => ({ live, plan: o.plan, mail, mailOn: o.prefs().followUps.enabled, account: { email: loadResume(`${o.dataDir}/master-resume.json`).contact.email ?? "", password: password.saved, mailOpen }, details: loadDetails(detailsPath), applications: o.store.applications().map((a) => ({ ...a, open: tabs.has(a.jobId), byHand: byHand(a.url), pictured: existsSync(`${o.dataDir}/documents/${a.jobId}-form.png`), answered: existsSync(`${o.dataDir}/documents/${a.jobId}-fields.json`), old: tooOld(a.type, a.postedAt, o.prefs(), Date.now()) })), ...counts() }),
    saveDetails: (given: Record<string, unknown>) => saveDetails(detailsPath, given),
    /** What went into the form, in its order, for finishing it by hand somewhere else. */
    async answers(jobId: number): Promise<{ fields: Live["fields"] } | null> {
      const saved = await readFile(`${o.dataDir}/documents/${jobId}-fields.json`, "utf8").catch(() => null);
      return saved ? { fields: (JSON.parse(saved) as { fields: Live["fields"] }).fields } : null;
    },
    /** A picture of the form as it was filled in. */
    picture: (jobId: number): Promise<Buffer | null> => readFile(`${o.dataDir}/documents/${jobId}-form.png`).catch(() => null),
    async show(jobId: number): Promise<boolean> { const p = tabs.get(jobId); if (p) await p.bringToFront(); return !!p; },
    mark(jobId: number, state: "submitted" | "skipped" | "ready"): void {
      o.store.markApplication(jobId, state, Date.now());
      const p = tabs.get(jobId);
      tabs.delete(jobId);
      void p?.close().catch(() => {});
    },
    close: async () => { stopper.abort(); await context?.close(); },
  };
}
export type Applier = ReturnType<typeof createApplier>;
