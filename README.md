# Transcribe, quality-check and classify recordings

Transcribe the voice recordings in one folder that have no transcript yet, on this Mac with whisper, and give each transcript a quality verdict, good or suspect with reasons, from fixed checks on its text and its recording.

It runs on an Apple silicon Mac. No audio or text leaves it, and the checks call no model.

## What you get

Ask puddlerouter "check transcript 250101_0900", or run the check yourself, and you get the verdict, the recording's length, the words per minute and each reason:

```text
Suspect: transcript 250101_0900 (41:10, 31 words a minute)
- "Thank you." 12 times in a row
- silent from 12:10 to 19:40
- 31 words a minute, below 40
```

A good transcript is the first line only, starting `Good:`. A name with no transcript is answered "No transcript with that name."

A transcript is suspect when any of these is true:

| Reason | Limit |
|---|---|
| The same line comes again and again, which is whisper's repeat loop | 5 or more times in a row; time marks, letter case and spacing don't count |
| The recording has a long silence | A minute or more in which every second is below the silence level |
| There is little text for the length | Fewer words a minute than the floor |
| The recording is very short | Under 5 seconds |
| There is no recording of that name, or it can't be read | |

## The two methods

- **`check`** takes one input, `name`: the recording's file name without its extension. Leave it empty to check every transcript. It reads only, and never transcribes. The workflow and the recipe call this one.
- **`transcribe`** takes no input. It gives each recording with no transcript a new `NAME.txt` at the top of the transcripts folder, one `[m:ss] text` line for each whisper segment, and records every recording: name, length, transcribed, skipped or failed, and its transcript's verdict. A transcript that is there, in the folder or any subfolder, is never changed. When whisper fails on a recording, the others are still done, and the run then ends as failed and says which.

Recordings are the mp3, m4a, wav, aac and flac files directly in the audio folder. Names are compared without letter case.

## For the builder

Built by puddleworks-factory from the app spec `audio-transcriber`.
See [CLAUDE.md](CLAUDE.md) for the bounded purpose and what is out of scope.

Spec: [where it was agreed](http://127.0.0.1:3002/requests/e3ce0ea0-6a87-40ba-92b1-096d0d5088ff), version 1, hash `8e0e3d96b9b1e4edf774dc3338a693d3fb684a74af19783d8c3f73dbfab4c2e9`.

- Extension: `@puddleworks/audio-transcriber` in `extensions/models/audio_transcriber.ts`
- Entry point: workflow `@puddleworks/audio-transcriber` in
  `workflows/workflow-audio-transcriber.yaml`
- Delivery method: `packaged_script`

### Set it up

You need `ffmpeg` (`brew install ffmpeg`) and `mlx_whisper` (`pip install mlx-whisper`).

`transcribe` calls a behavior of the type `@mgreten/mlx-whisper`, which is installed with this extension. That behavior has no setting for the language or for condition-on-previous-text, so give it a small script that sets both. Save this as `mlx_whisper_en`, with the path of your own `mlx_whisper`, and make it executable with `chmod +x mlx_whisper_en`:

```sh
#!/bin/sh
exec "$HOME/.local/bin/mlx_whisper" "$@" --language en --condition-on-previous-text False
```

Then create the whisper behavior and this one:

```bash
swamp model create @mgreten/mlx-whisper mlx-whisper-calls \
  --global-arg mlxWhisperBin="$PWD/mlx_whisper_en"
swamp model create @puddleworks/audio-transcriber audio-transcriber-model
```

Every setting has a default. To change one, add `--global-arg NAME=VALUE` to the second command:

| Setting | Default | What it is |
|---|---|---|
| `audioFolder` | `~/Recordings/IC-Recorder/audio` | Where the recordings are |
| `transcriptsFolder` | `~/Recordings/IC-Recorder/transcripts` | Where the transcripts are; subfolders are searched too |
| `whisperBehavior` | `mlx-whisper-calls` | The whisper behavior's name |
| `silenceLevelDb` | `-50` | A second quieter than this, in dBFS, is silent |
| `minWordsPerMinute` | `40` | Fewer words a minute than this is suspect |

### Run it

```bash
swamp workflow run @puddleworks/audio-transcriber --input name=250101_0900
swamp model method run audio-transcriber-model transcribe
```

### Let the recipe answer at once

The extension is labelled `effects-write`, because `transcribe` writes files, so puddlerouter asks before it runs the recipe. The recipe only ever calls `check`. To have it answer without asking, add this under `reads:` in your `puddlerouter.yaml`:

```yaml
reads:
  - "@puddleworks/audio-transcriber check"
```

### Known limits

- A recording is read in full for each check: 39 minutes takes about 3.5 seconds. A recipe has 10 seconds to answer, so past about an hour and a half it may run out of time. The method itself has no limit.
- swamp runs one method at a time on a behavior, so a check waits while `transcribe` runs. To check meanwhile, create a second behavior of this type and transcribe with that one.
- A recorder left running after a call ends makes a good transcript suspect, for its silence.
- A recording still being copied when `transcribe` runs is transcribed as far as it goes.
- One run transcribes at most 100 recordings, which is swamp's limit. Run it again for the rest.
- A recording with a dot in its name, such as `two.part.mp3`, can't be transcribed: `mlx_whisper` drops what follows the last dot, so the whisper behavior doesn't find its output. The recording is recorded as failed. Rename it first.
- Symbolic links are skipped. A transcript in a linked folder isn't found, so `transcribe` makes a second one at the top.
- When `transcribe` is cancelled, the transcripts it finished stay, but that run stores no records. The next run lists them as skipped.
- The whisper behavior keeps each full transcript in swamp's data. This one keeps only the repeated lines it quotes.
- The transcripts folder must be on a disk that supports hard links, as Mac disks do. That is how a new transcript gets its name without ever replacing one.

### Test it

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/audio_transcriber.ts
$DENO test --allow-read --allow-write --allow-run=ffmpeg --allow-env=HOME extensions/models/
```

One test runs the real `ffmpeg` on generated audio, and is skipped where it isn't installed.

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The
dry run needs two repository secrets, `SWAMP_API_KEY` and
`SWAMP_SIGNIN_TOKEN`: `swamp auth token create` prints both.
