/**
 * @puddleworks/audio-transcriber — Transcribe, quality-check and classify recordings
 *
 * Transcribe the voice recordings in one folder that have no transcript yet, on this Mac with whisper, and give each transcript a quality verdict, good or suspect with reasons, from fixed checks on its text and its recording.
 *
 * Two methods. `check` reads only: it judges one transcript, or all of them,
 * and never transcribes. `transcribe` gives every recording that has no
 * transcript a new one, through the `@mgreten/mlx-whisper` behavior, and never
 * changes one that is there.
 *
 * Out of scope:
 * - Classifying calls into categories or moving files into category folders (#130 covers classifying with Claude)
 * - Speaker labels and relabelling speakers (from #160; a later revision)
 * - Copying recordings off the device (#86)
 * - Hosted transcription APIs
 * - Deleting audio or transcripts
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Levels, readLevels } from "./_lib/audio.ts";
import {
  expandHome,
  listRecordings,
  listTranscripts,
  type NamedFile,
  nameKey,
  writeNewTranscript,
} from "./_lib/files.ts";
import {
  answerText,
  assess,
  type Assessment,
  clock,
  durationOf,
  type Limits,
  oneLine,
  transcriptLines,
} from "./_lib/quality.ts";

/** A number given as text, as `--global-arg` gives it. */
function numeric(allowed: (value: number) => boolean, message: string) {
  return z.string().refine(
    (text) =>
      text.trim() !== "" && Number.isFinite(Number(text)) &&
      allowed(Number(text)),
    message,
  );
}

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({
  audioFolder: z.string().min(1).default("~/Recordings/IC-Recorder/audio")
    .describe("Folder the recordings are in."),
  transcriptsFolder: z.string().min(1).default(
    "~/Recordings/IC-Recorder/transcripts",
  ).describe(
    "Folder the transcripts are in. Its category subfolders are searched too; new transcripts are written at its top.",
  ),
  whisperBehavior: z.string().min(1).default("mlx-whisper-calls").describe(
    "Name of the @mgreten/mlx-whisper behavior that transcribes, set up for English with condition-on-previous-text off.",
  ),
  silenceLevelDb: numeric((n) => n <= 0, "must be a number of dBFS, 0 or less")
    .default("-50").describe(
      "A second of audio quieter than this level, in dBFS, is silent.",
    ),
  minWordsPerMinute: numeric((n) => n >= 0, "must be a number, 0 or more")
    .default("40").describe(
      "Fewer transcript words than this per minute of audio is suspect.",
    ),
});
/** The settings, as the methods receive them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `check` — one per specification input. */
export const RunArgsSchema = z.object({
  name: z.string().default("").describe(
    "The recording to check, by its file name without the extension, such as 261111_1336. Empty checks every transcript.",
  ),
});
/** The inputs of one check. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

const verdict = z.enum(["good", "suspect"]);
const seconds = z.number().nonnegative();
const text = z.string();

/** Why a transcript is suspect: what was found, and a line of text that says it. */
export const ReasonSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("repeated"),
    line: z.string(),
    count: z.number().int(),
    text,
  }),
  z.object({
    kind: z.literal("silent"),
    startSeconds: seconds,
    endSeconds: seconds,
    text,
  }),
  z.object({ kind: z.literal("slow"), text }),
  z.object({ kind: z.literal("short"), text }),
  z.object({ kind: z.literal("no-recording"), text }),
  z.object({ kind: z.literal("unreadable"), text }),
]);

/** One checked transcript. */
export const CheckedSchema = z.object({
  name: z.string().describe("The transcript's name, without .txt"),
  folder: z.string().describe("The subfolder it is in; empty at the top"),
  durationSeconds: seconds.nullable().describe(
    "The recording's length; null when there is none to read",
  ),
  wordsPerMinute: z.number().int().nullable().describe(
    "Transcript words per minute of audio, rounded down; null when not known",
  ),
  verdict,
  reasons: z.array(ReasonSchema),
  text: z.string().describe("The answer: the verdict, then a line per reason"),
});
/** One checked transcript. */
export type Checked = z.infer<typeof CheckedSchema>;

/** What `check` stores: one item per transcript asked for, none when there is no such transcript. */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(CheckedSchema),
  ranAt: z.iso.datetime(),
});
/** One check's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** One recording, after a run of `transcribe`. */
export const TranscriptionSchema = z.object({
  name: z.string().describe("The recording's name, without its extension"),
  durationSeconds: seconds.nullable().describe(
    "Its length; null when it can't be read",
  ),
  status: z.enum(["transcribed", "skipped", "failed"]),
  detail: z.string().describe(
    "Why it was skipped or failed; empty when transcribed",
  ),
  verdict: verdict.nullable().describe(
    "Its transcript's verdict; null when it has none of its own",
  ),
  reasons: z.array(ReasonSchema),
});
/** One recording, after a run of `transcribe`. */
export type Transcription = z.infer<typeof TranscriptionSchema>;

