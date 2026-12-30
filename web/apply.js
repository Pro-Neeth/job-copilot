import { $, ago, api, el, number } from "./ui.js";
import { showAnswers } from "./answers.js";
import { openWatch, stepText, updateWatch } from "./watch.js";

let timer;
let visible = false;
let built = false;
let lastList = "";
/** Whether you've opened the Ignored drop-down, so it stays open when the list is redrawn. */
let ignoredOpen = false;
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

/** Whether you asked to be told when a batch is done, and the browser allows it. */
const telling = () => "Notification" in window && Notification.permission === "granted" && localStorage.getItem("tell-when-done") === "on";
const batch = { busy: false, jobs: new Set(), last: null, counted: 0 };

/** Tells you once the whole batch is filled in: it finished, stopped by itself, or has as many forms open as you allow. */
function followBatch({ live, applications }) {
  const full = /forms are waiting for you/.test(live.step);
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
  if (!many || !telling() || (early && !live.note)) return; // with no reason given, you pressed Stop
  const open = (state) => applications.filter((a) => a.open && a.state === state).length;
  const signin = open("signin");
  const aside = applications.filter((a) => a.byHand && a.state === "ready").length;
  const n = new Notification(early ? "Filling in forms stopped early" : "The whole batch is filled in", {
    body: early ? live.note : `Open in Chrome for you to check and submit: ${open("ready")}.${aside ? ` Set aside to finish in your normal browser: ${aside}.` : ""}${signin ? ` Waiting for you to sign in: ${signin}.` : ""}${full ? " More get filled in as you submit or close these." : ""}`,
    tag: "batch", requireInteraction: true,
  });
  n.onclick = () => { window.focus(); n.close(); };
}

/** The switch for it. Turning it on shows one right away, so you can see that they get through. */
function tellSwitch() {
  const said = el("span", { className: "muted", role: "status" });
  const box = el("input", { type: "checkbox", checked: telling(), onchange: async () => {
    const wanted = box.checked;
    const allowed = wanted && "Notification" in window && (await Notification.requestPermission()) === "granted";
    localStorage.setItem("tell-when-done", allowed ? "on" : "off");
    box.checked = allowed;
    said.textContent = allowed ? "On. Keep this page open." : wanted ? "Your browser is blocking notifications from this page. Allow them in its site settings, then try again." : "";
    if (allowed) new Notification("Notifications are on", { body: "You'll get one like this when the whole batch is filled in.", tag: "batch" });
  } });
  return el("label", { className: "toggle" }, box, "Tell me when the whole batch is filled in", said);
}

/** The setting for how many to do at a time. It's saved as you type. */
function howManyBox() {
  const box = el("input", { type: "number", min: 1, step: 1, placeholder: "All", value: howMany() ?? "", oninput: () => {
    const n = Math.floor(Number(box.value));
    if (n > 0) localStorage.setItem("how-many", String(n)); else localStorage.removeItem("how-many");
    startLabel();
  } });
  return el("label", { className: "toggle how-many" }, "Applications to do each time", box, el("span", { className: "muted", textContent: "Leave blank for all of them" }));
}
let started = false;
/** The button says how many it will do. */
function startLabel() {
  const n = howMany();
  $("#apply-start").textContent = `${started ? "Continue" : "Start applying"}${n ? ` (${number(n)})` : ""}`;
}

export function showApply(on) {
  visible = on;
  clearTimeout(timer);
  if (on || telling()) void tick();
}

function build(s) {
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
    el("div", { className: "queue" },
      el("div", { className: "now" }, el("div", {}, el("h2", { id: "apply-job" }), el("p", { id: "apply-step", role: "status" }), el("p", { id: "apply-note", className: "error" }), el("p", { id: "apply-plan", className: "muted" }), howManyBox(), tellSwitch()),
        el("button", { id: "apply-start", type: "button", className: "primary", onclick: () => startAll().then(tick, fail) }), el("button", { id: "apply-watch", type: "button", textContent: "Watch", onclick: () => { openWatch(); void tick(); } }), el("button", { id: "apply-stop", type: "button", textContent: "Stop", onclick: () => api("/api/apply/stop", {}).then(tick, fail) })),
      el("div", { id: "applications" })));
  built = true;
}

