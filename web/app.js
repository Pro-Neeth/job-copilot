import { $, ago, api, el, number } from "./ui.js";
import { applyToJob, showApply } from "./apply.js";
import { showApplied } from "./applied.js";

const PAGE = 50;
const TYPES = { new_grad: "New grad", internship: "Internship", entry: "Level not stated" };
const VERDICTS = { yes: "Meets requirements", check: "Check requirements", no: "Filtered out" };
/** Who fills in the form, as the tag on each job says it. */
const FILLS = { app: "App fills it in", answers: "Answers to copy", you: "Apply yourself", stuck: "App got stuck" };
const EMPTY = {
  best: "No best matches here yet. Check for jobs, or loosen the filters.",
  possible: "No possible matches here. Check for jobs, or loosen the filters.",
  adjacent: "No adjacent jobs yet. Check for jobs, or loosen the filters.",
  saved: "Nothing saved yet. Open a job and choose Save.",
  filtered: "Nothing has been filtered out.",
};
const TASKS = { check: "Checking…", read: "Reading…", score: "Scoring…" };
/** Tabs with their own page. The rest are lists of jobs. */
const PAGES = ["apply", "applied"];
const state = { view: "best", jobs: [], total: 0, fillable: 0, unscored: 0, selected: null, request: 0, running: false };

const places = (l, max) => (l.length ? l.slice(0, max).join("; ") + (l.length > max ? ` +${l.length - max} more` : "") : "Location not given");
const verdictLabel = (j) => (j.verdict === "check" && !j.hasDescription ? "Requirements not read" : VERDICTS[j.verdict]);
const fitLabel = (j) => (j.fit == null ? "" : `Fit ${j.fit} · `);
const fillsTag = (j) => el("span", { className: `fills ${j.fills}`, textContent: FILLS[j.fills] });
/** What the tag means for this job. */
function fillsWhy(j) {
  if (j.fills === "app") return j.hasDescription ? "The app can fill in this form. You check it and press Submit." : "The app can fill in this form, once Read descriptions has fetched the posting.";
  if (j.fills === "answers") return "This one is on Lever, so the app writes the answers and you copy them into the form.";
  if (j.fills === "stuck") return "The app tried this one and couldn't fill it in. The Apply tab says why and lets you try again.";
  const site = new URL(j.url).hostname.replace(/^www\./, "");
  return /(?:^|\.)jobright\.ai$/.test(site) ? "The app only has Jobright's page for this one, not the employer's form." : `The app can't fill in forms on ${site}.`;
}
/** How many jobs each press of Score with Claude does. Null is all of them. */
const scoreMany = () => { const n = Math.floor(Number(localStorage.getItem("score-many"))); return n > 0 ? n : null; };
const scoreLabel = () => { const n = scoreMany(); return n && n < state.unscored ? `Score ${number(n)} of ${number(state.unscored)} with Claude` : `Score with Claude (${number(state.unscored)})`; };
const trackLabel = (id) => $(`#filters [name=track] option[value="${CSS.escape(id)}"]`)?.textContent ?? id;

async function loadJobs({ append = false } = {}) {
  const request = ++state.request;
  const params = new URLSearchParams([...new FormData($("#filters"))].filter(([, v]) => v));
  params.set("view", state.view);
  params.set("limit", PAGE);
  params.set("offset", append ? state.jobs.length : 0);
  const { total, fillable, jobs } = await api(`/api/jobs?${params}`);
  if (request !== state.request) return; // a newer search has started
  state.jobs = append ? [...state.jobs, ...jobs] : jobs;
  Object.assign(state, { total, fillable });
  renderList();
}

function renderList() {
  const chosen = $("#filters [name=fills]").value;
  $("#total").textContent = state.total ? `${number(state.total)} job${state.total === 1 ? "" : "s"}, best first${chosen ? "" : ` · the app can fill in ${number(state.fillable)}`}` : chosen ? "No jobs here with that way to apply." : EMPTY[state.view];
  $("#jobs").replaceChildren(...state.jobs.map((j) => {
    const button = el("button", { type: "button", onclick: () => select(j.id) },
      el("strong", { textContent: j.title }),
      el("span", { className: "row" }, el("span", { className: "meta", textContent: `${j.company} · ${places(j.locations, 2)}` }), fillsTag(j)),
      el("span", { className: "row" },
        el("span", { className: `verdict ${j.verdict}`, textContent: j.verdict === "no" ? (j.fit != null ? "Claude: doesn't qualify" : j.notes[0]) : fitLabel(j) + (j.status === "hidden" ? "Hidden by you" : verdictLabel(j)) }),
        el("span", { className: "muted", textContent: `${TYPES[j.type]}${j.postedAt ? ` · ${ago(j.postedAt)}` : ""}` })));
    if (j.id === state.selected) button.setAttribute("aria-current", "true");
    return el("li", {}, button);
  }));
  $("#more").hidden = state.jobs.length >= state.total;
}

