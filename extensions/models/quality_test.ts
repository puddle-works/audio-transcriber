/**
 * Tests of the verdict: repeats, silence, words per minute, short and missing
 * recordings, and the answer's text. Every transcript here is made up.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { type Levels, SAMPLE_RATE } from "./_lib/audio.ts";
import {
  answerText,
  assess,
  clock,
  oneLine,
  transcriptLines,
} from "./_lib/quality.ts";

const LIMITS = { silenceLevelDb: -50, minWordsPerMinute: 40 };

/** Levels from [seconds, dB] stretches; a part second becomes a short last window. */
function levels(...stretches: Array<[number, number]>): Levels {
  const windows = [];
  for (const [seconds, db] of stretches) {
    for (let s = 0; s < Math.floor(seconds); s++) {
      windows.push({ samples: SAMPLE_RATE, db });
    }
    const rest = Math.round((seconds % 1) * SAMPLE_RATE);
    if (rest > 0) windows.push({ samples: rest, db });
  }
  return { ok: true, windows };
}

/** `count` different words, ten to a line. */
function words(count: number): string[] {
  const all = Array.from({ length: count }, (_, i) => `w${i}`);
  const lines = [];
  while (all.length) lines.push(all.splice(0, 10).join(" "));
  return lines;
}

const texts = (lines: string[], l: Levels | null, limits = LIMITS) =>
  assess(lines, l, limits).reasons.map((r) => r.text);

Deno.test("AC3: a line 5 times in a row is suspect with the line and its count", () => {
  const four = [...words(100), ...Array(4).fill("Thank you.")];
  assertEquals(assess(four, levels([60, -20]), LIMITS).verdict, "good");
  const five = [...words(100), ...Array(5).fill("Thank you."), "Bye."];
  const got = assess(five, levels([60, -20]), LIMITS);
  assertEquals(got.verdict, "suspect");
  assertEquals(got.reasons, [{
    kind: "repeated",
    line: "Thank you.",
    count: 5,
    text: '"Thank you." 5 times in a row',
  }]);
});

Deno.test("AC3: the same line 5 times but not in a row is not a repeat", () => {
  const lines = words(100).flatMap((l) => ["Yes.", l]);
  assertEquals(assess(lines, levels([60, -20]), LIMITS).verdict, "good");
});

Deno.test("AC3: time marks, letter case and spacing don't hide a repeat", () => {
  const lines = transcriptLines(
    "[0:01] So  it goes.\n[0:02] so it goes.\n\n[59:59] SO IT GOES.\r\n[61:00] So it goes. \nSo it goes.\n",
  );
  assertEquals(lines.length, 5);
  assertEquals(texts([...lines, ...words(100)], levels([60, -20])), [
    '"So it goes." 5 times in a row',
  ]);
});

Deno.test("AC3: every loop is its own reason", () => {
  const lines = [
    ...Array(6).fill("One."),
    ...words(100),
    ...Array(7).fill("Two."),
  ];
  assertEquals(texts(lines, levels([60, -20])), [
    '"One." 6 times in a row',
    '"Two." 7 times in a row',
  ]);
});

Deno.test("only a time mark at the start of a line is taken off", () => {
  assertEquals(
    transcriptLines(
      "\uFEFF[0:05] at [1:23] we met\n[1:02:03] later\n[x] kept\n",
    ),
    ["at [1:23] we met", "later", "[x] kept"],
  );
});

Deno.test("60 seconds of silence is a reason, 59 is not", () => {
  const talk = words(400);
  assertEquals(texts(talk, levels([30, -20], [59, -60], [30, -20])), []);
  assertEquals(texts(talk, levels([30, -20], [60, -60], [30, -20])), [
    "silent from 0:30 to 1:30",
  ]);
});

Deno.test("a second at the silence level is not silent, one below it is", () => {
  const talk = words(400);
  assertEquals(texts(talk, levels([30, -20], [90, -50])), []);
  assertEquals(texts(talk, levels([30, -20], [90, -50.1])), [
    "silent from 0:30 to 2:00",
  ]);
});

