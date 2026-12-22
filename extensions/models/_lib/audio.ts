/**
 * How long a recording is and how loud each second of it is, read with ffmpeg.
 *
 * @module
 */

/** One window of audio: a second, or what is left at the end. */
export interface Window {
  /** Samples in the window, at `SAMPLE_RATE` a second. */
  samples: number;
  /** The window's RMS level in dBFS; `-Infinity` for digital silence. */
  db: number;
}

/** A recording's levels, or why there are none. */
export type Levels =
  | { ok: true; windows: Window[] }
  | { ok: false; reason: string };

/** Samples a second the audio is read at. */
export const SAMPLE_RATE = 16000;

/** Runs ffmpeg with these arguments. Tests pass a stand-in. */
export type RunFfmpeg = (
  args: string[],
  signal?: AbortSignal,
) => Promise<{ code: number; stdout: string }>;

/** The real ffmpeg. */
export const runFfmpeg: RunFfmpeg = async (args, signal) => {
  // swamp-quality-ignore deno-command: reading a recording's levels with ffmpeg is this extension's purpose; arguments are an array, never a shell
  const { code, stdout } = await new Deno.Command("ffmpeg", {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    signal,
  }).output();
  return { code, stdout: new TextDecoder().decode(stdout) };
};

// One-second windows. p=0 leaves the last one unpadded, so that the samples
// add up to the recording's real length.
const FILTER = `aresample=${SAMPLE_RATE},asetnsamples=n=${SAMPLE_RATE}:p=0,` +
  "astats=metadata=1:reset=1:measure_perchannel=none:" +
  "measure_overall=RMS_level+Number_of_samples,ametadata=print:file=-";

/** Read a recording's levels, a second at a time. */
export async function readLevels(
  path: string,
  signal?: AbortSignal,
  run: RunFfmpeg = runFfmpeg,
): Promise<Levels> {
  let result;
  try {
    result = await run([
      "-nostdin",
      "-v",
      "error",
      "-i",
      `file:${path}`,
      "-map",
      "0:a:0",
      "-af",
      FILTER,
      "-f",
      "null",
      "-",
    ], signal);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        "ffmpeg is not installed, or not on the PATH. Install it, for example with: brew install ffmpeg",
      );
    }
    throw error;
  }
  signal?.throwIfAborted();
  if (result.code !== 0) {
    return { ok: false, reason: "ffmpeg can't read the recording" };
  }
  const windows: Window[] = [];
  let db = -Infinity;
  for (const line of result.stdout.split("\n")) {
    const [key, value] = line.split("=");
    if (key === "lavfi.astats.Overall.RMS_level") {
      // Digital silence is printed as -inf.
      const level = Number(value);
      db = Number.isFinite(level) ? level : -Infinity;
    } else if (key === "lavfi.astats.Overall.Number_of_samples") {
      windows.push({ samples: Number(value), db });
      db = -Infinity;
    }
  }
  if (windows.length === 0) {
    return { ok: false, reason: "the recording has no sound in it" };
  }
  return { ok: true, windows };
}
