import { $, ago, api, el, number } from "./ui.js";
import { showAnswers } from "./answers.js";
import { openWatch, stepText, updateWatch } from "./watch.js";

let timer;
let visible = false;
let built = false;
let lastList = "";
/** Filters for the list. Any mix can be on, and with none on everything shows. */
const FILTERS = { full: "Full-time", intern: "Internships", needs: "Needs you" };
const on = new Set();
const kindOf = (a) => (a.type === "internship" ? "intern" : "full");
/** There's more to do than checking it and pressing Submit. */
const needsYou = (a) => a.needs.length > 0 || a.state === "signin" || a.state === "failed";
/** Full-time and Internships add to each other; Needs you narrows down whatever they show. */
const passes = (a, set) => ((!set.has("full") && !set.has("intern")) || set.has(kindOf(a))) && (!set.has("needs") || needsYou(a));
const day = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric", ...(new Date(t).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
const percent = (n) => (n == null ? "not known yet" : `${Math.round(n * 100)}%`);
const fail = (err) => { $("#apply-note").textContent = err.message; };

/** Starts one job and opens the popup that shows it being written and filled in. */
export async function applyToJob(job) { await api("/api/apply/start", { jobId: job.jobId }); openWatch(job); }
/** Opens the list of answers to copy. */
const copyAnswers = (a) => showAnswers(a, () => api(`/api/applications/${a.jobId}/submitted`, {}).then(tick, fail));
/** How many applications each press of Start applying or Continue does. Null is all of them. */
const howMany = () => { const n = Math.floor(Number(localStorage.getItem("how-many"))); return n > 0 ? n : null; };
const startAll = async () => { await api("/api/apply/start", { count: howMany() }); openWatch(); };

/** What you can be told about: the switch's label, and what the sample notification says. */
const TELL = {
  done: ["Tell me when the whole batch is filled in", "You'll get one like this when the whole batch is filled in."],
  stuck: ["Tell me when one is stuck or waiting for me", "You'll get one like this when an application needs you, or when the app can't go on."],
};
/** Whether you asked to be told about this, or about anything, and the browser allows it. */
const telling = (...kinds) => "Notification" in window && Notification.permission === "granted" && (kinds.length ? kinds : Object.keys(TELL)).some((k) => localStorage.getItem(`tell-when-${k}`) === "on");
/** Shows a notification that stays until you deal with it. A newer one with the same tag takes its place. */
function tell(title, body, tag) {
  const n = new Notification(title, { body, tag, renotify: true, requireInteraction: true });
  n.onclick = () => { window.focus(); if (!visible) $('[data-view="apply"]').click(); n.close(); };
  return n;
}
/** Every place is taken, so nothing more is filled in until you submit or close a form. */
const isFull = (live) => /forms are waiting for you/.test(live.step);
const batch = { busy: false, jobs: new Set(), last: null, counted: 0 };

/** Tells you once the whole batch is filled in: it finished, stopped by itself, or has as many forms open as you allow. */
function followBatch({ live, applications }) {
  const full = isFull(live);
  const busy = live.running && !full;
  if (live.prepared < batch.counted) batch.counted = 0; // a new run
  if (busy && live.job && live.job.id !== batch.last) batch.jobs.add(live.job.id);
  const ended = batch.busy && !busy;
  batch.busy = busy;
  if (!ended) return;
  // One form on its own isn't a batch, such as the next one that's filled in each time you submit one.
  const many = batch.jobs.size > 1 || live.prepared - batch.counted > 1;
  batch.jobs.clear();
  batch.last = live.job?.id ?? null;
  batch.counted = live.prepared;
  const early = live.step === "Stopped";
  if (early && !live.note) return; // with no reason given, you pressed Stop
  // Stopping by itself is being stuck, even on one form. Having every place taken is waiting for you.
  if (!(many && telling("done")) && !((early || (many && full)) && telling("stuck"))) return;
  const open = (state) => applications.filter((a) => a.open && a.state === state).length;
  const signin = open("signin");
  const aside = applications.filter((a) => a.byHand && a.state === "ready").length;
  tell(early ? "Filling in forms stopped early" : full ? "Waiting for you to submit or close a form" : "The whole batch is filled in",
    early ? live.note : `Open in Chrome for you to check and submit: ${open("ready")}.${aside ? ` Set aside to finish in your normal browser: ${aside}.` : ""}${signin ? ` Waiting for you to sign in: ${signin}.` : ""}${full ? " More get filled in as you submit or close these." : ""}`, "batch");
}