Deno.test("silence up to the end, digital silence, and two stretches", () => {
  const talk = words(400);
  assertEquals(
    texts(talk, levels([61, -Infinity], [10, -20], [100.5, -70])),
    ["silent from 0:00 to 1:01", "silent from 1:11 to 2:51"],
  );
  const got = assess(talk, levels([10, -20], [60.5, -70]), LIMITS).reasons[0];
  assertEquals(got.kind === "silent" && [got.startSeconds, got.endSeconds], [
    10,
    70.5,
  ]);
});

Deno.test("words per minute: exactly the floor is good, just under is suspect", () => {
  const good = assess(words(80), levels([120, -20]), LIMITS);
  assertEquals([good.verdict, good.wordsPerMinute], ["good", 40]);
  const slow = assess(words(79), levels([120, -20]), LIMITS);
  assertEquals(slow.verdict, "suspect");
  assertEquals(slow.reasons.map((r) => r.text), [
    "39 words a minute, below 40",
  ]);
  assertEquals(texts([], levels([60, -20])), ["0 words a minute, below 40"]);
});

Deno.test("a floor of its own and a silence level of its own are used", () => {
  const own = { silenceLevelDb: -30, minWordsPerMinute: 10 };
  assertEquals(texts(words(40), levels([120, -40]), own), [
    "silent from 0:00 to 2:00",
  ]);
});

Deno.test("under 5 seconds is too short, 5 is not", () => {
  assertEquals(texts(words(20), levels([4.9, -20])), [
    "the recording is only 4.9 seconds long, under 5",
  ]);
  assertEquals(texts(words(20), levels([5, -20])), []);
});

Deno.test("without a readable recording a transcript can't be called good", () => {
  const none = assess(words(100), null, LIMITS);
  assertEquals(
    [none.verdict, none.durationSeconds, none.wordsPerMinute],
    ["suspect", null, null],
  );
  assertEquals(none.reasons.map((r) => r.kind), ["no-recording"]);
  const bad = assess(
    [...Array(5).fill("Hm.")],
    { ok: false, reason: "ffmpeg can't read the recording" },
    LIMITS,
  );
  assertEquals(bad.verdict, "suspect");
  assertEquals(bad.reasons.map((r) => r.kind), ["repeated", "unreadable"]);
});

Deno.test("AC1: the answer gives the verdict, length, words per minute and each reason", () => {
  const lines = [...words(1260), ...Array(12).fill("Thank you.")];
  const l = levels([730, -20], [450, -70], [1290, -20]);
  assertEquals(
    answerText("250101_0900", "", assess(lines, l, LIMITS)),
    [
      "Suspect: transcript 250101_0900 (41:10, 31 words a minute)",
      '- "Thank you." 12 times in a row',
      "- silent from 12:10 to 19:40",
      "- 31 words a minute, below 40",
    ].join("\n"),
  );
  assertEquals(
    answerText("a", "", assess(words(120), levels([60, -20]), LIMITS)),
    "Good: transcript a (1:00, 120 words a minute)",
  );
  assertEquals(
    answerText("a", "one/two", assess(words(120), levels([60, -20]), LIMITS)),
    "Good: transcript a in one/two (1:00, 120 words a minute)",
  );
  assertEquals(
    answerText("a", "", assess(words(120), null, LIMITS)),
    "Suspect: transcript a\n- no recording of that name, so its silences and words per minute are not known",
  );
});

Deno.test("quoted text stays on one line, without control or bidirectional characters, and is cut", () => {
  assertEquals(oneLine("a\u202Eb\u0007c\n\u2028d\u200F  e"), "ab c d e");
  assertEquals(oneLine("x".repeat(120)).length, 120);
  assertEquals(oneLine("x".repeat(121)), "x".repeat(119) + "…");
  const long = assess(Array(5).fill("y".repeat(500)), null, LIMITS).reasons[0];
  assertEquals(long.text, `"${"y".repeat(119)}…" 5 times in a row`);
});

Deno.test("times go past 59 minutes", () => {
  assertEquals([0, 9.9, 60, 3725].map(clock), [
    "0:00",
    "0:09",
    "1:00",
    "62:05",
  ]);
});