function row(a) {
  const act = (path, body = {}) => () => api(path, body).then(tick, fail);
  // One that failed and was then skipped may have none of these, or only some.
  const made = a.state !== "failed" && a.state !== "signin";
  const pdf = (kind, label) => el("a", { href: `/documents/${a.jobId}/${kind}.pdf`, target: "_blank", rel: "noopener", textContent: label });
  // Nothing is signed on a form that's set aside. That includes ones filled in before Lever's were.
  const note = a.byHand ? a.note.replace("Agreed to or signed for you", "Agree to or sign these yourself") : a.note;
  return el("li", {}, el("strong", { textContent: a.title }), el("span", { className: "meta", textContent: `${a.company} · ${a.postedAt ? `posted ${day(a.postedAt)} (${ago(a.postedAt)})` : "posting date not given"}${a.state === "skipped" ? " · skipped" : ""}` }),
    note ? el("p", { className: "muted", textContent: note }) : null,
    a.state === "ready" && a.needs.length ? el("div", {}, el("p", { className: "yours", textContent: `Needs you (${a.needs.length})` }), el("ul", {}, ...a.needs.map((n) => el("li", {}, n.label, el("span", { className: "muted", textContent: ` ${n.why}` }))))) : null,
    el("div", { className: "actions" },
      (a.state === "ready" || a.state === "signin") && a.open ? el("button", { type: "button", className: "primary", textContent: a.state === "signin" ? "Show the sign-in page" : "Show the form", onclick: act(`/api/applications/${a.jobId}/show`) }) : null,
      a.answered && a.state !== "skipped" ? el("button", { type: "button", className: a.byHand && a.state === "ready" ? "primary" : "", textContent: "Copy answers", onclick: () => copyAnswers(a).catch(fail) }) : null,
      !a.open ? el("button", { type: "button", textContent: a.state === "failed" ? "Try again" : a.byHand ? "Get the answers again" : "Open and fill again", onclick: () => applyToJob(a).then(tick, fail) }) : null,
      a.state !== "skipped" ? el("button", { type: "button", textContent: "I submitted it", onclick: act(`/api/applications/${a.jobId}/submitted`) }) : null,
      a.state !== "skipped" ? el("button", { type: "button", textContent: "Skip", onclick: act(`/api/applications/${a.jobId}/skipped`) }) : null,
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
    $("#apply-job").textContent = live.job ? `${live.job.title} · ${live.job.company}` : "Go through every posting";
    $("#apply-step").textContent = live.step ? stepText(live) : "For each one, best first: write a resume and cover letter, then fill in the form in Chrome. You press Submit, and it moves to the Applied tab. Lever's are set aside with answers to copy instead.";
    $("#apply-note").textContent = live.note;
    $("#apply-plan").textContent = `Claude plan used: ${percent(s.plan.fiveHour)} of the 5-hour limit, ${percent(s.plan.week)} of the week · ${number(s.remaining)} postings to go${live.batch ? ` · ${number(live.batch.done)} of ${number(live.batch.of)} done in this batch` : ""}`;
    $("#apply-start").hidden = busy;
    $("#apply-stop").hidden = $("#apply-watch").hidden = !busy;
    updateWatch(s, copyAnswers);
    started = !!live.job;
    startLabel();
    const list = [...on].sort().join() + JSON.stringify(s.applications);
    if (list !== lastList) {
      lastList = list;
      // Internships past the age you set are kept, but out of the way. One that's open in Chrome stays where it was.
      const past = (a) => a.old && !a.open && a.state !== "skipped" && a.state !== "submitted";
      const shown = s.applications.filter((a) => passes(a, on));
      const waiting = s.applications.filter((a) => !past(a) && !["submitted", "skipped"].includes(a.state));
      for (const b of document.querySelectorAll(".kinds button")) {
        b.setAttribute("aria-pressed", String(on.has(b.value)));
        // How many of this one there are, given the other kind of filter.
        const alone = new Set(b.value === "needs" ? [...on, "needs"] : [b.value, ...(on.has("needs") ? ["needs"] : [])]);
        b.querySelector("span").textContent = number(waiting.filter((a) => passes(a, alone)).length);
      }
      // Ones you skipped, and internships that are too old or have no posting date.
      const ignored = shown.filter((a) => past(a) || a.state === "skipped");
      const group = (title, state, of = () => true, hint = "") => { const items = shown.filter((a) => a.state === state && !past(a) && of(a)); return items.length ? [el("h2", { textContent: `${title} (${items.length})` }), ...(hint ? [el("p", { className: "muted", textContent: hint })] : []), el("ul", { className: "applications" }, ...items.map(row))] : []; };
      const nothing = !shown.some((a) => waiting.includes(a)) && waiting.length ? [el("p", { className: "muted", textContent: "Nothing waiting for you matches these filters." })] : [];
      $("#applications").replaceChildren(...nothing, ...group("Sign in to carry on", "signin"), ...group("Ready for you to check and submit", "ready", (a) => !a.byHand),
        ...group("Set aside to finish in your normal browser", "ready", (a) => a.byHand, "Lever turns the app's Chrome away when you press Submit, so its forms aren't filled in. Press Copy answers, open the form from there, and copy each one across."), ...group("Couldn't prepare", "failed"),
        ...(ignored.length ? [el("details", { open: ignoredOpen, ontoggle: (e) => { ignoredOpen = e.currentTarget.open; } }, el("summary", { textContent: `Ignored (${ignored.length})` }), el("ul", { className: "applications" }, ...ignored.map(row)))] : []));
      document.querySelector('[data-view="apply"] span').textContent = number(s.applications.filter((a) => a.state === "ready" && !past(a)).length);
      document.querySelector('[data-view="applied"] span').textContent = number(s.applications.filter((a) => a.state === "submitted").length);
    }
  } catch (err) { if (built) fail(err); }
  if (visible || telling()) timer = setTimeout(tick, !visible ? 5000 : busy ? 500 : 3000);
}
