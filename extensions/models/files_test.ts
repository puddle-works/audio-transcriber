/**
 * Tests of finding recordings and transcripts and of writing a new one, in
 * temporary folders.
 *
 * @module
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  expandHome,
  listRecordings,
  listTranscripts,
  nameKey,
  writeNewTranscript,
} from "./_lib/files.ts";

async function withFolder(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  try {
    for (const [path, text] of Object.entries(files)) {
      const parts = path.split("/");
      parts.pop();
      await Deno.mkdir([dir, ...parts].join("/"), { recursive: true });
      await Deno.writeTextFile(`${dir}/${path}`, text);
    }
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("recordings are the audio files directly in the folder, in order", () =>
  withFolder({
    "b.MP3": "",
    "a.m4a": "",
    "c.wav": "",
    "d.aac": "",
    "e.flac": "",
    "two.part.mp3": "",
    "notes.txt": "",
    ".hidden.mp3": "",
    "sub/f.mp3": "",
  }, async (dir) => {
    await Deno.symlink(`${dir}/a.m4a`, `${dir}/link.mp3`);
    assertEquals((await listRecordings(dir)).map((r) => r.name), [
      "a",
      "b",
      "c",
      "d",
      "e",
      "two.part",
    ]);
    assertEquals((await listRecordings(dir))[1].path, `${dir}/b.MP3`);
  }));

Deno.test("transcripts are found at the top and at every level below", () =>
  withFolder({
    "a.txt": "",
    "one/b.txt": "",
    "one/two/c.TXT": "",
    "README.md": "",
    ".hidden.txt": "",
    ".git/d.txt": "",
  }, async (dir) => {
    await Deno.symlink(`${dir}/one`, `${dir}/linked`);
    assertEquals(await listTranscripts(dir), [
      { name: "a", path: `${dir}/a.txt`, folder: "" },
      { name: "b", path: `${dir}/one/b.txt`, folder: "one" },
      { name: "c", path: `${dir}/one/two/c.TXT`, folder: "one/two" },
    ]);
  }));

Deno.test("names are compared without letter case or accent form", () => {
  assertEquals(nameKey("ABC_1"), nameKey("abc_1"));
  assertEquals(nameKey("Caf\u00e9"), nameKey("cafe\u0301"));
  assertEquals(nameKey("a") === nameKey("b"), false);
});

Deno.test("a leading ~/ is the home folder, and nothing else is changed", () => {
  assertEquals(expandHome("~/x/y", "/h"), "/h/x/y");
  assertEquals(expandHome("~", "/h"), "/h");
  assertEquals(expandHome("/a/~/b", "/h"), "/a/~/b");
  assertEquals(expandHome("~other/x", "/h"), "~other/x");
  assertEquals(expandHome("/a/b/", "/h"), "/a/b");
});

Deno.test("AC4: a new transcript is written, a taken name is left byte for byte", () =>
  withFolder({ "old.txt": "keep\r\n" }, async (dir) => {
    await Deno.utime(`${dir}/old.txt`, 1000, 1000);
    assertEquals(await writeNewTranscript(dir, "old", "new"), false);
    assertEquals(await Deno.readTextFile(`${dir}/old.txt`), "keep\r\n");
    assertEquals(
      (await Deno.stat(`${dir}/old.txt`)).mtime?.getTime(),
      1000_000,
    );
    assertEquals(await writeNewTranscript(dir, "new", "text\n"), true);
    assertEquals(await Deno.readTextFile(`${dir}/new.txt`), "text\n");
    const left = [];
    for await (const e of Deno.readDir(dir)) left.push(e.name);
    assertEquals(left.sort(), ["new.txt", "old.txt"]);
  }));

Deno.test("a write that fails leaves no temporary file", () =>
  withFolder({ "a.txt": "" }, async (dir) => {
    await assertRejects(() => writeNewTranscript(dir, "no/such", "text"));
    const left = [];
    for await (const e of Deno.readDir(dir)) left.push(e.name);
    assertEquals(left, ["a.txt"]);
  }));
