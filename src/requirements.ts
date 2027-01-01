/** Reads the minimum requirements out of a posting's text with plain rules (no AI). */

export interface Requirements {
  /** Every "N years of experience" the posting requires, lowest first. */
  years: number[];
  /** Lowest degree the posting mentions. */
  degree: "bachelor" | "master" | "phd" | null;
  usCitizen: boolean;
  activeClearance: boolean;
  /** Building-services, construction or utility-grid work. */
  buildingOrGrid: boolean;
}

const WORDS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const YEARS = /\b(\d{1,2}|zero|one|two|three|four|five|six|seven|eight|nine|ten)\b\s*(?:\(\d{1,2}\)\s*)?\+?\s*(?:(?:-|–|—|to)\s*(?:\d{1,2}|one|two|three|four|five)\s*\+?\s*)?(?:or more\s+)?(?:years?|yrs?)\b/gi;
const EXPERIENCE = /experience|professional|industry|hands-on|relevant|working (?:with|in|on)|background in|practice/i;
const OPTIONAL = /preferred|nice to have|bonus|a plus|desired/i;
const NOT_EXPERIENCE = /founded|over the (?:last|past)|for (?:over|more than|nearly) \w+ years|years? (?:old|of age)|history|anniversary|vest|contract|degree program|in business|our company/i;

/** "5+ years in…", "2-4 years designing…": clearly asking for experience without using the word. */
const ASKS = /(?:\+|\d\s*(?:-|–|—|to)\s*\d+)\s*(?:years?|yrs?)[’']?\s+(?:of|in|as|with|working|\w+ing)\b/i;
const OPTIONAL_HEADING = /preferred|nice[- ]to[- ]have|bonus|pluses|desired|stand out|extra credit/i;
const HEADING = /qualifications|requirements|required|minimum|basic|responsibilit|about|who you are|what you|you have|education|benefits|compensation|role|skills/i;
/** Describing the team or listing US states, not asking for a degree. */
const NOT_DEGREE = /programs? like|(?:our|the) team|team (?:includes|of)|and others from|alumni|founders|colleagues|licen[cs]e|\([A-Z]{2}\), \w+/i;

const BACHELOR = /\bbachelor(?:['’]?s)?\b|\bundergrad(?:uate)?\b|\b(?:BS|BSc|BA|BSEE|BSCE|BEng|B\.S\.?|B\.A\.?|B\.Eng)(?![\w])/;
const BACHELOR_I = /\bbachelor|\bundergrad|\bfour[- ]year degree|\b4[- ]year degree|\bcollege degree/i;
const MASTER = /\b[Mm]aster(?:['’]?s)\b|\bMASTER['’]?S\b|\b(?:MSc|MSEE|MEng|M\.S\.?|M\.Eng)(?![\w])|\bMS\b(?!\s*(?:Office|Excel|Word|Teams|Project|SQL))/;
const PHD = /\bph\.?\s?d\b|\bdoctora(?:l|te)\b/i;

/** Drops the parts of a posting under headings such as "Preferred qualifications". */
function requiredPart(text: string): string {
  let optional = false;
  return text.split("\n").filter((line) => {
    const s = line.trim();
    if (s && s.length <= 70 && !/^[•\-*·]/.test(s) && !/\d/.test(s)) {
      if (OPTIONAL_HEADING.test(s)) optional = true;
      else if (HEADING.test(s) || /:$/.test(s)) optional = false;
    }
    return !optional;
  }).join("\n");
}

function mentionsDegree(text: string, degree: RegExp): boolean {
  const all = new RegExp(degree.source, `${degree.flags.replace("g", "")}g`);
  for (const m of text.matchAll(all)) {
    const line = lineAround(text, m.index, m[0].length);
    if (!NOT_DEGREE.test(line) && !OPTIONAL.test(line)) return true;
  }
  return false;
}

/** The sentence or bullet around a match. */
function lineAround(text: string, index: number, length: number): string {
  const start = Math.max(text.lastIndexOf("\n", index), text.lastIndexOf(". ", index)) + 1;
  const ends = [text.indexOf("\n", index + length), text.indexOf(". ", index + length)].filter((i) => i >= 0);
  return text.slice(start, ends.length ? Math.min(...ends) : undefined);
}

export function readRequirements(whole: string): Requirements {
  const text = requiredPart(whole);
  const years: number[] = [];
  for (const m of text.matchAll(YEARS)) {
    const line = lineAround(text, m.index, m[0].length);
    if (!(EXPERIENCE.test(line) || ASKS.test(line.slice(line.indexOf(m[0])))) || OPTIONAL.test(line) || NOT_EXPERIENCE.test(line)) continue;
    // "Ideally 3 years" is a wish; "3 years, ideally in radio" is still a requirement.
    if (/ideally/i.test(line.slice(0, line.indexOf(m[0])))) continue;
    const n = WORDS[m[1]!.toLowerCase()] ?? Number(m[1]);
    if (n <= 20) years.push(n);
  }
  const degree = BACHELOR.test(whole) || BACHELOR_I.test(whole) ? "bachelor" : mentionsDegree(text, MASTER) ? "master" : mentionsDegree(text, PHD) ? "phd" : null;
  const buildingHits = new Set(
    (whole.match(/\bMEP\b|\bHVAC\b|\bRevit\b|\bsubstations?\b|building systems?|construction (?:documents|drawings|administration)|National Electrical Code|\bNEC\b|power (?:transmission|distribution) (?:lines?|systems?)|electric utilit(?:y|ies)|switchgear/gi) ?? []).map((s) => s.toLowerCase()),
  );
  return {
    years: years.sort((a, b) => a - b),
    degree,
    usCitizen: /(?:must|require[sd]?|only|need)[^.\n]{0,80}\b(?:U\.?S\.?|United States) (?:citizen|person)|\b(?:U\.?S\.?|United States) citizen(?:ship)?[^.\n]{0,40}(?:required|only|is a must)/i.test(whole),
    activeClearance: /\b(?:active|current)\s+(?:[\w./]+\s+){0,3}(?:clearance|TS\/SCI|top secret)/i.test(whole),
    buildingOrGrid: buildingHits.size >= 2 || buildingHits.has("mep"),
  };
}

const STUDYING = /\b(?:pursuing|enrol(?:l?ed|l?ment|ling)|working towards?|students?|candidates?)\b/i;
const GRADUATE = /\bgraduate[- ](?:level|students?|degree|program|school)\b/i;
/** Each sentence or bullet. Initials such as "M.S." don't end one. */
const sentences = (text: string): string[] => text.replace(/\b(Ph|[MB])\.\s?(D|S|A|Eng)\b\.?/g, "$1$2").split(/\n|[.;!?]\s+|\s•\s/);

/**
 * Whether a job is for people already in a master's or PhD program. One that also takes undergraduates isn't. What Claude
 * noted as missing counts too, because postings word this in many ways.
 */
export function wantsGradStudent(description: string, missing: string[] = []): boolean {
  const asks = (list: string[]) => list.filter((s) => STUDYING.test(s) && !OPTIONAL.test(s));
  const grad = (s: string) => MASTER.test(s) || PHD.test(s) || GRADUATE.test(s);
  const undergrad = (s: string) => BACHELOR.test(s) || BACHELOR_I.test(s) || /\b(?:rising|college) (?:juniors?|seniors?)\b/i.test(s);
  const noted = asks(sentences(missing.join("\n")));
  if (noted.some((s) => grad(s) && !undergrad(s))) return true;
  const stated = asks(sentences(requiredPart(description)));
  return stated.some(grad) && !stated.some(undergrad);
}
