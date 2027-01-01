/** How letters and written answers should sound, and a check for sentences that only recite the resume. */
import type { MasterResume } from "./resume.ts";

export const VOICE = `HOW IT SHOULD SOUND
The reader already has the student's resume, so a sentence that could be lifted from a bullet is wasted. Treat the facts as notes about what the student did, and write what a bullet can't hold: what the problem really was, what makes that kind of work hard, why a step in it matters, how the student thinks about it, and what that has to do with this job.
- Take one piece of work and stay with it for a few sentences. One thing explained well beats three things listed.
- Describe the work the way the student would to someone over coffee: "the battery pack for our student rover", not its specifications; "a few odd records caused most of the error", not the percentages. Don't reuse the resume's phrases.
- Leave out voltages, counts, team sizes, accuracies, scores and percentages. At most one figure in the whole text, and only when the point falls apart without it. Never a voltage unless the job is about power electronics.
- Name a tool or method only when this job uses it or the sentence needs it, and never several in a row.
- Good detail comes from thinking the work through: how that kind of circuit, model or team behaves, what usually goes wrong with it, what a careful person checks. Say those things as general truths or as the student's opinion, in the present tense.
- Never turn them into events. The facts are all you know about what happened. Don't make up a moment, mistake, setback, conversation, feeling, reason, habit, result or lesson and present it as something the student lived through.
- Sound like a person talking: uneven sentence lengths, contractions where they come naturally, plain verbs. Don't close each paragraph with a moral. Avoid "the part I find most interesting", "fool yourself", "taught me", "the same care", "the same discipline", "lines up closely", "sits at the intersection", "not just X but Y", and neat groups of three.`;

const plain = (s: string): string[] => s.toLowerCase().replace(/[’']/g, "").split(/[^a-z0-9.%+#]+/).map((w) => w.replace(/^\.+|\.+$/g, "")).filter(Boolean);
/** This many words in a row from one bullet is copying, not coincidence. */
const RUN = 6;
const runs = (w: string[]): string[] => w.slice(0, Math.max(0, w.length - RUN + 1)).map((_, i) => w.slice(i, i + RUN).join(" "));
/** Measurements and counts. Years are dates, so they don't count. */
const figures = (s: string): string[] => (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).filter((n) => !/^20[2-3]\d$/.test(n)).map((n) => n.replace(/,/g, ""));

/** Sentences that repeat the resume: a stretch copied from a bullet, or its figures once there is more than one of them. */
export function recites(text: string, r: MasterResume): string[] {
  const bullets = [...r.experience, ...r.projects].flatMap((x) => x.bullets);
  const copied = new Set(bullets.flatMap((b) => runs(plain(b))));
  const theirs = new Set(bullets.flatMap(figures));
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const cited = (s: string) => figures(s).filter((n) => theirs.has(n)).length;
  const tooMany = sentences.reduce((sum, s) => sum + cited(s), 0) > 1;
  return sentences.filter((s) => runs(plain(s)).some((x) => copied.has(x)) || (tooMany && cited(s) > 0));
}
