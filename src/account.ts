/**
 * Your Workday accounts: the password you saved, signing in or creating an account with it, and the link in the
 * verification email. The password is encrypted by Windows for your login on this PC and is only ever typed into
 * a Workday sign-in form. It is never logged, shown, or sent to Claude.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Page, Response } from "playwright-core";
import { isWorkday, stepNow, stepOf } from "./workday.ts";

/** Runs a line of PowerShell. What it works on goes in through stdin, so it never shows up in a process list. */
function powershell(command: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    p.on("error", () => reject(new Error("Windows couldn't protect the password")));
    p.on("close", (code) => (code === 0 && out.trim() ? resolve(out.trim()) : reject(new Error("Windows couldn't protect the password"))));
    p.stdin.end(input);
  });
}
const LOCK = "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); ConvertTo-SecureString $t -AsPlainText -Force | ConvertFrom-SecureString";
const UNLOCK = "$s = [Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Net.NetworkCredential]::new('', $s).Password))";

/** What Workday wants in a password, or null if this one will do. */
export function passwordProblem(p: string): string | null {
  const missing = [p.length < 8 && "8 characters", !/\d/.test(p) && "a number", !/[a-z]/.test(p) && "a lowercase letter", !/[A-Z]/.test(p) && "an uppercase letter", !/[^A-Za-z0-9\s]/.test(p) && "a symbol"].filter(Boolean);
  return missing.length ? `Workday wants at least ${missing.join(", ")}` : null;
}

export class SavedPassword {
  private path: string;
  constructor(path: string) { this.path = path; }
  get saved(): boolean { return existsSync(this.path); }
  async save(password: string): Promise<void> {
    if (!password) { rmSync(this.path, { force: true }); return; }
    const problem = passwordProblem(password);
    if (problem) throw new Error(problem);
    writeFileSync(this.path, await powershell(LOCK, Buffer.from(password, "utf8").toString("base64")));
  }
  async read(): Promise<string | null> {
    return this.saved ? Buffer.from(await powershell(UNLOCK, readFileSync(this.path, "utf8")), "base64").toString("utf8") : null;
  }
}

const part = (page: Page, id: string) => page.locator(`[data-automation-id="${id}"]:visible`).first();
/** Types into a sign-in box. The browser's own error would repeat what was typed, so it is replaced. */
async function put(page: Page, id: string, value: string): Promise<void> {
  try { await part(page, id).fill(value, { timeout: 5000 }); } catch { throw new Error("Workday's sign-in form looks different from what I know"); }
}
/** Workday lays a clear cover over some of these buttons, and then the click has to land on that. */
/** Types into several boxes and checks they kept it. Workday can redraw the page just after it appears, which empties them. */
async function putAll(page: Page, boxes: [id: string, value: string][]): Promise<void> {
  for (let i = 0; i < 5; i++) {
    for (const [id, value] of boxes) await put(page, id, value);
    await sleep(600);
    const kept = await Promise.all(boxes.map(([id, value]) => part(page, id).inputValue({ timeout: 2000 }).then((v) => v === value, () => false)));
    if (kept.every(Boolean)) return;
  }
  throw new Error("Workday's sign-in boxes kept emptying themselves");
}
async function press(page: Page, id: string): Promise<void> {
  const b = part(page, id);
  try { await b.click({ timeout: 1500 }); } catch { await b.locator("xpath=..").click({ timeout: 3000 }); }
}