async function select(id) {
  state.selected = id;
  renderList();
  const j = await api(`/api/jobs/${id}`);
  if (state.selected !== id) return;
  const set = (status) => async () => {
    await api(`/api/jobs/${id}`, { status });
    if (status === "hidden") clearDetail();
    else await select(id);
    await Promise.all([loadJobs(), refresh()]);
  };
  $("#detail").replaceChildren(...[
    el("h2", { textContent: j.title }),
    el("p", { className: "meta", textContent: `${j.company} · ${places(j.locations, 6)}` }),
    el("p", { className: "meta", textContent: [TYPES[j.type], trackLabel(j.track), j.postedAt && `posted ${ago(j.postedAt)}`, !j.open && "no longer listed"].filter(Boolean).join(" · ") }),
    el("p", { className: "how" }, fillsTag(j), ` ${fillsWhy(j)}`),
    el("div", { className: "actions" },
      el("a", { className: "primary", href: j.url, target: "_blank", rel: "noopener noreferrer", textContent: "Open posting" }),
      j.hasDescription && j.fills !== "you" ? el("button", { type: "button", textContent: "Apply to this one", onclick: () => applyToJob({ jobId: id, title: j.title, company: j.company }).then(() => showView("apply"), report) }) : null,
      j.status === "saved" ? el("button", { type: "button", textContent: "Remove from saved", onclick: set("new") }) : el("button", { type: "button", textContent: "Save", onclick: set("saved") }),
      j.status === "hidden" ? el("button", { type: "button", textContent: "Unhide", onclick: set("new") }) : el("button", { type: "button", textContent: "Hide", onclick: set("hidden") })),
    el("strong", { className: `verdict ${j.verdict}`, textContent: fitLabel(j) + verdictLabel(j) }),
    j.fitReason && el("p", { className: "reason", textContent: j.fitReason }),
    j.missing.length ? el("p", { className: "reason muted", textContent: `Not on your resume: ${j.missing.join(", ")}` }) : null,
    el("ul", { className: "notes" }, ...j.notes.map((n) => el("li", { textContent: n }))),
    j.hasDescription ? el("section", { id: "documents" }) : null,
    el("div", { className: "description", textContent: j.description ?? "This source doesn't include the full description. Open the posting to read it." }),
  ].filter(Boolean));
  $("#detail").scrollTop = 0;
  if (j.hasDescription) renderDocuments(id, await api(`/api/jobs/${id}/documents`));
}

const MAKING = { resume: "Writing resume… about a minute", letter: "Writing letter… about a minute" };
/** Documents being written, so switching jobs and back still shows that. */
const making = new Set();

function renderDocuments(id, docs, message = "") {
  if (state.selected !== id || !$("#documents")) return;
  const wants = el("textarea", { rows: 2, id: "wants", placeholder: "Optional, e.g. lead with the RAG project" });
  const run = async (path, body, key) => {
    if (key) { making.add(key); renderDocuments(id, docs); }
    let next = docs;
    let error = "";
    try { next = await api(path, body); } catch (err) { error = err.message; }
    if (key) making.delete(key);
    renderDocuments(id, next, error);
  };
  const make = (kind, label) => {
    const key = `${id}-${kind}`;
    return el("button", { type: "button", disabled: making.has(key), textContent: making.has(key) ? MAKING[kind] : `${docs[kind] ? "Redo" : "Create"} ${label}`, onclick: () => run(`/api/jobs/${id}/${kind}`, { instructions: wants.value }, key) });
  };
  const open = (kind, label) => el("a", { href: `/documents/${id}/${kind}.pdf`, target: "_blank", rel: "noopener", textContent: `Open ${label} PDF` });
  const lines = (title, items) => (items.length ? el("details", {}, el("summary", { textContent: `${title} (${items.length})` }), ...items) : null);
  const change = (c, note) => el("div", { className: "change" }, el("p", { className: "muted", textContent: c.where }), el("p", {}, el("b", { textContent: "Yours: " }), c.original), el("p", {}, el("b", { textContent: note ? "Suggested: " : "New: " }), c.text), note && el("p", { className: "muted", textContent: note }));
  const parts = [el("h3", { textContent: "Resume and cover letter" }), el("label", { htmlFor: "wants", textContent: "Instructions for this job" }), wants, el("div", { className: "actions" }, make("resume", "resume"), make("letter", "cover letter"))];
  if (message) parts.push(el("p", { className: "error", textContent: message }));
  if (docs.resume) {
    const r = docs.resume.data;
    parts.push(el("div", { className: "document" }, open("resume", "resume"),
      r.gaps.length ? el("p", { className: "muted", textContent: `Asked for, but not on your resume: ${r.gaps.join("; ")}` }) : null,
      lines("Reworded lines", r.changes.map((c) => change(c))),
      lines("Kept your wording", r.kept.map((c) => change(c, c.added.length ? `Not used because your original doesn't say: ${c.added.join(", ")}` : "Not used because it was too long"))),
      lines("Left out", r.leftOut.map((t) => el("p", { textContent: t })))));
  }
  if (docs.letter) {
    const l = docs.letter.data;
    const text = el("textarea", { rows: 16, value: l.text, ariaLabel: "Cover letter text" });
    parts.push(el("div", { className: "document" }, open("letter", "cover letter"),
      l.check.length ? el("div", {}, el("p", { textContent: "Worth checking:" }), el("ul", {}, ...l.check.map((c) => el("li", { textContent: c })))) : null,
      text, el("button", { type: "button", textContent: "Save my edits", onclick: () => run(`/api/jobs/${id}/letter-text`, { text: text.value }) })));
  }
  $("#documents").replaceChildren(...parts.filter(Boolean));
}

