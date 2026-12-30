import { $, api, el, number } from "./ui.js";

/** Each status, and the group that sets its color: moving forward, decided well, or over. */
const STAGES = {
  applied: ["Applied", ""], assessment: ["Assessment", "active"], interview: ["Interview", "active"],
  offer: ["Offer", "good"], accepted: ["Accepted", "good"], rejected: ["Rejected", "over"], withdrawn: ["Withdrawn", "over"],
};
let timer;
let visible = false;
let last = "";
let sent = [];
let mail = null;
let mailOn = false;
let only = "";

export function showApplied(on) {
  visible = on;
  only = "";
  clearTimeout(timer);
  if (on) void tick(true);
}

const day = (t) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric", ...(new Date(t).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
const say = (text) => { $("#applied-said").textContent = text; };

function row(a) {
  const link = (href, textContent) => el("a", { href, target: "_blank", rel: "noopener noreferrer", textContent });
  const change = async (path, body) => {
    try { await api(`/api/applications/${a.jobId}/${path}`, body); say(""); } catch (err) { say(err.message); }
    await tick(true);
    $(`#stage-${a.jobId}`)?.focus();
  };
  const status = el("select", { id: `stage-${a.jobId}`, ariaLabel: `Status of ${a.title} at ${a.company}`, onchange: () => change("stage", { stage: status.value }) },
    ...Object.entries(STAGES).map(([value, [label]]) => el("option", { value, textContent: label })));
  status.value = a.stage;
  return el("tr", { className: STAGES[a.stage][1] },
    el("td", {}, el("strong", { textContent: a.title }), el("span", { className: "meta", textContent: a.company })),
    el("td", { className: "when", title: new Date(a.submittedAt).toLocaleString(), textContent: day(a.submittedAt) }),
    el("td", {}, status, a.stageAt ? el("div", { className: "muted small", textContent: `since ${day(a.stageAt)}` }) : null,
      a.lastEmail ? el("div", { className: "muted small", title: a.lastEmail.subject, textContent: `Email ${day(a.lastEmail.at)}: ${a.lastEmail.subject.length > 48 ? `${a.lastEmail.subject.slice(0, 47)}…` : a.lastEmail.subject}` }) : null,
      // Goes away once you've set a status yourself.
      a.lastEmail?.unclear && KINDS[a.lastEmail.kind] && (a.stageAt ?? 0) <= a.lastEmail.at ? el("div", { className: "small unclear", textContent: `${KINDS[a.lastEmail.kind]}, but it doesn't say which job at ${a.company}. Read it and set the status.` }) : null),
    el("td", {}, el("div", { className: "links" },
      a.papers.includes("resume") ? link(`/documents/${a.jobId}/resume.pdf`, "Resume") : null,
      a.papers.includes("letter") ? link(`/documents/${a.jobId}/letter.pdf`, "Cover letter") : null,
      a.pictured ? link(`/documents/${a.jobId}/form.png`, "Filled form") : null,
      link(a.url, "Posting"))),
    el("td", {}, el("button", { type: "button", className: "plain", textContent: "Undo", title: "Not really submitted? This moves it back to the Apply tab", ariaLabel: `Undo: ${a.title} at ${a.company} was not submitted`, onclick: () => change("undo", {}) })));
}

function render() {
  const count = (stage) => sent.filter((a) => a.stage === stage).length;
  if (only && !count(only)) only = "";
  const pick = el("select", { ariaLabel: "Show", onchange: () => { only = pick.value; render(); } },
    el("option", { value: "", textContent: `All statuses (${number(sent.length)})` }),
    ...Object.entries(STAGES).filter(([value]) => count(value)).map(([value, [label]]) => el("option", { value, textContent: `${label} (${number(count(value))})` })));
  pick.value = only;
  const shown = sent.filter((a) => !only || a.stage === only).sort((a, b) => b.submittedAt - a.submittedAt);
  $("#applied").replaceChildren(
    el("div", { className: "applied-top" }, el("h2", { textContent: `Applied to ${number(sent.length)} job${sent.length === 1 ? "" : "s"}` }), sent.length ? pick : null, el("p", { id: "applied-said", className: "error", role: "status" })),
    sent.length ? mailLine() : null,
    sent.length
      ? el("table", { className: "applied" },
          el("thead", {}, el("tr", {}, ...["Job", "Applied", "Status", "What you sent", ""].map((textContent) => el("th", { scope: "col", textContent })))),
          el("tbody", {}, ...shown.map(row)))
      : el("p", { className: "muted", textContent: "Nothing here yet. When you submit an application, it moves here from the Apply tab." }));
}

/** What an email that doesn't name its job looks like. */
const KINDS = { rejection: "Looks like a rejection", assessment: "Looks like an assessment", interview: "Looks like an interview", offer: "Looks like an offer" };

/** The "Check email now" button, and how the last check went. */
function mailLine() {
  const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const said = !mail ? "" : mail.running ? "Reading Gmail for replies from these companies…"
    : mail.error ? `Last email check didn't finish: ${mail.error}`
    : mail.at ? `Email checked ${when(mail.at)}: ${mail.changed.length ? mail.changed.map((c) => `${c.company} → ${STAGES[c.stage][0]}`).join(", ") : "no status changes"}.${mail.unclear?.length ? ` For you to read: ${mail.unclear.map((u) => `${u.company}, "${u.subject}"`).join("; ")}.` : ""}${mailOn ? " Checks again every day while the app is open." : ""}`
    : mailOn ? "Email is checked once a day while the app is open." : "";
  const check = async () => {
    try { await api("/api/applications/check-mail", {}); } catch (err) { say(err.message); }
    await tick(true);
  };
  return el("div", { className: "mail-line" },
    el("button", { type: "button", disabled: !!mail?.running, textContent: mail?.running ? "Checking email…" : "Check email now", title: "Reads Gmail for replies from the companies you applied to, and updates their status", onclick: check }),
    " ", el("span", { className: mail?.error ? "error" : "muted", textContent: said }));
}

async function tick(now = false) {
  clearTimeout(timer);
  try {
    const { applications, mail: m, mailOn: on } = await api("/api/apply");
    mailOn = on;
    const next = applications.filter((a) => a.state === "submitted");
    // Redrawing would close a status menu that's open, so it waits until you've picked.
    const choosing = document.hasFocus() && document.activeElement?.tagName === "SELECT" && $("#applied").contains(document.activeElement);
    const key = JSON.stringify([next, m]);
    if (now || (key !== last && !choosing)) {
      last = key;
      sent = next;
      mail = m;
      render();
      $('[data-view="applied"] span').textContent = number(sent.length);
    }
  } catch (err) { if ($("#applied-said")) say(err.message); }
  if (visible) { clearTimeout(timer); timer = setTimeout(tick, 3000); }
}
