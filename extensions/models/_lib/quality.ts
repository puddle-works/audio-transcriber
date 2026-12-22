/**
 * The verdict on a transcript, from its lines and its recording's levels.
 * Nothing here reads a file.
 *
 * @module
 */
import { type Levels, SAMPLE_RATE } from "./audio.ts";

/** Why a transcript is suspect. */
export type Reason =
  | { kind: "repeated"; line: string; count: number; text: string }
  | {
    kind: "silent";
    startSeconds: number;
    endSeconds: number;
    text: string;
  }
  | { kind: "slow"; text: string }
  | { kind: "short"; text: string }
  | { kind: "no-recording"; text: string }
  | { kind: "unreadable"; text: string };

/** A transcript's verdict and what it rests on. */
export interface Assessment {
  verdict: "good" | "suspect";
  reasons: Reason[];
  /** The recording's length, or null when it is not known. */
  durationSeconds: number | null;
  /** Transcript words per minute of audio, or null when not known. */
  wordsPerMinute: number | null;
}

/** The two limits that are settings. */
export interface Limits {
  silenceLevelDb: number;
  minWordsPerMinute: number;
}

const REPEATS = 5;
const SILENT_SECONDS = 60;
const SHORT_SECONDS = 5;

/** Seconds as `m:ss`; minutes go past 59. */
export function clock(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** Text on one line, without control or bidirectional characters, cut at `max`. */
export function oneLine(text: string, max = 120): string {
  const clean = text
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  const characters = [...clean];
  return characters.length > max
    ? characters.slice(0, max - 1).join("") + "…"
    : clean;
}

/** A transcript's lines, without time marks and blank lines. */
export function transcriptLines(text: string): string[] {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/^\s*\[(?:\d+:)?\d+:\d{2}\]/, "").trim())
    .filter((line) => line !== "");
}

/** The recording's length in seconds. */
export function durationOf(levels: Levels): number | null {
  if (!levels.ok) return null;
  return levels.windows.reduce((n, w) => n + w.samples, 0) / SAMPLE_RATE;
}

/** Runs of one line, `REPEATS` or more long. Letter case and spacing don't count. */
function repeats(lines: string[]): Reason[] {
  const same = (line: string) =>
    line.normalize("NFC").toLowerCase().replace(/\s+/g, " ");
  const found: Reason[] = [];
  let start = 0;
  for (let i = 1; i <= lines.length; i++) {
    if (i < lines.length && same(lines[i]) === same(lines[start])) continue;
    const count = i - start;
    if (count >= REPEATS) {
      const line = oneLine(lines[start]);
      found.push({
        kind: "repeated",
        line,
        count,
        text: `"${line}" ${count} times in a row`,
      });
    }
    start = i;
  }
  return found;
}

/** Stretches of `SILENT_SECONDS` or more in which every window is below the level. */
function silences(levels: Levels & { ok: true }, belowDb: number): Reason[] {
  const found: Reason[] = [];
  let at = 0;
  let start = 0;
  const end = () => {
    if (at - start < SILENT_SECONDS * SAMPLE_RATE) return;
    const startSeconds = start / SAMPLE_RATE;
    const endSeconds = at / SAMPLE_RATE;
    found.push({
      kind: "silent",
      startSeconds,
      endSeconds,
      text: `silent from ${clock(startSeconds)} to ${clock(endSeconds)}`,
    });
  };
  for (const { samples, db } of levels.windows) {
    if (db >= belowDb) {
      end();
      start = at + samples;
    }
    at += samples;
  }
  end();
  return found;
}

/** Judge a transcript. `levels` is null when it has no recording. */
export function assess(
  lines: string[],
  levels: Levels | null,
  limits: Limits,
): Assessment {
  const reasons = repeats(lines);
  const durationSeconds = levels && durationOf(levels);
  let wordsPerMinute: number | null = null;
  if (levels === null) {
    reasons.push({
      kind: "no-recording",
      text:
        "no recording of that name, so its silences and words per minute are not known",
    });
  } else if (!levels.ok || !durationSeconds) {
    reasons.push({
      kind: "unreadable",
      text: `${
        levels.ok ? "the recording has no sound in it" : levels.reason
      }, so its silences and words per minute are not known`,
    });
  } else {
    reasons.push(...silences(levels, limits.silenceLevelDb));
    const words = lines.flatMap((line) => line.split(/\s+/)).length;
    const pace = words * 60 / durationSeconds;
    // Rounded down, so that a pace just under the floor never reads as the floor.
    wordsPerMinute = Math.floor(pace);
    if (pace < limits.minWordsPerMinute) {
      reasons.push({
        kind: "slow",
        text:
          `${wordsPerMinute} words a minute, below ${limits.minWordsPerMinute}`,
      });
    }
    if (durationSeconds < SHORT_SECONDS) {
      const tenths = Math.floor(durationSeconds * 10) / 10;
      reasons.push({
        kind: "short",
        text:
          `the recording is only ${tenths} seconds long, under ${SHORT_SECONDS}`,
      });
    }
  }
  return {
    verdict: reasons.length === 0 ? "good" : "suspect",
    reasons,
    durationSeconds,
    wordsPerMinute,
  };
}

/** The answer's text: the verdict line, then a line per reason. */
export function answerText(
  name: string,
  folder: string,
  { verdict, reasons, durationSeconds, wordsPerMinute }: Assessment,
): string {
  const where = folder ? ` in ${oneLine(folder)}` : "";
  const figures = durationSeconds === null
    ? ""
    : ` (${clock(durationSeconds)}, ${wordsPerMinute} words a minute)`;
  return [
    `${verdict === "good" ? "Good" : "Suspect"}: transcript ${
      oneLine(name)
    }${where}${figures}`,
    ...reasons.map((reason) => `- ${reason.text}`),
  ].join("\n");
}
