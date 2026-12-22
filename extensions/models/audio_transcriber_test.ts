/**
 * Tests for @puddleworks/audio-transcriber.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./audio_transcriber.ts";

/** Values for the required inputs. */
const REQUIRED = {};

/**
 * Placeholders that only need to pass the schema: these tests stub `check`.
 * Tests of the real behaviour call `check` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {
  audioFolder: "example",
  transcriptsFolder: "example",
  whisperBehavior: "example",
  silenceLevelDb: "-50",
  minWordsPerMinute: "40",
};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/audio-transcriber");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), ["name"]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { name: "" });
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["name", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("every setting has its agreed default", () => {
  assertEquals(GlobalArgsSchema.parse({}), {
    audioFolder: "~/Recordings/IC-Recorder/audio",
    transcriptsFolder: "~/Recordings/IC-Recorder/transcripts",
    whisperBehavior: "mlx-whisper-calls",
    silenceLevelDb: "-50",
    minWordsPerMinute: "40",
  });
  assertEquals(GlobalArgsSchema.safeParse(SETTINGS).success, true);
});

Deno.test("a limit that isn't a number in range is refused", () => {
  const wrong: Array<[string, string[]]> = [
    ["silenceLevelDb", ["", " ", "loud", "1", "-Infinity", "NaN"]],
    ["minWordsPerMinute", ["", " ", "few", "-1", "Infinity", "40 words"]],
  ];
  for (const [name, values] of wrong) {
    for (const value of values) {
      assertEquals(
        GlobalArgsSchema.safeParse({ ...SETTINGS, [name]: value }).success,
        false,
        `${name}=${value}`,
      );
    }
    assertEquals(
      GlobalArgsSchema.safeParse({ ...SETTINGS, [name]: "0" }).success,
      true,
    );
  }
});

Deno.test("check writes one result resource with the arguments it ran with", async () => {
  using checkStub = stub(behaviour, "check", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.check.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(checkStub, 0, [args, SETTINGS, undefined]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});