/** Nothing is left to do about these: the job is gone, you'd already applied, or you closed the tab yourself. */
const OVER = /^(?:The posting has closed|Workday says you've already applied|The tab was closed)/;
/** Longer than any one step takes. A single question to Claude is given up on after 5 minutes. */
const QUIET_MS = 6 * 60_000;
const short = (text, max = 90) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
/** What one application is waiting for, in a line. */
const waitingFor = (a) => a.state === "signin" ? "Sign in or create your account"
  : a.state === "failed" ? short(a.note, 160)
  : a.needs.length === 1 ? `${short(a.needs[0].label)}: ${short(a.needs[0].why, 120)}`
  : `${a.needs.length} things left for you: ${a.needs.slice(0, 3).map((n) => short(n.label, 50)).join("; ")}${a.needs.length > 3 ? "; and more" : ""}`;

/** What's holding up everything, if something is. Having every place taken is left to followBatch. */
function heldUp(live, quiet) {
  if (!live.running) return null;
  if (live.waitingUntil) return ["Paused until your Claude plan's limit resets", `${stepText(live)}. It carries on by itself after that.`];
  if (live.step.startsWith("Waiting for you to sign in to Gmail")) return ["Waiting for you to sign in to Gmail", "Close that window when you're done, and it carries on."];
  if (quiet >= QUIET_MS) return ["Job Copilot may be stuck", `Nothing has changed for ${Math.round(quiet / 60_000)} minutes${live.job ? ` on ${live.job.title} at ${live.job.company}` : ""}. Last step: ${live.step}. Have a look at it in Chrome.`];
  return null;
}

const stuck = { known: null, told: new Set(), note: null, held: "", heldNote: null, doing: "", quiet: 0, at: 0 };
/** Tells you about each application that stops for you, once, and when something holds up the whole run. */
export function followStuck({ live, applications }, now = Date.now()) {
  const was = stuck.known;
  const waiting = applications.filter((a) => a.state !== "submitted" && a.state !== "skipped" && needsYou(a) && !OVER.test(a.note));
  // The first look only learns what was already there. Undoing a submission isn't news either.
  const fresh = was ? waiting.filter((a) => was.get(a.jobId)?.at !== a.updatedAt && was.get(a.jobId)?.state !== "submitted") : [];
  stuck.known = new Map(applications.map((a) => [a.jobId, { at: a.updatedAt, state: a.state }]));
  stuck.told = new Set(waiting.filter((a) => stuck.told.has(a.jobId) || fresh.includes(a)).map((a) => a.jobId));
  if (fresh.length && telling("stuck")) {
    const [a] = fresh;
    const all = stuck.told.size;
    stuck.note = fresh.length > 1
      ? tell(`${fresh.length} applications need you`, fresh.slice(0, 4).map((x) => `${x.company}: ${short(waitingFor(x))}`).join("\n") + (all > Math.min(fresh.length, 4) ? `\n${all} need you in all.` : ""), "stuck")
      : tell(`${a.state === "failed" ? "Stuck on" : "Waiting for you:"} ${a.company}`, `${a.title}\n${waitingFor(a)}${all > 1 ? `\n${all} need you in all.` : ""}`, "stuck");
  }
  // Once you've dealt with all of them, it goes away by itself.
  if (!stuck.told.size) { stuck.note?.close(); stuck.note = null; }

  const doing = JSON.stringify([live.step, live.job?.id, live.prepared, live.resume, live.letter, live.fields]);
  // A page in the background is checked about once a minute. A longer gap means the PC was asleep.
  stuck.quiet = live.running && !isFull(live) && doing === stuck.doing ? stuck.quiet + Math.min(now - stuck.at, 60_000) : 0;
  Object.assign(stuck, { doing, at: now });
  const held = heldUp(live, stuck.quiet);
  if (was && held && held[0] !== stuck.held && telling("stuck")) stuck.heldNote = tell(...held, "held");
  if (!held) { stuck.heldNote?.close(); stuck.heldNote = null; }
  stuck.held = held?.[0] ?? "";
}

/** The switch for one of them. Turning it on shows one right away, so you can see that they get through. */
function tellSwitch(kind) {
  const [label, sample] = TELL[kind];
  const said = el("span", { className: "muted", role: "status" });
  const box = el("input", { type: "checkbox", checked: telling(kind), onchange: async () => {
    const wanted = box.checked;
    const allowed = wanted && "Notification" in window && (await Notification.requestPermission()) === "granted";
    localStorage.setItem(`tell-when-${kind}`, allowed ? "on" : "off");
    box.checked = allowed;
    said.textContent = allowed ? "On. Keep this page open." : wanted ? "Your browser is blocking notifications from this page. Allow them in its site settings, then try again." : "";
    if (allowed) new Notification("Notifications are on", { body: sample, tag: "sample" });
  } });
  return el("label", { className: "toggle" }, box, label, said);
}

/** The setting for how many to do at a time. It's saved as you type. */
function howManyBox() {
  const box = el("input", { type: "number", min: 1, step: 1, placeholder: "All", value: howMany() ?? "", oninput: () => {
    const n = Math.floor(Number(box.value));
    if (n > 0) localStorage.setItem("how-many", String(n)); else localStorage.removeItem("how-many");
    startLabel();
  } });
  return el("label", { className: "toggle how-many" }, "Applications to do each time", box, el("span", { id: "how-many-hint", className: "muted" }));
}
let started = false;
/** How many jobs Start applying has left to choose from. */
let remaining = 0;
let maybes = 0;
/** The button says how many it will really do, which is fewer than you set when there aren't that many left. */
function startLabel() {
  const n = howMany();
  $("#apply-start").textContent = `${started ? "Continue" : "Start applying"} (${number(n ? Math.min(n, remaining) : remaining)})`;
  $("#apply-start").disabled = !remaining;
  $("#how-many-hint").textContent = n && remaining < n ? `${remaining ? `Only ${number(remaining)} left` : "None left"} for the app to fill in right now` : "Leave blank for all of them";
}

/** What the app can and can't fill in, at the top of the screen. Each number opens the jobs it counts. */
const REACH = {
  now: ["ready for the app to fill in", "best", "app"],
  yours: ["Best matches to apply to yourself", "best", "you"],
  more: ["under Possible that the app could fill in", "possible", "app"],
};
function openList(view, fills) {
  $("#filters [name=fills]").value = fills;
  $(`#tabs [data-view=${view}]`).click();
}
const reachBox = () => el("section", { className: "reach", ariaLabel: "What the app can fill in" },
  el("div", { className: "tiles" }, ...Object.entries(REACH).map(([key, [label, view, fills]]) => el("button", { type: "button", onclick: () => openList(view, fills) }, el("strong", { id: `reach-${key}`, textContent: "…" }), " ", label))),
  el("p", { id: "reach-order", className: "muted" }));
/** Which ones Start applying takes, and in what order. */
const orderText = (from) => from == null
  ? "Start applying takes Best matches and jobs you saved. It leaves the ones under Possible alone until Claude scores them as a match, or you save them."
  : `Start applying does your Best matches and saved jobs first (${number(remaining - maybes)}), then the ones under Possible that Claude scored ${from} or higher (${number(maybes)}). It skips those that want someone already in a master's or PhD program.`;
const counted = { at: 0, remaining: -1 };
/** Counting goes through every job, so it's done when something was filled in and otherwise a few times a minute. */
async function countReach() {
  if (counted.remaining === remaining && Date.now() - counted.at < 15_000) return;
  Object.assign(counted, { at: Date.now(), remaining });
  $("#reach-now").textContent = number(remaining);
  const count = async (key) => { const [, view, fills] = REACH[key]; $(`#reach-${key}`).textContent = number((await api(`/api/jobs?view=${view}&fills=${fills}&limit=0`)).total); };
  await Promise.all([count("yours"), count("more")]);
}

export function showApply(on) {
  visible = on;
  clearTimeout(timer);
  if (on || telling()) void tick();
}

function build(s) {
  // If you already asked to hear when a batch is done, this starts on too. You can turn it off by itself.
  if (localStorage.getItem("tell-when-stuck") === null && telling("done")) localStorage.setItem("tell-when-stuck", "on");
  const field = (q) => {
    const input = q.options ? el("select", { name: q.key }, el("option", { value: "", textContent: "Leave blank" }), ...q.options.map((o) => el("option", { value: o, textContent: o }))) : el("input", { name: q.key, type: "text", autocomplete: "off" });
    input.value = s.details[q.key];
    return el("label", {}, q.label, input);
  };
  const form = el("form", { onsubmit: async (e) => { e.preventDefault(); try { await api("/api/apply/details", Object.fromEntries(new FormData(form))); $("#details-saved").textContent = "Saved. The next form will use these."; } catch (err) { fail(err); } } },
    el("p", { className: "muted", textContent: "Forms ask for these and your resume doesn't say. They're saved on this PC. Your address and the personal questions (gender to disability) only go into forms, never to Claude. Personal questions are skipped unless a form requires them, and then it declines if you left yours blank." }),
    el("div", { className: "details-form" }, ...s.questions.map(field)),
    el("button", { type: "submit", className: "primary", textContent: "Save details" }), " ", el("span", { id: "details-saved", className: "muted", role: "status" }));
  const secret = el("input", { name: "password", type: "password", autocomplete: "new-password", required: true });
  const said = el("span", { className: "muted", role: "status", textContent: s.account.password ? "A password is saved." : "No password saved yet." });
  const tell = (text) => { said.textContent = text; };
  const savePassword = (password, text) => api("/api/apply/password", { password }).then(() => { secret.value = ""; tell(text); }, (err) => tell(err.message));
  const account = el("form", { onsubmit: (e) => { e.preventDefault(); void savePassword(secret.value, "Saved. New Workday accounts will use it."); } },
    el("p", { className: "muted", textContent: `Used to sign in to Workday employers, or create the account, as ${s.account.email}. Windows encrypts it for your login on this PC. It only goes into Workday sign-in forms, never to Claude.` }),
    el("div", { className: "details-form" }, el("label", {}, "Workday password", secret)),
    el("button", { type: "submit", className: "primary", textContent: "Save password" }), " ", el("button", { type: "button", textContent: "Forget it", onclick: () => savePassword("", "Forgotten.") }), " ",
    el("button", { type: "button", textContent: "Connect Gmail", onclick: () => api("/api/apply/gmail", {}).then(() => tell("Sign in to Gmail in the window that opened, then close that window."), (err) => tell(err.message)) }), " ", said,
    el("p", { className: "muted", textContent: "Connect Gmail opens the app's own Chrome so you can sign in there once. After that, the app searches it for Workday's verification emails and opens the link in them. Check email now in the Applied tab, or \"followUps\" in preferences.json, also reads replies sent by the companies you applied to or their hiring systems, to update each status. It doesn't open other mail." }));
  $("#apply").replaceChildren(
    el("aside", { className: "side", ariaLabel: "Filter and your details" },
      el("div", { className: "kinds", role: "group", ariaLabel: "Show only" }, ...Object.entries(FILTERS).map(([value, label]) => el("button", { type: "button", value, onclick: () => { if (!on.delete(value)) on.add(value); void tick(); } }, label, " ", el("span")))),
      el("details", { open: !s.details.city }, el("summary", { textContent: "Your details" }), form),
      el("details", { open: !s.account.password }, el("summary", { textContent: "Workday account" }), account)),
    el("div", { className: "queue" }, reachBox(),
      el("div", { className: "now" }, el("div", {}, el("h2", { id: "apply-job" }), el("p", { id: "apply-step", role: "status" }), el("p", { id: "apply-note", className: "error" }), el("p", { id: "apply-plan", className: "muted" }), howManyBox(), ...Object.keys(TELL).map(tellSwitch)),
        el("button", { id: "apply-start", type: "button", className: "primary", onclick: () => startAll().then(tick, fail) }), el("button", { id: "apply-watch", type: "button", textContent: "Watch", onclick: () => { openWatch(); void tick(); } }), el("button", { id: "apply-stop", type: "button", textContent: "Stop", onclick: () => api("/api/apply/stop", {}).then(tick, fail) })),
      el("div", { id: "applications" })));
  built = true;
}

function row(a) {
  const act = (path, body = {}) => () => api(path, body).then(tick, fail);
  const made = a.state !== "failed" && a.state !== "signin";
  const pdf = (kind, label) => el("a", { href: `/documents/${a.jobId}/${kind}.pdf`, target: "_blank", rel: "noopener", textContent: label });
  // Nothing is signed on a form that's set aside. That includes ones filled in before Lever's were.
  const note = a.byHand ? a.note.replace("Agreed to or signed for you", "Agree to or sign these yourself") : a.note;
  return el("li", {}, el("strong", { textContent: a.title }), el("span", { className: "meta", textContent: `${a.company} · ${a.postedAt ? `posted ${day(a.postedAt)} (${ago(a.postedAt)})` : "posting date not given"}` }),
    note ? el("p", { className: "muted", textContent: note }) : null,
    a.state === "ready" && a.needs.length ? el("div", {}, el("p", { className: "yours", textContent: `Needs you (${a.needs.length})` }), el("ul", {}, ...a.needs.map((n) => el("li", {}, n.label, el("span", { className: "muted", textContent: ` ${n.why}` }))))) : null,
    el("div", { className: "actions" },
      (a.state === "ready" || a.state === "signin") && a.open ? el("button", { type: "button", className: "primary", textContent: a.state === "signin" ? "Show the sign-in page" : "Show the form", onclick: act(`/api/applications/${a.jobId}/show`) }) : null,
      a.state === "signin" && a.open ? el("button", { type: "button", textContent: "Sign in again", onclick: () => applyToJob(a).then(tick, fail) }) : null,
      a.answered ? el("button", { type: "button", className: a.byHand && a.state === "ready" ? "primary" : "", textContent: "Copy answers", onclick: () => copyAnswers(a).catch(fail) }) : null,
      !a.open ? el("button", { type: "button", textContent: a.state === "failed" ? "Try again" : a.byHand ? "Get the answers again" : "Open and fill again", onclick: () => applyToJob(a).then(tick, fail) }) : null,
      el("button", { type: "button", textContent: "I submitted it", onclick: act(`/api/applications/${a.jobId}/submitted`) }),
      el("button", { type: "button", textContent: "Skip", onclick: act(`/api/applications/${a.jobId}/skipped`) }),
      made && a.pictured ? el("a", { href: `/documents/${a.jobId}/form.png`, target: "_blank", rel: "noopener", textContent: "Filled form" }) : null, made && a.papers.includes("resume") ? pdf("resume", "Resume") : null, made && a.papers.includes("letter") ? pdf("letter", "Cover letter") : null,
      el("a", { href: a.url, target: "_blank", rel: "noopener noreferrer", textContent: "Posting" })));
}

async function tick() {
  clearTimeout(timer);
  let busy = false;
  try {
    const s = await api("/api/apply");
    if (!built) build(s);
    const { live } = s;
    busy = live.running;
    followBatch(s);
    followStuck(s);
    $("#apply-job").textContent = live.job ? `${live.job.title} · ${live.job.company}` : "Go through every posting";
    $("#apply-step").textContent = live.step ? stepText(live) : "For each one, best first: write a resume and cover letter, then fill in the form in Chrome. You press Submit, and it moves to the Applied tab. Lever's are set aside with answers to copy instead.";
    $("#apply-note").textContent = live.note;
    $("#apply-plan").textContent = `Claude plan used: ${percent(s.plan.fiveHour)} of the 5-hour limit, ${percent(s.plan.week)} of the week${live.batch ? ` · ${number(live.batch.done)} of ${number(live.batch.of)} done in this batch` : ""}`;
    $("#apply-start").hidden = busy;
    $("#apply-stop").hidden = $("#apply-watch").hidden = !busy;
    updateWatch(s, copyAnswers);
    started = !!live.job;
    remaining = s.remaining;
    maybes = s.maybes;
    $("#reach-order").textContent = orderText(s.maybesFrom);
    startLabel();
    if (visible) await countReach();
    const list = [...on].sort().join() + JSON.stringify(s.applications);
    if (list !== lastList) {
      lastList = list;
      // Ones you skipped are left out, and so are jobs that are too old or have no posting date. One that's open in Chrome stays, and so does one you may have sent.
      const listed = s.applications.filter((a) => a.state !== "skipped" && (!a.old || a.open || a.state === "submitted" || a.note.startsWith("Workday says you've already applied")));
      const shown = listed.filter((a) => passes(a, on));
      const waiting = listed.filter((a) => a.state !== "submitted");
      for (const b of document.querySelectorAll(".kinds button")) {
        b.setAttribute("aria-pressed", String(on.has(b.value)));
        // How many of this one there are, given the other kind of filter.
        const alone = new Set(b.value === "needs" ? [...on, "needs"] : [b.value, ...(on.has("needs") ? ["needs"] : [])]);
        b.querySelector("span").textContent = number(waiting.filter((a) => passes(a, alone)).length);
      }
      const group = (title, state, of = () => true, hint = "") => { const items = shown.filter((a) => a.state === state && of(a)); return items.length ? [el("h2", { textContent: `${title} (${items.length})` }), ...(hint ? [el("p", { className: "muted", textContent: hint })] : []), el("ul", { className: "applications" }, ...items.map(row))] : []; };
      const nothing = !shown.some((a) => waiting.includes(a)) && waiting.length ? [el("p", { className: "muted", textContent: "Nothing waiting for you matches these filters." })] : [];
      $("#applications").replaceChildren(...nothing, ...group("Sign in to carry on", "signin"), ...group("Ready for you to check and submit", "ready", (a) => !a.byHand),
        ...group("Set aside to finish in your normal browser", "ready", (a) => a.byHand, "Lever turns the app's Chrome away when you press Submit, so its forms aren't filled in. Press Copy answers, open the form from there, and copy each one across."), ...group("Couldn't prepare", "failed"));
      document.querySelector('[data-view="apply"] span').textContent = number(listed.filter((a) => a.state === "ready").length);
      document.querySelector('[data-view="applied"] span').textContent = number(s.applications.filter((a) => a.state === "submitted").length);
    }
  } catch (err) { if (built) fail(err); }
  if (visible || telling()) timer = setTimeout(tick, !visible ? 5000 : busy ? 500 : 3000);
}
