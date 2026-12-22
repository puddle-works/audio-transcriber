/**
 * Tests of `check` and `transcribe` on temporary folders, with made-up
 * transcripts and generated levels. Whisper and ffmpeg are stand-ins.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { stub } from "jsr:@std/testing@1.0.21/mock";
import { type Levels, SAMPLE_RATE } from "./_lib/audio.ts";
import {
  behaviour,
  check,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  transcribe,
  type Transcription,
  TranscriptionsSchema,
  type WhisperContext,
} from "./audio_transcriber.ts";

/** A minute of sound. */
const MINUTE: Levels = {
  ok: true,
  windows: Array(60).fill({ samples: SAMPLE_RATE, db: -20 }),
};
const minute = () => Promise.resolve(MINUTE);
/** 60 different words: good for a minute of sound. */
const TALK = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");

/** Temporary folders with these recordings and transcripts. */
async function withFolders(
  recordings: string[],
  transcripts: Record<string, string>,
  fn: (settings: GlobalArgs, transcriptsDir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/audio`);
    await Deno.mkdir(`${dir}/text`);
    for (const name of recordings) {
      await Deno.writeTextFile(`${dir}/audio/${name}`, "");
    }
    for (const [path, text] of Object.entries(transcripts)) {
      const parent = `text/${path}`.split("/").slice(0, -1).join("/");
      await Deno.mkdir(`${dir}/${parent}`, { recursive: true });
      await Deno.writeTextFile(`${dir}/text/${path}`, text);
      await Deno.utime(`${dir}/text/${path}`, 1000, 1000);
    }
    await fn(
      GlobalArgsSchema.parse({
        audioFolder: `${dir}/audio`,
        transcriptsFolder: `${dir}/text`,
      }),
      `${dir}/text`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A stand-in for the whisper behavior; `segments` gives what it hears. */
function whisper(
  segments: (name: string) => Array<{ start: number; text: string }> | Error =
    () => [{ start: 0, text: ` ${TALK}` }],
) {
  const heard: string[] = [];
  const stored: Array<{ name: string; attributes: unknown }> = [];
  const context: WhisperContext = {
    runModel: ({ definition, method, arguments: args }) => {
      assertEquals([definition, method], ["mlx-whisper-calls", "transcribe"]);
      const audioPath = args.audioPath as string;
      const name = args.instanceName as string;
      heard.push(audioPath.split("/").pop()!);
      const got = segments(name);
      if (got instanceof Error) {
        return Promise.resolve({ ok: false, error: { message: got.message } });
      }
      stored.unshift({
        name,
        attributes: {
          audioPath,
          transcriptJson: JSON.stringify({ segments: got }),
        },
      });
      return Promise.resolve({ ok: true, resources: [{ name }] });
    },
    readModelData: (modelName, spec) => {
      assertEquals([modelName, spec], ["mlx-whisper-calls", "transcript"]);
      return Promise.resolve(stored);
    },
  };
  return { heard, stored, context };
}

/** Every file under a folder with its text and time changed. */
async function snapshot(dir: string, at = ""): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for await (const e of Deno.readDir(`${dir}/${at}`)) {
    const path = at ? `${at}/${e.name}` : e.name;
    if (e.isDirectory) Object.assign(all, await snapshot(dir, path));
    else {
      const { mtime } = await Deno.stat(`${dir}/${path}`);
      all[path] = `${mtime?.getTime()} ${await Deno.readTextFile(
        `${dir}/${path}`,
      )}`;
    }
  }
  return all;
}

Deno.test("AC1: check judges the named transcript, wherever it is filed", () =>
  withFolders(["a.mp3", "b.mp3"], {
    "calls/a.txt": "[0:01] Hello.\n" + "[0:02] Thank you.\n".repeat(6),
    "b.txt": TALK,
  }, async (settings) => {
    const items = await check({ name: "a" }, settings, undefined, minute);
    assertEquals(items.length, 1);
    const { text, reasons, ...rest } = items[0];
    assertEquals(rest, {
      name: "a",
      folder: "calls",
      durationSeconds: 60,
      wordsPerMinute: 13,
      verdict: "suspect",
    });
    assertEquals(reasons.map((r) => r.kind), ["repeated", "slow"]);
    assertEquals(
      text,
      'Suspect: transcript a (1:00, 13 words a minute)\n- "Thank you." 6 times in a row\n- 13 words a minute, below 40',
    );
    const good = await check({ name: "b" }, settings, undefined, minute);
    assertEquals(good.map((i) => i.text), [
      "Good: transcript b (1:00, 60 words a minute)",
    ]);
  }));

Deno.test("AC5: no such name gives no items, and a name is never a path", () =>
  withFolders(["a.mp3"], { "calls/a.txt": TALK }, async (settings) => {
    for (
      const name of ["x", "../text/calls/a", "calls/a", "a.txt", "a.mp3", " "]
    ) {
      assertEquals(
        await check({ name }, settings, undefined, minute),
        [],
        name,
      );
    }
  }));

Deno.test("an empty name checks every transcript; no recording is suspect", () =>
  withFolders(
    ["a.mp3"],
    { "a.txt": TALK, "one/b.txt": TALK },
    async (settings) => {
      const items = await check({ name: "" }, settings, undefined, minute);
      assertEquals(items.map((i) => [i.name, i.verdict]), [
        ["a", "good"],
        ["b", "suspect"],
      ]);
      assertEquals(items[1].reasons.map((r) => r.kind), ["no-recording"]);
    },
  ));

Deno.test("letter case never matters: typed name, transcript and recording", () =>
  withFolders(["abc.mp3"], { "ABC.txt": TALK }, async (settings) => {
    const items = await check({ name: "Abc" }, settings, undefined, minute);
    assertEquals(items.map((i) => [i.name, i.verdict]), [["ABC", "good"]]);
    const { heard, context } = whisper();
    const [record] = await transcribe(settings, context, minute);
    assertEquals([record.status, record.verdict], ["skipped", "good"]);
    assertEquals(heard, []);
  }));

Deno.test("one name in two folders gives both, each naming its folder", () =>
  withFolders(["a.mp3"], { "a.txt": TALK, "two/a.txt": "" }, async (s) => {
    const items = await check({ name: "a" }, s, undefined, minute);
    assertEquals(items.map((i) => i.text.split("\n")[0]), [
      "Good: transcript a (1:00, 60 words a minute)",
      "Suspect: transcript a in two (1:00, 0 words a minute)",
    ]);
  }));

Deno.test("at most four recordings are read at once", () => {
  const names = Array.from({ length: 9 }, (_, i) => `r${i}`);
  return withFolders(
    names.map((n) => `${n}.mp3`),
    Object.fromEntries(names.map((n) => [`${n}.txt`, TALK])),
    async (settings) => {
      let now = 0, most = 0;
      const items = await check({ name: "" }, settings, undefined, async () => {
        most = Math.max(most, ++now);
        await new Promise((done) => setTimeout(done, 5));
        now--;
        return MINUTE;
      });
      assertEquals(items.map((i) => i.name), names);
      assertEquals(most, 4);
    },
  );
});

Deno.test("a missing folder fails and names the setting", () =>
  withFolders([], {}, async (settings) => {
    const { context } = whisper();
    for (const setting of ["audioFolder", "transcriptsFolder"]) {
      const wrong = { ...settings, [setting]: "/no/such/folder" };
      await assertRejects(
        () => check({ name: "a" }, wrong, undefined, minute),
        Error,
        setting,
      );
      await assertRejects(
        () => transcribe(wrong, context, minute),
        Error,
        setting,
      );
    }
  }));

Deno.test("AC2: only recordings without a transcript are transcribed, and all are listed", () =>
  withFolders(
    ["a.mp3", "b.mp3", "c.m4a", "d.mp3"],
    { "a.txt": TALK, "calls/c.txt": "Hm." },
    async (settings, dir) => {
      const { heard, context } = whisper();
      const records = await transcribe(settings, context, minute);
      assertEquals(heard, ["b.mp3", "d.mp3"]);
      assertEquals(records.map((r) => [r.name, r.status, r.verdict]), [
        ["a", "skipped", "good"],
        ["b", "transcribed", "good"],
        ["c", "skipped", "suspect"],
        ["d", "transcribed", "good"],
      ]);
      assertEquals(records.map((r) => r.durationSeconds), [60, 60, 60, 60]);
      assertEquals(records[0].detail, "it has a transcript already");
      assertEquals(await Deno.readTextFile(`${dir}/b.txt`), `[0:00] ${TALK}\n`);
      // A second run has nothing left to do.
      await transcribe(settings, context, minute);
      assertEquals(heard.length, 2);
    },
  ));

Deno.test("a transcript has one time-marked line per segment with text", () =>
  withFolders(["a.mp3"], {}, async (settings, dir) => {
    const { context } = whisper(() => [
      { start: 0, text: " First\nline. " },
      { start: 61.9, text: "  " },
      { start: 3725.2, text: "Last." },
    ]);
    await transcribe(settings, context, minute);
    assertEquals(
      await Deno.readTextFile(`${dir}/a.txt`),
      "[0:00] First line.\n[62:05] Last.\n",
    );
  }));

Deno.test("AC4: a run leaves every existing transcript byte for byte as it was", () =>
  withFolders(
    ["a.mp3", "b.mp3", "c.mp3"],
    { "a.txt": "odd \r\n bytes", "calls/b.txt": "", "z/other.txt": "x" },
    async (settings, dir) => {
      const before = await snapshot(dir);
      await transcribe(settings, whisper().context, minute);
      const after = await snapshot(dir);
      assertEquals(
        Object.keys(after).sort(),
        [
          ...Object.keys(before),
          "c.txt",
        ].sort(),
      );
      delete after["c.txt"];
      assertEquals(after, before);
    },
  ));

Deno.test("AC4: a transcript that appears during the run is kept", () =>
  withFolders(
    ["a.mp3", "b.mp3"],
    { "calls/x.txt": TALK },
    async (settings, dir) => {
      const { context } = whisper((name) => {
        const path = name === "a" ? "a.txt" : "calls/B.txt";
        Deno.writeTextFileSync(`${dir}/${path}`, "by hand");
        return [{ start: 0, text: TALK }];
      });
      const records = await transcribe(settings, context, minute);
      assertEquals(records.map((r) => [r.status, r.verdict]), [
        ["skipped", "suspect"],
        ["skipped", "suspect"],
      ]);
      const after = await snapshot(dir);
      assertEquals(Object.keys(after).sort(), [
        "a.txt",
        "calls/B.txt",
        "calls/x.txt",
      ]);
      assertStringIncludes(after["a.txt"], "by hand");
    },
  ));

Deno.test("a recording whisper fails on is recorded, and the rest are done", () =>
  withFolders(["a.mp3", "b.mp3"], {}, async (settings, dir) => {
    const { heard, context } = whisper((name) =>
      name === "a" ? new Error("exit 1:\nno model") : [{ start: 0, text: TALK }]
    );
    const records = await transcribe(settings, context, minute);
    assertEquals(heard, ["a.mp3", "b.mp3"]);
    assertEquals(records[0], {
      name: "a",
      durationSeconds: 60,
      status: "failed",
      detail: "exit 1: no model",
      verdict: null,
      reasons: [],
    });
    assertEquals(records[1].status, "transcribed");
    assertEquals(Object.keys(await snapshot(dir)), ["b.txt"]);
  }));

Deno.test("a long whisper error keeps its start and its end, where the cause is", () =>
  withFolders(["a.mp3"], {}, async (settings) => {
    const lines = "File line of a traceback\n".repeat(80);
    const { context } = whisper(() =>
      new Error(`mlx_whisper exited 1: ${lines}ValueError: the cause`)
    );
    const [{ detail }] = await transcribe(settings, context, minute);
    assert(detail.startsWith("mlx_whisper exited 1: "), detail);
    assert(detail.endsWith("ValueError: the cause"), detail);
    assertEquals([...detail].length, 300);
  }));

Deno.test("a recording ffmpeg can't read fails with that reason, without calling whisper", () =>
  withFolders(["a.mp3"], {}, async (settings, dir) => {
    const { heard, context } = whisper();
    const reason = "ffmpeg can't read the recording";
    const records = await transcribe(
      settings,
      context,
      () => Promise.resolve({ ok: false, reason }),
    );
    assertEquals(heard, []);
    assertEquals(records.map((r) => [r.status, r.detail, r.durationSeconds]), [
      ["failed", reason, null],
    ]);
    assertEquals(await snapshot(dir), {});
  }));

Deno.test("an answer about another recording, or one that can't be read, is a failure", () =>
  withFolders(["a.mp3"], {}, async (settings, dir) => {
    for (
      const attributes of [
        { audioPath: "/other/a.mp3", transcriptJson: '{"segments":[]}' },
        { audioPath: `${settings.audioFolder}/a.mp3`, transcriptJson: "{" },
        { audioPath: `${settings.audioFolder}/a.mp3`, transcriptJson: "{}" },
      ]
    ) {
      const { context } = whisper();
      context.readModelData = () =>
        Promise.resolve([{ name: "a", attributes }]);
      const [record] = await transcribe(settings, context, minute);
      assertEquals(record.status, "failed", attributes.transcriptJson);
      assert(record.detail !== "");
      assertEquals(await snapshot(dir), {});
    }
  }));

Deno.test("two recordings with one name: the first is used, the other has no verdict", () =>
  withFolders(["a.m4a", "A.mp3"], {}, async (settings) => {
    const { heard, context } = whisper();
    const records = await transcribe(settings, context, minute);
    assertEquals(heard, ["A.mp3"]);
    assertEquals(records.map((r) => [r.status, r.verdict, r.detail]), [
      ["transcribed", "good", ""],
      ["skipped", null, "another recording has this name: A.mp3"],
    ]);
  }));

Deno.test("past 100 in one run the rest are skipped, with no verdict", () =>
  withFolders(
    Array.from({ length: 102 }, (_, i) => `r${String(i).padStart(3, "0")}.mp3`),
    {},
    async (settings) => {
      const { heard, context } = whisper();
      const records = await transcribe(settings, context, minute);
      assertEquals([heard.length, records.length], [100, 102]);
      assertEquals(
        records.slice(100).map((r) => [r.status, r.verdict, r.detail]),
        Array(2).fill(["skipped", null, "over 100 in one run, run it again"]),
      );
    },
  ));

/** Runs the transcribe method with these records; gives what it stored and logged. */
async function runMethod(items: Transcription[]) {
  const stored: Array<[string, unknown]> = [];
  const logged: string[] = [];
  const log = (level: string) => (text: string, values?: object) => {
    const filled = Object.entries(values ?? {}).reduce(
      (t, [key, value]) => t.replace(`{${key}}`, String(value)),
      text,
    );
    logged.push(`${level}: ${filled}`);
  };
  using _ = stub(behaviour, "transcribe", () => Promise.resolve(items));
  const run = model.methods.transcribe.execute({}, {
    ...whisper().context,
    globalArgs: GlobalArgsSchema.parse({}),
    logger: { info: log("info"), warning: log("warning") },
    writeResource: (spec, name, data) => {
      stored.push([spec, data]);
      return Promise.resolve({ name });
    },
  });
  const outcome = await run.then(
    (out) => out.dataHandles.map((h) => h.name).join(),
    (error: Error) => error.message,
  );
  assertEquals(stored.map(([spec]) => spec), ["transcriptions"]);
  TranscriptionsSchema.parse(stored[0][1]);
  return { outcome, logged };
}

const record = (
  name: string,
  status: Transcription["status"],
  detail = "",
): Transcription => ({
  name,
  durationSeconds: 60,
  status,
  detail,
  verdict: null,
  reasons: [],
});

Deno.test("transcribe stores its records and logs the counts", async () => {
  assertEquals(
    await runMethod([
      record("a", "transcribed"),
      record("b", "skipped", "it has a transcript already"),
    ]),
    {
      outcome: "transcriptions",
      logged: ["info: 1 transcribed, 1 skipped, 0 failed"],
    },
  );
});

Deno.test("transcribe stores its records, then fails when a recording failed", async () => {
  const { outcome, logged } = await runMethod([
    record("a", "failed", "no"),
    record("b", "transcribed"),
  ]);
  assertEquals(outcome, "1 of 2 recordings could not be transcribed: a (no)");
  assertEquals(logged, ["info: 1 transcribed, 0 skipped, 1 failed"]);
});

Deno.test("recordings left over at the limit are logged, with what to do", () =>
  withFolders(
    Array.from({ length: 102 }, (_, i) => `r${i}.mp3`),
    {},
    async (settings) => {
      const items = await transcribe(settings, whisper().context, minute);
      assertEquals((await runMethod(items)).logged, [
        "info: 100 transcribed, 2 skipped, 0 failed",
        "warning: 2 recordings were left over: over 100 in one run, run it again",
      ]);
    },
  ));

Deno.test("what check gives fits its schema", () =>
  withFolders(["a.mp3"], { "a.txt": TALK, "b.txt": "x" }, async (settings) => {
    const items = await check({ name: "" }, settings, undefined, minute);
    assertEquals(items.length, 2);
    ResultSchema.parse({
      args: { name: "" },
      items,
      ranAt: new Date().toISOString(),
    });
  }));

Deno.test("check can't transcribe, and ffmpeg is the only program run", async () => {
  const source = await Deno.readTextFile(
    new URL("audio_transcriber.ts", import.meta.url),
  );
  const start = source.indexOf("export async function check(");
  const body = source.slice(start, source.indexOf("\n}\n", start));
  assert(body.length > 100);
  assertEquals(/runModel|WhisperContext|writeNew/.test(body), false);
  let programs: string[] = [];
  for (
    const file of [
      "audio_transcriber.ts",
      "_lib/audio.ts",
      "_lib/files.ts",
      "_lib/quality.ts",
    ]
  ) {
    const text = await Deno.readTextFile(new URL(file, import.meta.url));
    programs = programs.concat(text.match(/Deno\.Command\([^,]*/g) ?? []);
  }
  assertEquals(programs, ['Deno.Command("ffmpeg"']);
});
