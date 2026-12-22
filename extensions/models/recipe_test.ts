/**
 * Tests of the recipe: what it answers, what it leaves alone, the name it
 * passes on, and that it can only check.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

const read = async (name: string) =>
  parse(
    await Deno.readTextFile(
      new URL(`../../workflows/${name}`, import.meta.url),
    ),
  ) as {
    tags: { puddlerouterRecipe: string };
    jobs: Array<
      { steps: Array<{ task: { methodName: string; inputs: unknown } }> }
    >;
  };
const recipe = await read("workflow-audio-transcriber-recipe.yaml");
const tag = JSON.parse(recipe.tags.puddlerouterRecipe);
// As the recipe engine compiles it: the whole turn, in any letter case.
const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
const nameIn = (text: string) => pattern.exec(text)?.[1] ?? null;

Deno.test("the recipe answers both agreed phrases, in any letter case", () => {
  assertEquals(nameIn("check transcript 261111_1336"), "261111_1336");
  assertEquals(nameIn("check transcript 261109_1639"), "261109_1639");
  assertEquals(nameIn("Check Transcript Notes-1.a"), "Notes-1.a");
});

Deno.test("closing punctuation is never part of the name", () => {
  for (const end of ["", ".", "...", "?", "!", " ?", "?!"]) {
    assertEquals(nameIn(`check transcript a.b${end}`), "a.b", end);
  }
});

Deno.test("a name is as long as the engine takes, and no longer", () => {
  const word = "x".repeat(64);
  assertEquals(nameIn(`check transcript ${word}`), word);
  assertEquals(nameIn(`check transcript ${word}x`), null);
});

Deno.test("other sentences are left alone", () => {
  for (
    const text of [
      "check transcript",
      "check transcript ",
      "check transcripts 261111_1336",
      "check the transcript 261111_1336",
      "check transcript 261111_1336 again",
      "check transcript a/b",
      "check transcript ../a",
      "transcribe 261111_1336",
      "please check transcript 261111_1336",
    ]
  ) assertEquals(nameIn(text), null, text);
});

Deno.test("the recipe shows the answer's text, and the agreed empty answer", () => {
  assertEquals(tag.each, { path: "items", line: "{text}" });
  assertEquals(tag.template, "{lines}");
  assertEquals(tag.empty, "No transcript with that name.");
  assertEquals(tag.inputs, { name: { capture: 1, as: "word" } });
  assertEquals(tag.source.version, 1);
});

Deno.test("the recipe and the workflow only check", async () => {
  for (
    const workflow of [recipe, await read("workflow-audio-transcriber.yaml")]
  ) {
    const tasks = workflow.jobs.flatMap((j) => j.steps.map((s) => s.task));
    assertEquals(tasks.map((t) => t.methodName), ["check"]);
    assertEquals(tasks[0].inputs, { name: "${{ inputs.name }}" });
  }
});
