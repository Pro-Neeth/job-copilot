export interface Field {
  /** Marks the control on the page, so the right one is filled. */
  id: string;
  kind: "text" | "longtext" | "select" | "combobox" | "radio" | "checkboxes" | "buttons" | "file" | "date";
  label: string;
  /** The smaller text under the question, which can hold the actual question. */
  help?: string;
  /** For "If yes, explain": the question it follows. */
  after?: string;
  /** The box only takes digits. */
  digits?: boolean;
  /** Workday's own controls, which are filled differently. */
  widget?: "menu" | "prompt" | "dates";
  /** The job or school entry this belongs to, such as "Work Experience 1". */
  section?: string;
  required: boolean;
  options: string[];
  value: string;
}

/**
 * Runs inside an application page. Lists the questions it shows and tags each
 * control. It only reads; nothing on the page is changed except the tags.
 */
export const READ_FORM = `(() => {
  const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const shown = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden"; };
  const byIds = (ids) => clean((ids || "").split(" ").map((i) => document.getElementById(i)?.innerText).filter(Boolean).join(" "));
  const forLabel = (e) => (e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) || null;
  const wrap = (e) => e.closest('fieldset, .application-question, [class*="fieldEntry"], .field-wrapper, .select__container, .field, [class*="question"]');
  const heading = (e) => { const w = wrap(e); if (!w) return ""; const h = w.querySelector('legend, .application-label, [class*="question-title"], [class*="heading"], label'); return clean(h?.innerText); };
  const label = (e) => clean(forLabel(e)?.innerText) || byIds(e.getAttribute("aria-labelledby")) || heading(e) || clean(e.closest("label")?.innerText) || clean(e.getAttribute("aria-label")) || clean(e.placeholder) || clean(e.name);
  const help = (e) => { const w = wrap(e); const ids = (e.getAttribute("aria-describedby") || "").split(" ").filter((i) => /description|help/i.test(i)).join(" "); return (byIds(ids) || clean(w?.querySelector('[class*="description"]')?.innerText)).slice(0, 800); };
  const must = (e, l) => e.required || e.getAttribute("aria-required") === "true" || /[*✱]/.test(l) || /_required/.test(wrap(e)?.innerHTML.slice(0, 1500) || "");
  const job = (e) => { const i = e.closest(".employment--container") && /-(\\d+)(?:_\\d+)?$/.exec(e.id); return i ? { section: "Work Experience " + (Number(i[1]) + 1) } : {}; };
  const out = []; let n = 0; const seen = new Set();
  const add = (els, f) => { const id = "jc" + n++; const h = help(els[0]); els.forEach((e) => e.setAttribute("data-jc", id)); out.push({ id, options: [], value: "", ...f, ...job(els[0]), label: f.label.slice(0, 600), ...(h && h !== f.label ? { help: h } : {}) }); };
  document.querySelectorAll("[data-jc]").forEach((e) => e.removeAttribute("data-jc"));
  for (const e of document.querySelectorAll("input, textarea, select, button")) {
    if (seen.has(e) || e.disabled) continue;
    const t = e.tagName === "INPUT" ? (e.type || "text") : e.tagName.toLowerCase();
    if (t === "file") { const l = label(e); if (!l && !e.id && !e.name) continue; const g = e.closest('[role="group"][aria-labelledby]'); const title = g ? byIds(g.getAttribute("aria-labelledby")) : ""; add([e], { kind: "file", label: title || clean((heading(e) || "") + " " + l + " " + (e.id || "") + " " + (e.name || "")), required: g?.getAttribute("aria-required") === "true" || must(e, title + l + heading(e)), value: e.files?.length ? e.files[0].name : "" }); continue; }
    if (t === "radio" || t === "checkbox") {
      const w = wrap(e); const group = [...(w && w.querySelectorAll('input[type="' + t + '"]').length > 0 ? w : document).querySelectorAll('input[type="' + t + '"]')].filter((x) => t === "checkbox" && w ? true : x.name === e.name);
      group.forEach((x) => seen.add(x));
      if (!group.some((x) => shown(x) || shown(x.closest("label") || forLabel(x) || x))) continue;
      const own = (x) => clean(forLabel(x)?.innerText || x.closest("label")?.innerText || x.getAttribute("aria-label") || x.value);
      // The set can have a question of its own, when the heading around it covers a whole section.
      const set = e.closest('[role="radiogroup"]');
      const l = (set && clean(forLabel(set)?.innerText)) || heading(e) || own(e);
      add(group, { kind: t === "radio" ? "radio" : "checkboxes", label: l, required: group.some((x) => must(x, l)), options: group.map(own), value: group.filter((x) => x.checked).map(own).join("; ") });
      continue;
    }
    if (t === "button") {
      const box = e.parentElement; if (!box) continue; const both = [...box.children].filter((x) => x.tagName === "BUTTON");
      if (both.length === 2 && both.map((x) => clean(x.innerText)).join("/") === "Yes/No") { both.forEach((x) => seen.add(x)); const l = heading(e); add(both, { kind: "buttons", label: l, required: must(e, l), options: ["Yes", "No"], value: both.filter((x) => /active|selected/i.test(x.className) || x.getAttribute("aria-pressed") === "true").map((x) => clean(x.innerText)).join("") }); }
      continue;
    }
    if (e.getAttribute("aria-hidden") === "true" || e.tabIndex === -1) continue;
    if (["hidden", "submit", "reset", "image", "password", "search"].includes(t) || !shown(e)) continue;
    const l = /country code/i.test((e.getAttribute("aria-label") || "") + " " + (e.placeholder || "")) ? "Phone country code" : label(e); const combo = e.getAttribute("role") === "combobox" || e.classList.contains("location-input") || e.getAttribute("aria-autocomplete") === "list";
    if (t === "select") add([e], { kind: "select", label: l, required: must(e, l), options: [...e.options].map((o) => clean(o.text)).filter(Boolean), value: e.selectedIndex > 0 ? clean(e.options[e.selectedIndex].text) : "" });
    else if (combo) add([e], { kind: "combobox", label: l, required: must(e, l), value: clean(e.closest('[class*="control"]')?.querySelector('[class*="single-value"], [class*="singleValue"]')?.innerText) || e.value });
    else add([e], { kind: t === "textarea" ? "longtext" : t === "date" ? "date" : "text", label: l, required: must(e, l), value: e.value, ...(t === "number" || e.inputMode === "numeric" ? { digits: true } : {}) });
  }
  return out;
})()`;
