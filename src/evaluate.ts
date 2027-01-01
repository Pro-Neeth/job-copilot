import type { Evaluation, JobFacts, JobType, Verdict } from "./types.ts";
import type { Preferences } from "./preferences.ts";
import { jobInUS } from "./location.ts";
import { readRequirements } from "./requirements.ts";
import { companyKey } from "./text.ts";

const INTERN = /\b(intern|interns|internship|internships|co-?op)\b/i;
const EARLY = /\bnew[- ]?(?:college[- ]?)?grad(?:uate)?s?\b|\bgraduate\b|\bearly[- ]career\b|\bentry[- ]level\b|\buniversity\b|\bcollege\b|\bcampus\b|\bjunior\b|\bjr\b|\b(?:engineer|scientist|analyst|developer) (?:i|1)\b|\brotational\b|\bassociate\b(?=.*\b(?:engineer|scientist|analyst|developer))/i;
/** "Engineer 2", "Level 3": past entry level, unless the title also covers level 1. */
const LEVEL = /\b(?:engineer|scientist|researcher|analyst|developer|designer|level)\s*[2-9]\b/i;
const SEASON_START: Record<string, number> = { winter: 0, spring: 0, summer: 5, fall: 8, autumn: 8 };
const DAY = 86_400_000;

export type TitleMatch = { track: string } | { rejected: string };

/** Decides from the title alone whether a posting is worth keeping. */
export function matchTitle(title: string, prefs: Preferences): TitleMatch {
  if (prefs.exclude.test(title)) return { rejected: "Type of work you ruled out" };
  if (prefs.senior.test(title) || LEVEL.test(title)) return { rejected: "Too senior" };
  const track = prefs.tracks.find((t) => t.pattern.test(title));
  return track ? { track: track.id } : { rejected: "Not one of your roles" };
}

export function termsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(winter|spring|summer|fall|autumn)\b\s*(?:of\s*)?['’]?(20\d\d)\b|\b(20\d\d)\s*[-–]?\s*(winter|spring|summer|fall|autumn)\b/gi)) {
    const season = (m[1] ?? m[4])!.toLowerCase();
    out.add(`${season[0]!.toUpperCase()}${season.slice(1)} ${m[2] ?? m[3]}`);
  }
  return [...out];
}

function termStart(term: string): Date | null {
  const m = /^(\w+) (20\d\d)$/.exec(term);
  const month = m && SEASON_START[m[1]!.toLowerCase()];
  return m && month != null ? new Date(Date.UTC(Number(m[2]), month, 1)) : null;
}

export function jobType(facts: JobFacts): JobType {
  if (INTERN.test(facts.title)) return "internship";
  if (EARLY.test(facts.title)) return "new_grad";
  return facts.typeHint ?? "entry";
}

/** How many days after it's posted a job is kept. Internships have a limit of their own. */
const keptFor = (type: JobType | null, prefs: Preferences): number | null => (type === "internship" ? prefs.internshipDays : prefs.fullTimeDays);
/** Jobs are only kept for so long after they're posted. One without a date can't be shown to be recent enough. */
export const tooOld = (type: JobType | null, postedAt: number | null, prefs: Preferences, now: number): boolean => {
  const days = keptFor(type, prefs);
  return days !== null && (postedAt === null || now - postedAt > days * DAY);
};

