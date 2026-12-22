/**
 * Finding recordings and transcripts, and writing a new transcript without
 * ever touching one that is there.
 *
 * @module
 */

/** A recording or a transcript: its name without the extension, and where it is. */
export interface NamedFile {
  /** The file name without its extension. */
  name: string;
  /** The file's path. */
  path: string;
  /** The subfolder it is in, relative to the folder searched; empty at the top. */
  folder: string;
}

const AUDIO = /\.(mp3|m4a|wav|aac|flac)$/i;
const TRANSCRIPT = /\.txt$/i;

/** The form in which two names are compared: without letter case, as a Mac's disk does. */
export function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** A folder setting as a path: a leading `~/` is the home folder. */
export function expandHome(path: string, home?: string): string {
  let full = path;
  if (path === "~" || path.startsWith("~/")) {
    const base = home ?? Deno.env.get("HOME");
    if (!base) throw new Error(`HOME is not set, so ${path} can't be found`);
    full = base + path.slice(1);
  }
  return full.length > 1 ? full.replace(/\/+$/, "") : full;
}

async function find(
  root: string,
  folder: string,
  extension: RegExp,
  below: boolean,
): Promise<NamedFile[]> {
  const found: NamedFile[] = [];
  const dir = folder ? `${root}/${folder}` : root;
  for await (const entry of Deno.readDir(dir)) {
    if (entry.name.startsWith(".")) continue;
    // A symbolic link is neither a file nor a folder here, so it is skipped.
    if (entry.isFile && extension.test(entry.name)) {
      found.push({
        name: entry.name.replace(extension, ""),
        path: `${dir}/${entry.name}`,
        folder,
      });
    } else if (entry.isDirectory && below) {
      const sub = folder ? `${folder}/${entry.name}` : entry.name;
      found.push(...await find(root, sub, extension, below));
    }
  }
  return found;
}

function inOrder(files: NamedFile[]): NamedFile[] {
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return files.sort((a, b) =>
    order(nameKey(a.name), nameKey(b.name)) || order(a.path, b.path)
  );
}

/** The recordings directly in the folder, in alphabetical order. */
export async function listRecordings(folder: string): Promise<NamedFile[]> {
  return inOrder(await find(folder, "", AUDIO, false));
}

/** Every transcript in the folder and its subfolders, in alphabetical order. */
export async function listTranscripts(folder: string): Promise<NamedFile[]> {
  return inOrder(await find(folder, "", TRANSCRIPT, true));
}

/**
 * Write a new transcript at the top of the folder; false when the name is
 * taken. The text goes to a hidden temporary file first, and a hard link then
 * gives it its name. Making a link fails when the name is taken, so nothing is
 * overwritten and a half-written transcript is never seen.
 */
export async function writeNewTranscript(
  folder: string,
  name: string,
  text: string,
): Promise<boolean> {
  const temporary = `${folder}/.audio-transcriber-${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(temporary, text, { createNew: true });
    await Deno.link(temporary, `${folder}/${name}.txt`);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) return false;
    throw error;
  } finally {
    await Deno.remove(temporary).catch(() => {});
  }
}
