import { $, api, el } from "./ui.js";

/** The popup that follows one application, or whichever is being worked on, as it's written and filled in. */
let following = null; // the job you picked; null follows whatever the app is doing
let seen = false;
let named = "";
const isOpen = () => $("#watch").open;

export function openWatch(job = null) {
  following = job?.jobId ?? null;
  seen = false;
  named = job ? `${job.title} · ${job.company}` : "";
  const sheet = (id, title) => el("section", { className: "sheet", id }, el("h3", { textContent: title }), el("div"));
  $("#watch").replaceChildren(
    el("header", {}, el("div", {}, el("p", { id: "watch-status", className: "status", role: "status", textContent: "Starting" }), el("h2", { id: "watch-job", textContent: named || "Starting" }), el("p", { id: "watch-step", className: "muted" }), el("p", { id: "watch-note", className: "error" })),
      el("div", { id: "watch-actions", className: "actions" })),
    el("div", { id: "watch-needs" }),
    el("div", { className: "sheets" }, sheet("live-resume", "Resume"), sheet("live-letter", "Cover letter"), sheet("live-form", "Application form")));
  actions([]);
  showSheets({ resume: [], letter: [], fields: [] });
  if (!isOpen()) $("#watch").showModal();
}

const DONE = { ready: ["Done filling, ready for review", "good"], signin: ["Waiting for you to sign in", "active"], failed: ["Couldn't prepare this one", "bad"], submitted: ["Submitted", "good"], skipped: ["Skipped", ""] };

/** A Workday form stops at the first page with a question only you can answer, with more pages to go. */
const halfway = (a) => a?.state === "ready" && a.note.startsWith("Stopped at");

/** The one-line status at the top of the popup, and the color it gets. */
function statusOf(live, a, mine) {
  if (mine && live.step === "Stopped") return ["Stopped", ""];
  if (mine && live.running) {
    if (live.waitingUntil) return ["Paused", "active"];
    // Everything asked for is filled in, and it waits for you to free up a place.
    if (/forms are waiting for you/.test(live.step)) return ["Waiting for you", "active"];
    return [live.job?.byHand ? "Getting your answers ready" : "Currently filling", "active"];
  }
  if (seen && a?.byHand && a.state === "ready") return ["Set aside for you to finish", "good"];
  if (seen) return halfway(a) ? ["Waiting for you", "active"] : DONE[a?.state] ?? ["Finished", ""];
  return live.running ? ["In line", ""] : [live.step ? "Couldn't prepare this one" : "Starting", ""];
}
let shownActions = "";
/** Buttons are only rebuilt when they change, so one isn't replaced while you're pressing it. */
function actions(list) {
  const key = list.map(([label]) => label).join("|");
  if (key === shownActions && $("#watch-actions").children.length) return;
  shownActions = key;
  $("#watch-actions").replaceChildren(...list.map(([textContent, onclick, main]) => el("button", { type: "button", className: main ? "primary" : "", textContent, onclick })),
    el("button", { type: "button", textContent: "Close", onclick: () => $("#watch").close() }));
}

/** Replaces a sheet's contents and follows the writing, unless you've scrolled up to read. */
function fillSheet(id, nodes, empty) {
  const box = $(`#${id}`);
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.querySelector("div").replaceChildren(...(nodes.length ? nodes : [el("p", { className: "muted", textContent: empty })]));
  if (atEnd) box.scrollTop = box.scrollHeight;
}
let shownSheets = "";
function showSheets(live) {
  const key = JSON.stringify([live.resume, live.letter, live.fields]);
  if (key === shownSheets && $("#live-resume div").children.length) return;
  shownSheets = key;
  fillSheet("live-resume", live.resume.flatMap((e) => [el("strong", { textContent: e.heading }), el("ul", {}, ...e.lines.map((l) => el("li", { textContent: l })))]), "Appears here as it's written.");
  fillSheet("live-letter", live.letter.map((p) => el("p", { textContent: p })), "Appears here as it's written.");
  fillSheet("live-form", live.fields.length ? [el("dl", {}, ...live.fields.flatMap((f) => [el("dt", { textContent: f.label }), el("dd", { className: f.yours ? "yours" : "", textContent: f.yours ? "Left for you" : f.answer })]))] : [], "Your answers appear here.");
}

export const stepText = (live) => live.step + (live.waitingUntil ? ` at ${new Date(live.waitingUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "");

export function updateWatch({ live, applications }, copyAnswers) {
  if (!isOpen()) return;
  const mine = following === null || live.job?.id === following;
  if (mine && live.job) { seen = true; $("#watch-job").textContent = `${live.job.title} · ${live.job.company}`; showSheets(live); }
  const id = following ?? live.job?.id;
  const a = applications.find((x) => x.jobId === id);
  const working = live.running && mine;
  const [status, color] = statusOf(live, a, mine);
  if ($("#watch-status").textContent !== status) $("#watch-status").textContent = status;
  $("#watch-status").className = `status ${color}`;
  const review = seen && !working && a?.state === "ready" && live.step !== "Stopped";
  const below = a?.needs.length === 1 ? "the question below" : `the ${a?.needs.length} questions below`;
  $("#watch-step").textContent = review && halfway(a) ? `Not finished yet. Answer ${below} and press Save and Continue in Chrome. The app carries on from the next page.`
    : review && a.byHand ? `Nothing was filled in. Press Copy answers and finish it in your normal browser${a.needs.length ? `, along with ${below}` : ""}.`
    : review ? `${a.needs.length ? `Answer ${below}` : "Nothing is left for you to answer. Check it over"}, then press Submit in Chrome.`
    : mine ? (live.step === status ? "" : stepText(live))
    : seen ? ""
    : live.running ? `Working on ${live.job ? `${live.job.title} at ${live.job.company}` : "another one"} first`
    : live.step;
  $("#watch-note").textContent = mine ? live.note : "";
  const finished = seen && !working && a;
  $("#watch-needs").replaceChildren(...(finished && a.needs.length ? [el("p", { className: "yours", textContent: `Needs you (${a.needs.length})` }), el("ul", {}, ...a.needs.map((n) => el("li", {}, n.label, el("span", { className: "muted", textContent: ` ${n.why}` }))))] : finished && a.state === "failed" ? [el("p", { className: "yours", textContent: a.note })] : []));
  const act = (path) => () => api(path, {}).catch((err) => { $("#watch-note").textContent = err.message; });
  actions([
    ...(finished && a.byHand && a.state === "ready" && a.answered ? [["Copy answers", () => { $("#watch").close(); copyAnswers(a).catch((err) => { $("#apply-note").textContent = err.message; }); }, true]] : []),
    ...(finished && a.open ? [[a.state === "signin" ? "Show the sign-in page" : "Show the form", act(`/api/applications/${a.jobId}/show`), true]] : []),
    ...(live.running && !finished ? [["Stop", act("/api/apply/stop")]] : []),
  ]);
}