/** What `transcribe` stores: one item per recording. */
export const TranscriptionsSchema = z.object({
  items: z.array(TranscriptionSchema),
  ranAt: z.iso.datetime(),
});

/** Reads a recording's levels. Tests pass a stand-in. */
export type ReadLevels = (
  path: string,
  signal?: AbortSignal,
) => Promise<Levels>;

/** What `transcribe` needs from swamp to call the whisper behavior. */
export interface WhisperContext {
  runModel: (call: {
    definition: string;
    method: string;
    arguments: Record<string, unknown>;
  }) => Promise<
    | { ok: true; resources: Array<{ name: string }> }
    | { ok: false; error: { message: string } }
  >;
  readModelData: (
    modelName: string,
    specName?: string,
  ) => Promise<Array<{ name: string; attributes: unknown }>>;
  signal?: AbortSignal;
}

/** How many recordings are read at once. */
const AT_ONCE = 4;
/** swamp allows this many calls to another behavior in one run. */
const MAX_CALLS = 100;
/** Why a recording past that limit is skipped. */
const LEFT_OVER = `over ${MAX_CALLS} in one run, run it again`;

/** The files in a folder a setting names; a folder that can't be read names the setting. */
async function filesIn(
  list: (folder: string) => Promise<NamedFile[]>,
  settings: GlobalArgs,
  setting: "audioFolder" | "transcriptsFolder",
): Promise<NamedFile[]> {
  try {
    return await list(expandHome(settings[setting]));
  } catch (error) {
    throw new Error(
      `${setting}: can't read ${settings[setting]}: ${messageOf(error)}`,
    );
  }
}

/** An error's message on one line. A long one keeps its start and its end, where a program's own error has its cause. */
function messageOf(error: unknown): string {
  const text = [
    ...oneLine(
      error instanceof Error ? error.message : String(error),
      Infinity,
    ),
  ];
  return text.length <= 300
    ? text.join("")
    : `${text.slice(0, 97).join("")} … ${text.slice(-200).join("")}`;
}

function limitsOf(settings: GlobalArgs): Limits {
  return {
    silenceLevelDb: Number(settings.silenceLevelDb),
    minWordsPerMinute: Number(settings.minWordsPerMinute),
  };
}

/** The first file of each name, by the form names are compared in. */
function byName(files: NamedFile[]): Map<string, NamedFile> {
  const first = new Map<string, NamedFile>();
  for (const file of files) {
    const key = nameKey(file.name);
    if (!first.has(key)) first.set(key, file);
  }
  return first;
}

/** `work` on every item, `AT_ONCE` at a time, with the results in order. */
async function eachOf<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]);
      }
    }),
  );
  return results;
}

/** Judge the transcript of this name, or every transcript when the name is empty. */
export async function check(
  args: RunArgs,
  settings: GlobalArgs,
  signal?: AbortSignal,
  levelsOf: ReadLevels = readLevels,
): Promise<Checked[]> {
  const recordings = byName(
    await filesIn(listRecordings, settings, "audioFolder"),
  );
  const transcripts = await filesIn(
    listTranscripts,
    settings,
    "transcriptsFolder",
  );
  // The name is only compared with the names found, never made into a path.
  const wanted = args.name === ""
    ? transcripts
    : transcripts.filter((t) => nameKey(t.name) === nameKey(args.name));
  return await eachOf(wanted, async ({ name, folder, path }) => {
    const recording = recordings.get(nameKey(name));
    const levels = recording ? await levelsOf(recording.path, signal) : null;
    const lines = transcriptLines(await Deno.readTextFile(path));
    const assessment = assess(lines, levels, limitsOf(settings));
    // The answer names the folder only to tell two of one name apart.
    const shared = wanted.filter((t) => nameKey(t.name) === nameKey(name));
    return {
      name,
      folder,
      ...assessment,
      text: answerText(name, shared.length > 1 ? folder : "", assessment),
    };
  });
}

/** What whisper heard in one recording, as a transcript's text. */
async function listen(
  recording: NamedFile,
  behavior: string,
  context: WhisperContext,
): Promise<string> {
  const called = await context.runModel({
    definition: behavior,
    method: "transcribe",
    arguments: { audioPath: recording.path, instanceName: recording.name },
  });
  if (!called.ok) throw new Error(called.error.message);
  const stored = (await context.readModelData(behavior, "transcript"))
    .filter((r) => called.resources.some((made) => made.name === r.name))
    .map((r) => r.attributes as { audioPath?: string; transcriptJson?: string })
    .find((r) => r?.audioPath === recording.path);
  if (typeof stored?.transcriptJson !== "string") {
    throw new Error(`${behavior} stored no transcript of this recording`);
  }
  let segments;
  try {
    segments = z.object({
      segments: z.array(z.object({ start: z.number(), text: z.string() })),
    }).parse(JSON.parse(stored.transcriptJson)).segments;
  } catch {
    // The error could quote the call, so it is not passed on.
    throw new Error(`${behavior} stored a transcript that can't be read`);
  }
  return segments
    .map(({ start, text }) => ({ start, text: oneLine(text, Infinity) }))
    .filter(({ text }) => text !== "")
    .map(({ start, text }) => `[${clock(start)}] ${text}\n`)
    .join("");
}