const VERIFY = /account verification|verify your (?:account|e-?mail|candidate)|verification (?:e-?mail|link|message)|(?:e-?mail|link) (?:has been |was |is )?(?:being )?sent|check your (?:e-?mail|inbox)|activate your account|(?:not|n't|must be|needs? to be)(?: been)?(?: yet)? (?:verified|activated)/i;
const EXISTS = /already (?:exists?|in use|registered|have an account|been used|associated)|account (?:already )?exists/i;
const CAPTCHA = 'iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha.com"], iframe[src*="challenges.cloudflare.com"], iframe[src*="arkoselabs"]';

const content = (page: Page): Promise<string> => page.locator('[data-automation-id="signInContent"]').first().innerText({ timeout: 200 }).catch(() => "");
/**
 * The sentences that weren't on the page before the button was pressed. Some employers always show a notice such as
 * "check your email to verify your account", which says nothing about what just happened. Spaces are ignored, because
 * Workday runs the lines together while it hides the page.
 */
export function newWords(now: string, before: string): string {
  const bare = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const standing = bare(before);
  return now.split(/[.!?\n]+/).filter((s) => bare(s) && !standing.includes(bare(s))).join(". ");
}

/** "Sign In" at the top of the page. It's only there while you're signed out. */
const signInButton = (page: Page) => page.locator('[data-automation-id="utilityButtonSignIn"]:visible, button:visible, a:visible, [role="button"]:visible').filter({ hasText: /^\s*sign in\s*$/i }).first();
/** Whether an application is open without an account. The button can show for a moment before Workday works out who you are, so it has to stay. */
export async function isGuest(page: Page): Promise<boolean> {
  for (let i = 0; i < 4; i++) { if (!(await signInButton(page).count().catch(() => 0))) return false; await sleep(400); }
  return true;
}
/** From an application that's open without an account, goes to the sign-in form. False when it isn't one, or the form doesn't come up. */
export async function openSignIn(page: Page): Promise<boolean> {
  if (!(await isGuest(page))) return false;
  await signInButton(page).click({ timeout: 3000 }).catch(() => {});
  return page.locator('[data-automation-id="SignInWithEmailButton"]:visible, [data-automation-id="createAccountSubmitButton"]:visible, [data-automation-id="signInSubmitButton"]:visible').first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
}
/** Once you're in, the top of the page shows your email. Signing in from there can end on a page that isn't the application. */
const showsYou = (page: Page, email: string): Promise<boolean> => page.locator("button:visible, a:visible").filter({ hasText: email }).first().count().then((n) => n > 0, () => false);

type Outcome = { kind: "in" | "verify" | "exists" | "form" | "captcha" } | { kind: "error"; why: string };
async function outcome(page: Page, was: "new" | "in", email: string, before: string, heard: (what: string) => void): Promise<Outcome> {
  for (let t = 0; t < 20_000; t += 300) {
    await sleep(300);
    const now = await stepNow(page).catch(() => null);
    if (now && now.kind !== "signin" && (now.kind !== "loading" || (await showsYou(page, email)))) return { kind: "in" };
    const box = await page.locator(CAPTCHA).first().boundingBox({ timeout: 200 }).catch(() => null);
    if (box && box.width > 150 && box.height > 150) return { kind: "captcha" };
    const said = (await page.locator('[data-automation-id="errorMessage"]:visible, [data-automation-id="inputAlert"]:visible, [role="alert"]:visible').allInnerTexts().catch(() => [])).join(" ").replace(/\s+/g, " ").trim();
    const shown = await content(page);
    const text = `${said} ${shown}`;
    heard(`${new URL(page.url()).pathname.replace(/\/job\/.*(?=\/)/, "/job/…")} | ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`);
    if (VERIFY.test(said) || VERIFY.test(newWords(shown, before))) return { kind: "verify" };
    if (EXISTS.test(said)) return { kind: "exists" };
    if (said) return { kind: "error", why: said.slice(0, 200) };
    // Some employers simply show the sign-in form once the account exists, or go to a separate sign-in page.
    if (was === "new" && t > 3000 && ((await part(page, "signInSubmitButton").count()) || (await part(page, "SignInWithEmailButton").count())) && !(await part(page, "createAccountSubmitButton").count())) return { kind: "form" };
  }
  return { kind: "error", why: "Workday didn't respond" };
}

/** What the employer's site answered, as its status and any error it named. Pages can hide this. Nothing else in the answer is kept. */
async function answered(r: Response, host: string): Promise<string | null> {
  const u = new URL(r.url());
  if (r.request().method() !== "POST" || u.host !== host) return null;
  const named: string[] = [];
  const look = (x: unknown, depth: number): void => {
    if (!x || typeof x !== "object" || depth > 3) return;
    for (const [k, v] of Object.entries(x)) {
      if (/error|message|reason|verif/i.test(k) && ["string", "number", "boolean"].includes(typeof v)) named.push(`${k}=${String(v).slice(0, 120)}`);
      else look(v, depth + 1);
    }
  };
  look(await r.json().catch(() => null), 0);
  return `Their site answered ${r.status()} to ${u.pathname.split("/").slice(-2).join("/")}${named.length ? `: ${named.slice(0, 6).join(", ")}` : ""}`;
}

export interface SignInOptions {
  url: string; company: string; email: string; password: string;
  /** Whether this employer already has an account of yours. */
  known: boolean; agree: boolean;
  /** Whether you have been signed in there before, so its email is verified. */
  settled: boolean;
  created(): void; agreed(what: string): void; say(step: string): void;
  /** Keeps what Workday said, for working out a sign-in that went wrong. */
  heard(what: string): void;
  /** Opens the link in the verification email. Returns what went wrong, or null. */
  verify(since: number, waitMs?: number): Promise<string | null>;
  /** Opens the link in the password reset email and sets the saved password. Returns what went wrong, or null. */
  renew(since: number): Promise<string | null>;
}

/** Presses "Forgot your password?" and asks for the reset email. Returns what went wrong, or null. */
async function askReset(page: Page, o: SignInOptions, host: string): Promise<string | null> {
  if (!(await part(page, "forgotPasswordLink").count())) return "I couldn't find “Forgot your password?” on their page";
  await press(page, "forgotPasswordLink");
  await part(page, "resetPasswordButton").waitFor({ timeout: 8000 }).catch(() => {});
  if (!(await part(page, "resetPasswordButton").count())) return "Their “Forgot your password?” page looks different from what I know";
  await putAll(page, [["email", o.email]]);
  const listen = (r: Response): void => { void answered(r, host).then((a) => { if (a) o.heard(a); }).catch(() => {}); };
  page.on("response", listen);
  try {
    o.heard("Pressing Reset Password");
    await press(page, "resetPasswordButton");
    await sleep(2500);
    const box = await page.locator(CAPTCHA).first().boundingBox({ timeout: 200 }).catch(() => null);
    if (box && box.width > 150 && box.height > 150) return "Workday wants proof that you're a person. Do that part yourself";
    o.heard(`Then it said: ${(await page.locator(`${SAID}, [data-automation-id="signInContent"]:visible`).allInnerTexts().catch(() => [])).join(" ").replace(/\s+/g, " ").trim().slice(0, 300)}`);
    return null;
  } finally { page.off("response", listen); }
}

/** Signs in, creating the account first if there isn't one. Returns null once you're in, or why it stopped. */
export async function signIn(page: Page, o: SignInOptions): Promise<string | null> {
  if (!isWorkday(page.url()) || new URL(page.url()).host !== new URL(o.url).host) return "This isn't the employer's Workday site";
  const host = new URL(o.url).host;
  // Until you've been signed in here once, the account is created first. If there is one already, Workday says so.
  let mode: "new" | "in" = o.settled ? "in" : "new";
  // For an account made on an earlier try, the email may already be waiting.
  const since = Date.now() - (o.known ? 3 * 86_400_000 : 0);
  const tries = { new: 0, in: 0 };
  let verified = false;
  let renewed = false;
  let retyped = false;
  /** Opens the application again. True when you're signed in there. Otherwise it's left at the sign-in form. */
  const reopen = async (): Promise<boolean> => {
    await page.goto(o.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const now = await stepOf(page);
    return now.kind !== "signin" && now.kind !== "loading" && !(await openSignIn(page));
  };
  for (;;) {
    // One try each, so a wrong password can't lock your account.
    if (tries[mode]++) return "Workday asked for the same thing twice, so I stopped";
    // The ways to sign in can take a few seconds to appear after the rest of the page.
    await page.locator('[data-automation-id="SignInWithEmailButton"]:visible, [data-automation-id="createAccountSubmitButton"]:visible, [data-automation-id="signInSubmitButton"]:visible').first().waitFor({ timeout: 20_000 }).catch(() => {});
    await sleep(400);
    const byEmail = part(page, "SignInWithEmailButton");
    if (await byEmail.count()) { await byEmail.click(); await page.locator('input[type="password"]:visible').first().waitFor({ timeout: 8000 }).catch(() => {}); }
    const [submit, link] = mode === "new" ? ["createAccountSubmitButton", "createAccountLink"] : ["signInSubmitButton", "signInLink"];
    if (!(await part(page, submit).count())) { await press(page, link).catch(() => {}); await part(page, submit).waitFor({ timeout: 6000 }).catch(() => {}); }
    if (!(await part(page, submit).count())) return "Workday's sign-in form looks different from what I know";
    o.say(mode === "new" ? `Creating your ${o.company} account` : `Signing in to ${o.company}`);
    const twice = mode === "new" && (await part(page, "verifyPassword").count()) > 0;
    await putAll(page, [["email", o.email], ["password", o.password], ...(twice ? [["verifyPassword", o.password] as [string, string]] : [])]);
    if (mode === "new") {
      const terms = part(page, "createAccountCheckbox");
      if (await terms.count()) {
        if (!o.agree) return "Creating the account means agreeing to the employer's privacy notice, so do this one yourself";
        await terms.check({ timeout: 3000 });
        o.agreed(`${o.company}'s privacy notice for creating the account`);
      }
    }
    let last = "";
    const listen = (r: Response): void => { void answered(r, host).then((a) => { if (a) o.heard(a); }).catch(() => {}); };
    page.on("response", listen);
    o.heard(mode === "new" ? "Pressing Create Account" : "Pressing Sign In");
    const before = await content(page);
    const got = await press(page, submit).then(() => outcome(page, mode, o.email, before, (what) => { if (what !== last) o.heard(last = what); })).finally(() => page.off("response", listen));
    o.heard(`Took that as: ${got.kind}`);
    if (got.kind === "in") return null;
    if (got.kind === "captcha") return "Workday wants proof that you're a person. Do that part yourself";
    // An empty box isn't a refusal: nothing was sent, so it is typed once more.
    if (got.kind === "error" && !retyped && /please enter (?:a valid email|your password)/i.test(got.why)) { retyped = true; tries[mode] = 0; continue; }
    if (got.kind === "error" && mode === "in" && /password|locked/i.test(got.why)) {
      const again = (): Promise<boolean> => { tries.in = 0; return reopen(); };
      // Workday also says "wrong password" when the account only needs its email verified, so a waiting email is used first.
      if (!verified && !o.settled) {
        verified = true;
        o.say("Checking for a verification email");
        const why = await o.verify(since, 10_000);
        o.heard(why ?? "Opened the link in the verification email");
        if (!why) { if (await again()) return null; continue; }
      }
      if (renewed) return `${o.company} still refused the password after I reset it: ${got.why}`;
      renewed = true;
      o.say(`Resetting your ${o.company} password`);
      const asked = Date.now();
      const why = (await askReset(page, o, host)) ?? (await o.renew(asked));
      o.heard(why ?? "Set the password again through the reset email");
      if (why) return `${o.company} already has an account with your email and refused the saved password, so I tried to reset it. ${why}`;
      if (await again()) return null;
      continue;
    }
    if (got.kind === "error") return got.why;
    if (got.kind === "exists") { if (mode === "in") return "Workday says the account already exists"; o.created(); mode = "in"; continue; }
    if (mode === "new") o.created();
    // Shown the sign-in form after creating the account, it signs in right away. Your inbox is only opened if that's refused.
    if (got.kind === "verify") {
      if (verified) return "Workday still says your email isn't verified";
      verified = true;
      o.say("Looking for the verification email");
      const why = await o.verify(since);
      o.heard(why ?? "Opened the link in the verification email");
      if (why) return why;
      if (await reopen()) return null;
      tries.in = 0;
    }
    mode = "in";
  }
}

const MAIL = "https://mail.google.com/mail/u/0/";
/** The Gmail search for an employer's Workday account emails, going back as far as `since`. */
/** True for the addresses Workday writes from: the employer's name at Workday, or Workday's name at the employer. The link still has to go to their Workday site. */
export function fromEmployer(email: string, host: string): boolean {
  const name = host.split(".")[0]!.replace(/[^\w-]/g, "").toLowerCase();
  const [who = "", at = ""] = email.toLowerCase().split("@");
  if (/^(?:[\w-]+\.)*(?:my)?workday(?:jobs)?\.com$/.test(at)) return who === name;
  return who.includes("workday") && at.split(".").includes(name);
}
export const mailSearch = (company: string, since: number): string =>
  `{from:otp.workday.com from:workday.com from:myworkday.com from:myworkdayjobs.com subject:"candidate account" "${company.replace(/["{}()]/g, " ").trim()}"} newer_than:${Math.ceil((Date.now() - since) / 86_400_000) || 1}d in:anywhere`;

// A reset link works once, so it is never opened while looking for a verification link.
const VERIFYING = { what: "verification", link: /^(?!.*(?:reset|password)).*(?:activat|verif|confirm)/is };
const RESETTING = { what: "password reset", link: /reset|password/i };
/** Said when a reset link no longer works, so the next one is waited for. */
const STALE = "The reset link in the email no longer works";

/** Opens the link in the email that verifies a new account. Returns what went wrong, or null. */
export const openVerification = (context: BrowserContext, host: string, company: string, since: number, waitMs?: number, everyMs?: number): Promise<string | null> =>
  openEmail(context, host, company, since, VERIFYING, async () => null, waitMs, everyMs);

/** Opens the link in the password reset email and sets the password. Returns what went wrong, or null. */
export const openReset = (context: BrowserContext, host: string, company: string, since: number, password: string, heard: (what: string) => void, waitMs?: number, everyMs?: number): Promise<string | null> =>
  openEmail(context, host, company, since, RESETTING, (tab) => setPassword(tab, host, password, heard), waitMs, everyMs);

const SAID = '[data-automation-id="errorMessage"]:visible, [data-automation-id="inputAlert"]:visible, [role="alert"]:visible';
/** Fills in the "new password" page. It only types on the employer's own Workday site. */
async function setPassword(tab: Page, host: string, password: string, heard: (what: string) => void): Promise<string | null> {
  const boxes = tab.locator('input[type="password"]:visible');
  await boxes.first().waitFor({ timeout: 10_000 }).catch(() => {});
  const words = async (): Promise<string> => (await tab.locator("body").innerText({ timeout: 2000 }).catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
  if (new URL(tab.url()).host !== host) return "The reset link went somewhere other than the employer's Workday site, so I stopped";
  const count = await boxes.count();
  heard(`Reset page: ${await words()}`);
  if (!count) return STALE;
  if (count > 2) return "The page for setting a new password looks different from what I know";
  for (let i = 0; i < count; i++) {
    try { await boxes.nth(i).fill(password, { timeout: 5000 }); } catch { return "I couldn't type into the page for setting a new password"; }
  }
  const named = tab.locator('button[data-automation-id*="assword" i]:visible, button[data-automation-id*="submit" i]:visible').filter({ hasText: /reset|submit|save|change|update|continue/i });
  const go = (await named.count()) ? named.last() : tab.getByRole("button", { name: /^(?:reset|submit|save|change|update|continue)\b/i }).last();
  if (!(await go.count())) return "I couldn't find the button for saving the new password";
  try { await go.click({ timeout: 1500 }); } catch { await go.locator("xpath=..").click({ timeout: 3000 }); }
  for (let t = 0; t < 15_000; t += 300) {
    await sleep(300);
    const said = (await tab.locator(SAID).allInnerTexts().catch(() => [])).join(" ").replace(/\s+/g, " ").trim();
    const page = await words();
    if (/password (?:has been |was |is )?(?:successfully )?(?:reset|changed|updated)|success/i.test(`${said} ${page}`) || !(await boxes.count().catch(() => 1)) || (await part(tab, "signInSubmitButton").count().catch(() => 0))) { heard(`After the reset: ${page}`); return null; }
    if (said) { heard(`Reset refused: ${said.slice(0, 200)}`); return `Workday wouldn't take the new password: ${said.slice(0, 200)}`; }
  }
  return "Workday didn't confirm the new password";
}

/**
 * Finds an employer's Workday account email in Gmail and opens its link. It searches only for account emails from
 * Workday, opens only those, and follows a link only when it goes to this employer's own Workday site.
 */
async function openEmail(context: BrowserContext, host: string, company: string, since: number, kind: { what: string; link: RegExp }, then: (tab: Page) => Promise<string | null>, waitMs = 180_000, everyMs = 8000): Promise<string | null> {
  const tab = await context.newPage();
  let seen = 0;
  let stale = false;
  const query = mailSearch(company, since);
  const tried = new Set<string>();
  try {
    for (const end = Date.now() + waitMs; Date.now() < end; await sleep(everyMs)) {
      await tab.goto(`${MAIL}?r=${Date.now()}#search/${encodeURIComponent(query)}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const rows = tab.locator('[role="main"] tr.zA:visible');
      await rows.first().waitFor({ timeout: 10_000 }).catch(() => {});
      if (new URL(tab.url()).host !== "mail.google.com") return `Gmail isn't signed in here. Press Connect Gmail in the app, or open the ${kind.what} email yourself, then try again`;
      const theirs: number[] = [];
      for (let i = 0; i < Math.min(await rows.count(), 10); i++) {
        const from = await rows.nth(i).locator("[email]").evaluateAll((es) => es.map((e) => (e as unknown as { getAttribute(n: string): string | null }).getAttribute("email") ?? ""));
        const text = await rows.nth(i).innerText();
        // Workday writes from the employer's own name, such as acme@otp.workday.com.
        if (from.some((e) => fromEmployer(e, host)) || (text.toLowerCase().includes(company.toLowerCase()) && /verif|activat|password|reset/i.test(text))) theirs.push(i);
      }
      // Gmail groups these emails into one conversation and its times lag, so times are ignored: the newest link is the one at the bottom.
      for (const i of theirs) {
        const row = rows.nth(i);
        seen++;
        // The subject line, not the middle of the row: that's where Gmail puts the buttons that open attachments, such as a logo.
        const subject = row.locator(".bog:visible").first();
        await ((await subject.count()) ? subject.click() : row.click({ position: { x: 150, y: 8 } }));
        const links = tab.locator(`[role="main"] a[href*="${host}"]`);
        await links.first().waitFor({ timeout: 6000 }).catch(() => {});
        // Gmail folds away text that repeats an earlier email in the conversation.
        const folded = tab.locator('[role="main"] [aria-label="Show trimmed content"]:visible');
        if (await folded.count()) { await folded.last().click({ timeout: 1500 }).catch(() => {}); await sleep(300); }
        const all = await links.evaluateAll((es) => (es as unknown as { href: string; innerText: string }[]).map((e): [string, string] => [e.href, e.innerText]));
        const link = all.filter(([href, words]) => { try { const u = new URL(href); return u.protocol === "https:" && u.host === host && kind.link.test(`${u.pathname}${u.search} ${words}`); } catch { return false; } }).at(-1);
        if (link && !tried.has(link[0])) {
          tried.add(link[0]);
          await tab.goto(link[0], { waitUntil: "domcontentloaded", timeout: 30_000 });
          await sleep(Math.min(everyMs, 3000));
          const why = await then(tab);
          if (why !== STALE) return why;
          stale = true;
          break;
        }
        await tab.goBack().catch(() => {});
        await rows.first().waitFor({ timeout: 5000 }).catch(() => {});
      }
    }
    if (stale) return `${STALE}, and no newer one from ${company} has arrived yet`;
    if (seen) return `There is an email from ${company}, but I couldn't find a ${kind.what} link in it that goes to their Workday site`;
    return `No ${kind.what} email from ${company} has arrived yet. Open it yourself when it does, then try again`;
  } finally { await tab.close().catch(() => {}); }
}

/** Opens the app's own Chrome normally, with nothing controlling it, so you can sign in to Gmail there yourself. */
export function openForSignIn(profile: string, closed: () => void): void {
  const chrome = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].map((d) => `${d}/Google/Chrome/Application/chrome.exe`).find((p) => existsSync(p));
  if (!chrome) throw new Error("I couldn't find Chrome on this PC");
  const p = spawn(chrome, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--new-window", MAIL], { stdio: "ignore" });
  p.on("close", closed);
  p.on("error", closed);
}
