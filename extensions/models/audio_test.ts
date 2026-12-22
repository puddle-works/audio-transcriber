/**
 * Tests of reading levels: the ffmpeg call and its output with a stand-in, and
 * once with the real ffmpeg on generated audio, where it is installed.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { readLevels, runFfmpeg } from "./_lib/audio.ts";
import { assess, durationOf } from "./_lib/quality.ts";

const frame = (n: number, db: string, samples: number) =>
  `frame:${n}    pts:${n * 16000}   pts_time:${n}\n` +
  `lavfi.astats.Overall.RMS_level=${db}\n` +
  `lavfi.astats.Overall.Number_of_samples=${samples}.000000\n`;

Deno.test("ffmpeg gets one recording, in one call, and writes no audio", async () => {
  const calls: string[][] = [];
  await readLevels("/x/-odd name.mp3", undefined, (args) => {
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: frame(0, "-20", 16000) });
  });
  assertEquals(calls.length, 1);
  const [args] = calls;
  assertEquals(args[args.indexOf("-i") + 1], "file:/x/-odd name.mp3");
  assertEquals(args.slice(-3), ["-f", "null", "-"]);
  assert(args.includes("-nostdin"));
  assert(args[args.indexOf("-af") + 1].includes("asetnsamples=n=16000:p=0"));
});

Deno.test("levels and samples are read a window at a time", async () => {
  const stdout = frame(0, "-45.24", 16000) + frame(1, "-inf", 16000) +
    frame(2, "-12.5", 8000);
  const got = await readLevels(
    "/x/a.mp3",
    undefined,
    () => Promise.resolve({ code: 0, stdout }),
  );
  assertEquals(got, {
    ok: true,
    windows: [
      { samples: 16000, db: -45.24 },
      { samples: 16000, db: -Infinity },
      { samples: 8000, db: -12.5 },
    ],
  });
  assertEquals(durationOf(got), 2.5);
});

Deno.test("a recording ffmpeg can't read, or with no sound in it, has no levels", async () => {
  for (const code of [1, 0]) {
    const got = await readLevels(
      "/x/a.mp3",
      undefined,
      () => Promise.resolve({ code, stdout: "" }),
    );
    assertEquals(got.ok, false);
    assertEquals(durationOf(got), null);
  }
});

Deno.test("no ffmpeg stops the run and says so", async () => {
  await assertRejects(
    () =>
      readLevels(
        "/x/a.mp3",
        undefined,
        () => Promise.reject(new Deno.errors.NotFound("no such file")),
      ),
    Error,
    "ffmpeg is not installed",
  );
});

const installed = await runFfmpeg(["-version"]).then(
  (r) => r.code === 0,
  () => false,
);

Deno.test({
  name: "the real ffmpeg: 4.5 seconds is 4.5 seconds, tone then silence",
  ignore: !installed,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const path = `${dir}/a: tone.wav`;
      const made = await runFfmpeg([
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2,apad=whole_dur=4.5",
        `file:${path}`,
      ]);
      assertEquals(made.code, 0);
      const got = await readLevels(path);
      assert(got.ok);
      assertEquals(durationOf(got), 4.5);
      assertEquals(got.windows.map((w) => w.db < -50), [
        false,
        false,
        true,
        true,
        true,
      ]);
      const verdict = assess(["one two three four five"], got, {
        silenceLevelDb: -50,
        minWordsPerMinute: 40,
      });
      assertEquals(verdict.reasons.map((r) => r.kind), ["short"]);
      await Deno.writeTextFile(`${dir}/b.mp3`, "not audio");
      assertEquals((await readLevels(`${dir}/b.mp3`)).ok, false);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
