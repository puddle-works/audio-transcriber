# Decisions on request #91, version 1

The owner answered these on 2026-12-22, after the request was agreed. Where one
differs from an acceptance criterion in `outcome-spec.v1.json`, this file says
what is built.

- **AC1, where transcripts are.** Transcripts are filed in category subfolders,
  so `261111_1336` may be at `transcripts/<category>/261111_1336.txt` and not at
  `transcripts/261111_1336.txt`. The check, and the test for "has no transcript
  yet", look in the transcripts folder and its subfolders. New transcripts are
  written at the top of the transcripts folder.
- **AC3, repeated lines.** "Repeated 5 or more times" means 5 or more times **in
  a row**, which is what a whisper loop looks like. A one-word reply that
  comes up again and again, but not in a row, doesn't count.
- **One more check.** A recording under 5 seconds is suspect, as too short.
- **Limits.** A second quieter than -50 dBFS is silent, and fewer than 40 words
  a minute is suspect. Both are settings.