/** Transcribe every recording that has no transcript yet, and record every recording. */
export async function transcribe(
  settings: GlobalArgs,
  context: WhisperContext,
  levelsOf: ReadLevels = readLevels,
): Promise<Transcription[]> {
  const recordings = await filesIn(listRecordings, settings, "audioFolder");
  const transcripts = async () =>
    byName(await filesIn(listTranscripts, settings, "transcriptsFolder"));
  const before = await transcripts();
  const folder = expandHome(settings.transcriptsFolder);
  const levels = await eachOf(
    recordings,
    (recording) => levelsOf(recording.path, context.signal),
  );
  const first = byName(recordings);

  let calls = 0;
  const records: Transcription[] = [];
  for (const [i, recording] of recordings.entries()) {
    context.signal?.throwIfAborted();
    const key = nameKey(recording.name);
    const record = (
      status: Transcription["status"],
      detail: string,
      judged?: Assessment,
    ) =>
      records.push({
        name: recording.name,
        durationSeconds: durationOf(levels[i]),
        status,
        detail,
        verdict: judged?.verdict ?? null,
        reasons: judged?.reasons ?? [],
      });
    const judge = (text: string) =>
      assess(transcriptLines(text), levels[i], limitsOf(settings));

    const used = first.get(key)!;
    if (used !== recording) {
      const file = used.path.split("/").pop()!;
      record("skipped", `another recording has this name: ${oneLine(file)}`);
      continue;
    }
    const there = before.get(key);
    if (there) {
      record(
        "skipped",
        "it has a transcript already",
        judge(await Deno.readTextFile(there.path)),
      );
      continue;
    }
    const heard = levels[i];
    if (!heard.ok) {
      record("failed", heard.reason);
      continue;
    }
    if (calls === MAX_CALLS) {
      record("skipped", LEFT_OVER);
      continue;
    }
    calls++;
    try {
      const text = await listen(recording, settings.whisperBehavior, context);
      // One may have been filed, in any subfolder, while whisper listened.
      const written = !(await transcripts()).has(key) &&
        await writeNewTranscript(folder, recording.name, text);
      if (written) {
        record("transcribed", "", judge(text));
      } else {
        const filed = (await transcripts()).get(key);
        record(
          "skipped",
          "it was given a transcript during the run",
          filed && judge(await Deno.readTextFile(filed.path)),
        );
      }
    } catch (error) {
      context.signal?.throwIfAborted();
      record("failed", messageOf(error));
    }
  }
  return records;
}

/** What the methods call. Tests swap these to check the wiring without the real behaviour. */
export const behaviour = { check, transcribe };

interface Logger {
  info: (text: string, values?: Record<string, unknown>) => void;
  warning: (text: string, values?: Record<string, unknown>) => void;
}

interface MethodContext {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/audio-transcriber` model: `check` judges transcripts, `transcribe` makes the missing ones. */
export const model = {
  type: "@puddleworks/audio-transcriber",
  version: "2026.12.22.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "The transcripts checked: name, duration, words per minute, and the verdict, good or suspect with each reason. Empty when there is no transcript of that name.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    transcriptions: {
      description:
        "Every recording after a run of transcribe: name, duration, transcribed, skipped or failed, and its transcript's verdict with each reason.",
      schema: TranscriptionsSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    check: {
      description:
        "Give one transcript, or every transcript, a quality verdict from its text and its recording. Reads only; never transcribes.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.check(
          args,
          context.globalArgs,
          context.signal,
        );
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
    transcribe: {
      description:
        "Transcribe every recording that has no transcript yet, on this Mac with whisper, and record each recording with its transcript's verdict. Never changes a transcript that is there.",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: MethodContext & WhisperContext & { logger: Logger },
      ) => {
        const items = await behaviour.transcribe(context.globalArgs, context);
        const handle = await context.writeResource(
          "transcriptions",
          "transcriptions",
          { items, ranAt: new Date().toISOString() },
        );
        const count = (status: Transcription["status"]) =>
          items.filter((item) => item.status === status).length;
        context.logger.info(
          "{transcribed} transcribed, {skipped} skipped, {failed} failed",
          {
            transcribed: count("transcribed"),
            skipped: count("skipped"),
            failed: count("failed"),
          },
        );
        const left = items.filter((item) => item.detail === LEFT_OVER).length;
        if (left > 0) {
          context.logger.warning("{left} recordings were left over: {why}", {
            left,
            why: LEFT_OVER,
          });
        }
        const failed = items.filter((item) => item.status === "failed");
        if (failed.length > 0) {
          throw new Error(
            `${failed.length} of ${items.length} recordings could not be transcribed: ${
              failed.map((f) => `${oneLine(f.name)} (${f.detail})`).join("; ")
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
  },
};