/** Checks a job against the preferences: does it qualify, what to know, and how to rank it. */
export function evaluate(facts: JobFacts, prefs: Preferences, now = new Date()): Evaluation {
  const type = jobType(facts);
  const match = matchTitle(facts.title, prefs);
  const track = "track" in match ? prefs.tracks.find((t) => t.id === match.track)! : prefs.tracks.at(-1)!;
  const problems: string[] = [];
  const checks: string[] = [];
  const good: string[] = [];
  let score = track.points;

  if ("rejected" in match) problems.push(match.rejected);
  if (prefs.blocked.has(companyKey(facts.company))) problems.push("Company on your skip list");
  if (track.id !== "ml" && prefs.construction.test(facts.company)) problems.push("Building or construction firm");
  if (tooOld(type, facts.postedAt, prefs, Number(now))) {
    const what = type === "internship" ? "Internship" : "Job";
    problems.push(facts.postedAt === null ? `${what} with no posting date` : `${what} posted more than ${keptFor(type, prefs)} days ago`);
  }
  const inUS = jobInUS(facts.locations);
  if (inUS === false) problems.push("Outside the US");
  if (inUS === null && !facts.locations.some((l) => /remote/i.test(l))) checks.push("Location isn't clear");

  // Dates: internship terms and graduation years.
  const terms = [...new Set([...facts.terms, ...termsIn(facts.title)])];
  const starts = terms.map(termStart).filter((d) => d !== null);
  if (starts.length) {
    const latest = new Date(Math.max(...starts.map(Number)));
    if (Number(latest) + 30 * DAY < Number(now)) problems.push(`Term has passed (${terms.join(", ")})`);
    else if (type === "internship" && latest < prefs.graduation) {
      checks.push(`Runs before you graduate (${terms.join(", ")})`);
      score -= 15;
    } else if (type === "internship") score += 5;
  } else {
    const years = [...facts.title.matchAll(/\b(20[23]\d)\b/g)].map((m) => Number(m[1]));
    if (years.length && Math.max(...years) < prefs.graduation.getUTCFullYear()) {
      checks.push(`Title says ${Math.max(...years)}; may be for an earlier class`);
      score -= 15;
    }
  }

  // Degrees as listed by the source, if it says.
  const listed = facts.degrees.map((d) => d.toLowerCase());
  const listedOnly = (...allowed: string[]) => listed.length > 0 && listed.every((d) => allowed.includes(d));
  if (listedOnly("phd", "mba")) problems.push(listed.includes("phd") ? "PhD only" : "MBA only");
  else if (listedOnly("phd", "mba", "master's")) {
    if (type === "internship") checks.push("For master's students; fits if you start grad school");
    else problems.push("Needs a master's degree");
  }

  // Requirements in the posting text.
  if (facts.description) {
    const r = readRequirements(facts.description);
    const lowest = r.years[0];
    const highest = r.years.at(-1);
    if (r.buildingOrGrid && track.id !== "ml") problems.push("Building, construction or grid work");
    if (r.degree === "phd") problems.push("PhD only");
    if (r.degree === "master" && !listed.includes("bachelor's")) {
      if (type === "internship") checks.push("Mentions a master's but not a bachelor's");
      else problems.push("Needs a master's degree");
    }
    if (lowest !== undefined && lowest > prefs.maxYears) {
      if (type === "entry") problems.push(`Asks for ${lowest}+ years of experience`);
      else checks.push(`Mentions ${lowest}+ years of experience`);
    } else if (highest !== undefined && highest > prefs.maxYears) {
      checks.push(`Mentions both ${lowest} and ${highest}+ years; may depend on degree`);
    } else if (lowest === 0) good.push("No experience required");
    else if (lowest !== undefined) checks.push(`Asks for ${lowest} year of experience; internships may count`);
    else if (type === "entry") checks.push("Doesn't say how much experience");
    if (r.activeClearance) checks.push("Mentions an active security clearance");
    if (r.usCitizen) good.push("Needs US citizenship, which you have");
    const skills = prefs.skills.filter((s) => s.pattern.test(facts.description!)).map((s) => s.name);
    if (skills.length) {
      good.push(`Mentions ${skills.slice(0, 6).join(", ")}`);
      score += Math.min(14, skills.length * 2);
    }
  } else checks.push("Open the posting to check the requirements");

  if (facts.postedAt) {
    const age = Math.floor((Number(now) - facts.postedAt) / DAY);
    score += age <= 3 ? 15 : age <= 7 ? 10 : age <= 21 ? 5 : 0;
    if (age > 90) { score -= age > 180 ? 30 : 10; checks.push(`Posted ${age} days ago`); }
  }
  score += type === "new_grad" ? 15 : type === "internship" ? 10 : 0;
  if (prefs.lowerRank.test(facts.title)) score -= 10;
  if (prefs.favorites.has(companyKey(facts.company))) { score += 20; good.push("Company you're watching"); }

  // An old posting or a term during school is worth knowing but isn't a missed requirement.
  const unmet = checks.filter((c) => !/^(Posted|Runs before)/.test(c));
  const verdict: Verdict = problems.length ? "no" : unmet.length ? "check" : "yes";
  if (verdict === "yes") score += 20;
  return { track: track.id, type, verdict, notes: problems.length ? problems : [...checks, ...good], score };
}
