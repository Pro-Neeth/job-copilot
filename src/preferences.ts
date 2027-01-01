import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { companyKey } from "./text.ts";
import type { ClaudeSettings } from "./score.ts";
import type { FollowUpSettings } from "./followups.ts";

interface TrackConfig { id: string; label: string; points: number; titles: string[] }

interface PreferencesFile {
  graduation: string;
  maxYearsExperience: number;
  /** Older internships are filtered out. Leave it out for no limit. */
  internshipsPostedWithinDays?: number;
  /** The same for every other job. */
  fullTimePostedWithinDays?: number;
  tracks: TrackConfig[];
  excludeTitles: string[];
  seniorTitles: string[];
  lowerRankTitles: string[];
  skills: string[];
  favoriteCompanies: string[];
  blockedCompanies: string[];
  /** Building and construction firms: skipped, except for ML roles. */
  constructionCompanies: string[];
  claude: ClaudeSettings;
  /** maybesFrom is the lowest score a "maybe" needs for Start applying to go on with it. Leave it out to keep to Best matches. */
  apply: { maxOpenForms: number; agreeToRequired: boolean; maybesFrom?: number | null };
  schedule: { listsEveryHours: number; boardsEveryHours: number };
  /** Reading Gmail for employers' replies. Off unless set; older files don't have it. */
  followUps?: Partial<FollowUpSettings>;
}

export interface Preferences {
  /** Changes when the file changes, so saved jobs get re-checked. */
  hash: string;
  graduation: Date;
  maxYears: number;
  internshipDays: number | null;
  fullTimeDays: number | null;
  tracks: { id: string; label: string; points: number; pattern: RegExp }[];
  exclude: RegExp;
  senior: RegExp;
  lowerRank: RegExp;
  skills: { name: string; pattern: RegExp }[];
  favorites: Set<string>;
  blocked: Set<string>;
  construction: RegExp;
  claude: ClaudeSettings;
  apply: { maxOpenForms: number; agreeToRequired: boolean; maybesFrom: number | null };
  skillNames: string[];
  schedule: { listsEveryHours: number; boardsEveryHours: number };
  followUps: FollowUpSettings;
}

/**
 * Builds one pattern from plain phrases. Phrases match whole words, "*" stands for
 * any word ending, and a space also matches a hyphen or slash.
 */
export function phrases(list: string[], flags = "i"): RegExp {
  if (list.length === 0) return /(?!)/;
  const parts = list.map((p) =>
    p.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "\\w*").replace(/\s+/g, "[\\s\\-/&,]+"),
  );
  return new RegExp(`(?<![\\w])(?:${parts.join("|")})(?![\\w])`, flags);
}

export function parsePreferences(json: string): Preferences {
  const f = JSON.parse(json) as PreferencesFile;
  const graduation = new Date(`${f.graduation}-01T00:00:00Z`);
  if (Number.isNaN(graduation.getTime())) throw new Error('preferences.json: "graduation" must look like "2027-05"');
  if (!f.tracks?.length) throw new Error('preferences.json: "tracks" needs at least one entry');
  return {
    hash: createHash("sha256").update(json).digest("hex").slice(0, 16),
    graduation,
    maxYears: f.maxYearsExperience,
    internshipDays: f.internshipsPostedWithinDays ?? null,
    fullTimeDays: f.fullTimePostedWithinDays ?? null,
    tracks: f.tracks.map((t) => ({ id: t.id, label: t.label, points: t.points, pattern: phrases(t.titles) })),
    exclude: phrases(f.excludeTitles),
    senior: phrases(f.seniorTitles),
    lowerRank: phrases(f.lowerRankTitles),
    skills: f.skills.map((name) => ({ name, pattern: phrases([name]) })),
    favorites: new Set(f.favoriteCompanies.map(companyKey)),
    blocked: new Set(f.blockedCompanies.map(companyKey)),
    construction: phrases(f.constructionCompanies),
    claude: f.claude,
    apply: { ...f.apply, maybesFrom: f.apply.maybesFrom ?? null },
    skillNames: f.skills,
    schedule: f.schedule,
    followUps: { enabled: f.followUps?.enabled ?? false, everyHours: f.followUps?.everyHours ?? 24, lookBackDays: f.followUps?.lookBackDays ?? 90 },
  };
}

export function loadPreferences(path: string): Preferences {
  return parsePreferences(readFileSync(path, "utf8"));
}