function clearDetail() {
  state.selected = null;
  $("#detail").replaceChildren(el("p", { className: "muted empty", textContent: "Pick a job to see its details." }));
}

function renderProgress(p) {
  const box = $("#progress");
  box.hidden = !p.running && !p.error;
  const rows = p.stages.map((s) => el("div", { className: "stage" },
    el("span", { textContent: s.label }),
    el("progress", { max: Math.max(1, s.total), value: s.done, ariaLabel: s.label }),
    el("span", { className: "muted", textContent: s.read === 0 && s.note ? `${number(s.done)} of ${number(s.total)} · ${s.note}` : `${number(s.done)} of ${number(s.total)} · ${number(s.read)} jobs read, ${number(s.kept)} fit${Object.entries(s.problems).map(([why, n]) => ` · ${number(n)} ${why}`).join("")}` })));
  box.replaceChildren(...(p.running ? rows : []), ...(p.error ? [el("p", { className: "error", textContent: `Stopped: ${p.error}` })] : []));
}

async function refresh() {
  const s = await api("/api/status");
  for (const b of document.querySelectorAll("#tabs button")) if (b.dataset.view !== "apply") b.querySelector("span").textContent = number(s.counts[b.dataset.view]);
  const track = $("#filters [name=track]");
  if (track.options.length === 1) track.append(...s.tracks.map((t) => el("option", { value: t.id, textContent: t.label })));
  state.unscored = s.counts.unscored;
  const labels = { check: "Check for jobs", read: `Read descriptions (${number(s.counts.unread)})`, score: scoreLabel() };
  for (const b of document.querySelectorAll("[data-task]")) {
    const task = b.dataset.task;
    b.disabled = s.progress.running || (task === "read" && !s.counts.unread) || (task === "score" && !s.counts.unscored);
    b.textContent = s.progress.running && s.progress.kind === task ? TASKS[task] : labels[task];
  }
  $("#stop").hidden = !s.progress.running || s.progress.kind === "check";
  $("#last-check").textContent = s.progress.running && s.progress.kind === "check" ? `${number(s.progress.added)} new so far` : s.lastCheck ? `Last checked ${ago(s.lastCheck)}` : "Not checked yet";
  renderProgress(s.progress);
  const finished = state.running && !s.progress.running;
  state.running = s.progress.running;
  return finished;
}

/** Updates while a check runs, without moving the list under someone reading further down. */
let nextTick;
async function tick() {
  clearTimeout(nextTick);
  try {
    const finished = await refresh();
    if (!PAGES.includes(state.view) && (finished || state.running && state.jobs.length <= PAGE && $(".list").scrollTop < 40)) await loadJobs();
  } catch {
    $("#last-check").textContent = "Can't reach the app. Is its window still open?";
  }
  clearTimeout(nextTick);
  nextTick = setTimeout(tick, state.running ? 2000 : 30000);
}

const report = (err) => { $("#last-check").textContent = err.message; };
$("#tabs").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (button) showView(button.dataset.view);
});
function showView(view) {
  state.view = view;
  for (const b of document.querySelectorAll("#tabs button")) b.dataset.view === view ? b.setAttribute("aria-current", "true") : b.removeAttribute("aria-current");
  $("#apply").hidden = view !== "apply";
  $("#applied").hidden = view !== "applied";
  $("#filters").hidden = $("main").hidden = PAGES.includes(view);
  showApply(view === "apply");
  showApplied(view === "applied");
  if (PAGES.includes(view)) return;
  $("#only-yes").hidden = view !== "adjacent";
  if (view !== "adjacent") $("#only-yes input").checked = false;
  clearDetail();
  loadJobs().catch(report);
}
let typing;
$("#filters").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => loadJobs().catch(report), 200); });
$("#filters").addEventListener("submit", (e) => e.preventDefault());
$("#more").addEventListener("click", () => loadJobs({ append: true }).catch(report));
for (const b of document.querySelectorAll("[data-task]")) {
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await api(`/api/${b.dataset.task}`, b.dataset.task === "score" ? { count: scoreMany() } : {}); state.running = true; await tick(); } catch (err) { report(err); }
  });
}
$("#score-many").value = scoreMany() ?? "";
$("#score-many").addEventListener("input", (e) => {
  const n = Math.floor(Number(e.target.value));
  if (n > 0) localStorage.setItem("score-many", String(n)); else localStorage.removeItem("score-many");
  if (!state.running) $("[data-task=score]").textContent = scoreLabel();
});
$("#stop").addEventListener("click", () => api("/api/stop", {}).catch(report));
showView(PAGES.find((p) => location.hash === `#${p}`) ?? "best");
tick();
