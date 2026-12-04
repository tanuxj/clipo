# Processing pipeline

After an upload completes, a video is inspected (FFprobe), its audio extracted (FFmpeg), and optionally transcribed (ElevenLabs Scribe), cut into scenes with
representative frames, and have a few frames analysed by a vision model, by Python workers with live progress, retries and cancellation (phases 5-7). Later phases
(highlights, rendering) add stages to the same machinery. Which optional stages run is configuration.

## Flow

```
Browser ─ POST /uploads/:id/complete ─> API
                                         │  ONE transaction: upload COMPLETED, video UPLOADED,
                                         │  run 1 + metadata job QUEUED, outbox event
                                         v
                         outbox relay ─> RabbitMQ  clipo.metadata ─> metadata-worker (Python)
                                                                       │ POST /internal/v1/jobs/:id/start      -> run | skip
                                                                       │ ffprobe <signed GET url>              (no download)
                                                                       │ POST .../progress  (heartbeat)        -> continue | stop
                                                                       │ POST .../complete {probe}
                                         API: validate, reserve quota, store metadata,
                                              audio job QUEUED + outbox event
                                         v
                                      clipo.audio ─> audio-worker
                                                                       │ for each chunk: ffmpeg -> verify -> PUT <signed url>
                                                                       │ POST .../complete {chunks}
                                         API: HEAD every chunk, settle quota, store artifacts, video READY
```

PostgreSQL is the source of truth. A RabbitMQ message only says "look at job X"; whether to run it, and with what input,
is answered by the API at `start`. So a duplicate, late or replayed message is harmless.

## Guarantees

| Concern | How |
| --- | --- |
| No lost work | Job row + outbox event commit with the upload in one transaction. |
| Duplicate delivery | `start` is an atomic claim (`QUEUED/RETRYING -> PROCESSING`); the loser gets `skip` and acks. |
| Stale or crashed workers | Every worker call is fenced by `(workerId, attempt)`. A result from a replaced worker is refused with `409 JOB_NOT_ACTIVE`. |
| Crash mid-job | Workers heartbeat (progress calls). The API's reconciler treats a job silent for `WORKER_STALL_SECONDS` as a failed attempt and retries it. |
| Retries | Transient failures retry with backoff (15 s, 30 s, 60 s... max 10 min) up to `PROCESSING_MAX_ATTEMPTS`. The retry is a *delayed outbox event*, so it survives restarts. |
| Permanent failures | Corrupt/unsupported media fails on the first attempt with an actionable message, and does not burn retries. |
| Never trust the worker | The API re-validates the probe (audio present, video present, duration, max length) and HEADs every audio chunk for existence and size before marking anything ready. |
| Cancellation | `POST .../processing/cancel` marks jobs cancelled; the worker learns at its next progress call (within ~3 s), kills ffmpeg and stops. |
| Quota | Processing time is reserved once the real duration is known, settled when audio extraction finishes, released on failure/cancel/delete. See `docs/BILLING.md`. |
| Least privilege | Workers hold **no database or storage credentials**. Storage access is via signed URLs from the API (`StorageProvider.getWorkerUrl`, internal endpoint). |
| Secrets in logs | URLs are scrubbed from ffprobe/ffmpeg output before it reaches logs, errors or the UI. |
| Cleanup | Partial audio is removed on cancel and final failure, cleared on retry, and removed with the video. |

## Stages

| Stage | Queue | Worker | Output |
| --- | --- | --- | --- |
| `metadata` | `clipo.metadata` | `metadata-worker` (light, concurrency 4) | `video_metadata` row: duration, container, dimensions (as a viewer sees them, rotation applied), fps, bitrate, codecs, audio details, stream summary |
| `audio` | `clipo.audio` | `audio-worker` (CPU-bound, concurrency 2) | FLAC, 16 kHz mono, in chunks of at most `AUDIO_CHUNK_SECONDS` (default 20 min); `media_artifacts` rows with exact offsets |

Audio chunks are cut with `-ss` before `-i` and re-encoded, so a chunk's `start_seconds` is the true position of its first sample in
the original. When transcription is on they carry a few seconds of overlap on each internal boundary (see stage 3); the ranges they *own* tile the
video with no gap and no overlap (a tail under 10 s is folded into the previous chunk). Each chunk is verified
(`ffprobe` duration within 1%) before upload, so a silently truncated chunk can never lose speech. How overlap is resolved is described under stage 3.

Object keys: `workspaces/{ws}/projects/{p}/audio/{videoId}/run-{run}/chunk-0000.flac`.

## Failure codes shown to users

| Code | Meaning | Retry button helps? |
| --- | --- | --- |
| `NO_AUDIO` | No audio track | No |
| `NO_VIDEO` | No video stream (e.g. an audio-only file) | No |
| `CORRUPT_MEDIA`, `DURATION_INVALID` | Damaged or unreadable | No |
| `VIDEO_TOO_LONG` | Longer than `MAX_VIDEO_DURATION_SECONDS` (default 4 h) | No |
| `QUOTA_EXCEEDED` | Not enough processing time left on the plan | Yes, after upgrading or renewal |
| `SUBSCRIPTION_REQUIRED` | No active plan when processing needed quota | Yes, after subscribing |
| `FFMPEG_FAILED`, `PROBE_FAILED`, `SOURCE_UNAVAILABLE`, `UPLOAD_FAILED`, `WORKER_STALLED`, `ARTIFACT_MISSING`, `AUDIO_TRUNCATED` | Transient or worker-side; auto-retried first | Yes |

## Stage 3: transcription (phase 6)

Off by default (`TRANSCRIPTION_ENABLED=false`): a video is then READY after audio extraction, as in phase 5. With it on, audio completion
queues a `transcription` job and the video is READY only once the transcript exists. **ElevenLabs Scribe** is the provider
(`POST /v1/speech-to-text`, model `scribe_v2` by default), behind a small interface (`apps/ai-service/app/transcription/provider.py`: "give
me the words in this file"), so another provider is one class, not a pipeline change.

```
transcription-worker (the ONLY process holding ELEVENLABS_API_KEY)
  start -> input.chunks[{ index, startSeconds, durationSeconds, downloadUrl | null, done }]
  for each chunk not already done:  download FLAC -> Scribe -> POST /jobs/:id/chunks/:index  (saved immediately)
  complete {}  ->  API merges every chunk, applies offsets, builds segments, settles quota, video READY
```

**Why per-chunk saving.** The provider bills per audio minute. A chunk is stored the moment it is transcribed, and a retried job gets
`done: true` (and no download URL) for stored chunks, so an outage half way through costs only the unfinished chunks. Verified: with a
provider that fails 6 times after the first chunk, each chunk was billed exactly once.

**Chunk boundaries: overlap and ownership.** A boundary can cut a word. Each chunk's audio is padded by `AUDIO_CHUNK_OVERLAP_SECONDS` (default 4) on both sides
of an internal boundary, and each chunk *owns* an exact range (`owned_start_seconds` / `owned_end_seconds`, tiling the video). The merge keeps a word only from
the chunk whose owned range contains its **midpoint**, so a word in the overlap is kept once and a word straddling a boundary is kept whole. Verified on real
extracted audio: a 150 s video in three chunks gave exactly 150 words at exactly 0..149 s, none doubled or missing at either boundary.

**Timestamps.** The worker sends times relative to its chunk; the API adds the chunk's true start (which it computed), so a worker cannot shift the timeline.
Words without usable times are dropped, never invented; the API also rejects words outside the chunk's audio, out of order, or with bad confidence.

**Speaker labels are conditional.** Each provider call numbers speakers from scratch, so `speaker_0` in chunk 1 is not necessarily the same person as in chunk 2.
Labels (`Speaker 1`, ...) are therefore exposed **only when the whole video went out as a single chunk** (up to `AUDIO_CHUNK_SECONDS`, default 20 min). For longer
videos every speaker is `null` and `summary.speakerLabels` is false: absent, not wrong. Raising `AUDIO_CHUNK_SECONDS` (max 3600) widens the single-chunk case.

**Storage.** `transcripts` (summary), `transcript_segments` (one row per sentence-sized segment, words as JSONB: `t`, `s`, `e`, `c` confidence, `k: 'e'` for non-speech events like
laughter). Raw per-chunk rows (`transcript_chunks`) exist only until the merge. A video with no speech gets an empty transcript and is READY, not failed.

**Quota.** Processing minutes are still reserved after probing, and are now **settled when the transcript is committed** (and only after every chunk has arrived),
so a video whose transcription fails permanently costs the customer nothing.

**Failure codes added:** `PROVIDER_RATE_LIMITED` (retried in place, honouring `Retry-After` up to 60 s, then by the job), `PROVIDER_UNAVAILABLE` / `PROVIDER_UNREACHABLE` / `PROVIDER_TIMEOUT`
(retryable), `PROVIDER_AUTH` and `PROVIDER_QUOTA` (our account: fail at once, generic message to the user, details only in worker logs), `PROVIDER_REJECTED` (bad audio),
`DOWNLOAD_FAILED`, `TRANSCRIPT_REJECTED`, `CHUNKS_MISSING`.

**Exports.** `GET .../transcript/export?format=txt|srt|vtt`. SRT/VTT cues are split at word boundaries (max 6 s / 84 characters) using real word times; these are subtitles for people,
not the burned-in captions of phase 9.

### What is verified and what is not

Verified: everything above against a **stand-in** that speaks Scribe's documented request/response shape (offsets, overlap, merging, resume, retries, quota, UI).
**Never run against the real ElevenLabs API** (no key was available). Unknowns to check with a real key and a few real videos:

- Real accuracy, punctuation style, and whether `words[].text` carries punctuation the way the segmenter assumes.
- How a `429` is signalled in practice (the reference documents only the status), and the plan's concurrency limit (the docs describe `min(4, ceil(seconds / 480))`).
- Maximum audio duration per request (not documented for this endpoint; chunks are 20 min by default) and `scribe_v2` versus `scribe_v3`.
- Diarization quality and how many speakers it separates.
- **Privacy:** audio leaves our infrastructure for ElevenLabs. Zero-retention (`enable_logging=false`) is documented as enterprise-only; with a normal account their retention policy applies. Cover this in the privacy policy before launch.
- **Cost:** third-party pages quote roughly $0.20-0.22 per audio hour for Scribe. Overlap adds a few percent (4 s per boundary). Confirm on their pricing page.

To run it: set `ELEVENLABS_API_KEY`, set `TRANSCRIPTION_ENABLED=true` on the API, and start the worker:
`docker compose --profile apps --profile transcription up -d --build`.

## Stages 5 and 6: scenes, frames and visual analysis (phase 7)

Both are opt-in. `SCENES_ENABLED` adds the **scenes** stage; `VISUAL_ANALYSIS_ENABLED` (which requires scenes: the API refuses to start otherwise) adds
**visual-analysis** after it. The pipeline is built from configuration: `metadata -> audio -> [transcription] -> [scenes] -> [visual-analysis]`, the progress
bar is normalised over the stages that run, and quota is settled when the LAST configured stage completes.

### Scenes (local, no key, no paid service)

```
scenes-worker
  start -> { inputUrl, durationSeconds, threshold, minSceneSeconds, maxFrames, sampleEverySeconds, frameMaxWidth }
  ffmpeg: ONE pass over the original -> 320 px, 8 fps proxy        (the only full decode; progress and cancel supported)
  PySceneDetect ContentDetector on the proxy -> cuts               (fast; timing is preserved, so cuts map straight back)
  plan frames: a key frame in the middle of every scene, extra samples in long scenes, longest scenes first within the budget
  ffmpeg: cut each chosen frame from the ORIGINAL (fast seek, max width, JPEG)
  OpenCV per frame: sharpness, exposure, face candidates (Haar cascade)
  POST /jobs/:id/frame-urls {count} -> upload URLs  ->  PUT each JPEG  ->  complete { scenes, frames }
API: validates, HEADs every frame in storage, stores scenes + frames, (selects frames for analysis), queues the next stage
```

- **Scenes tile the video**: the API accepts a result only if scenes start at 0, are contiguous, and end at the duration (it snaps tiny rounding differences and rejects anything else),
  and every frame lies inside its scene. A detector that skipped half the video is a failure, not a result.
- **A video with no cuts** is one scene; long scenes still get sample frames every `SCENES_SAMPLE_EVERY_SECONDS` (default 15 s).
- **Budget**: at most `SCENES_MAX_FRAMES` (default 120) stored per video.
- **Faces are candidates, not identities**: OpenCV's Haar frontal-face cascade finds frontal faces only, will miss turned heads and will sometimes see a face that is not there. Boxes are 0-1 fractions of the
  picture. Phase 9's smart crop should treat them as a hint with a centre-crop fallback. (OpenCV is pinned to 4.x: version 5 dropped this cascade.)
- **Sharpness and exposure** are informational (variance of the Laplacian on a picture capped at 640 px, and mean luma). Sharpness cannot tell blur from a flat picture, so it never excludes a frame.
- Frames are stored as `workspaces/{ws}/projects/{p}/frames/{videoId}/run-{run}/frame-0000.jpg`; the browser gets short-lived signed URLs from `GET .../scenes`.

### Visual analysis (a model looks at a few frames)

A vision model is the one paid, third-party part, and **only a small, spread-out subset of frames is sent** (`VISUAL_MAX_FRAMES`, default 12; the spec says not to send every frame).

- **Which frames**: the timeline is split into that many equal buckets and each contributes its best frame: usable exposure first (not nearly black or blown out), then one with a face, then a scene's key frame, then the sharper
  picture. Even coverage, deterministic, tested.
- **Provider**: any OpenAI-compatible chat-completions endpoint that accepts an image (OpenAI, OpenRouter, Gemini's compatibility endpoint, ...), configured with `VISION_BASE_URL`, `VISION_MODEL` (no default on purpose) and
  `VISION_API_KEY`. The key lives only on the visual worker. The request asks for a JSON object (`temperature 0`, `response_format json_object`, low image detail).
- **The model's answer is untrusted**: the frame and any text inside it may try to instruct the model, so the system prompt says to treat the picture as data, and the reply is parsed against a strict schema in the worker AND again by the API:
  `contentType` (enum), `peopleCount` (0-50), `speakerPosition` (enum), `subject` (cleaned, <= 200 chars), `hasOnScreenText`, `verticalCrop` (`good`/`risky`/`poor`: will a 9:16 crop keep the content) and its reason.
  Unknown keys are dropped, control and bidi characters are stripped, nothing is repaired or executed, and the UI renders the text escaped.
- **Per-frame vs service failures**: an answer that is unusable for ONE frame (chatter instead of JSON, a refusal, a 400 for that image) is recorded on that frame (`analysisError`) and does not fail the video. A problem with the *service*
  (bad key, no credit, rate limiting, outage) fails or retries the stage. 429 and 5xx are retried in place (Retry-After honoured, capped at 60 s), then by the job.
- **Saved as it goes**: each frame's result is stored the moment it arrives, so a retry skips frames already done and never pays the model twice for a picture.

### Retry resumes at the failed stage

A failure in `transcription`, `scenes` or `visual-analysis` no longer restarts the whole pipeline. Retry **resumes the failed stage in the same run**: the outputs of the stages before it (audio, the
paid-for transcript chunks, scenes and finished analyses) are kept, quota is held again for the resumed work (it was released when the stage failed, and this can answer `402`), attempts start over, and the event log
says `resumed`. A failure in `metadata` or `audio` (cheap) still starts a fresh run. On a failed stage only that stage's own partial output is deleted (partial audio, partial frames); a failed transcription keeps its saved chunks.
Verified on the real stack: after a vision-account failure, Retry finished the video **without calling the transcription provider again**.

### Failure codes added

`PROVIDER_AUTH` / `PROVIDER_RATE_LIMITED` / `PROVIDER_UNAVAILABLE` / `PROVIDER_TIMEOUT` (vision service, same meanings as for transcription), `FRAME_FAILED` (a frame could not be extracted or read back), `ANALYSIS_INCOMPLETE` (completion arrived while selected frames still had no result).

### What is verified and what is not

Verified end to end on the real stack with real ffmpeg, PySceneDetect and OpenCV: a 48 s video with hard cuts at 12/24/36 s gave exactly those cuts (+-0.5 s), a real photograph of a face was found and boxed while synthetic scenes had no faces,
the right picture reached the model (each stored answer carries the hash of the stored frame it was about), outage recovery, hostile model output, and resume-without-repaying. **Never run against a real vision model**: the only stand-in is
a local server that speaks the chat-completions shape. Unknowns: the real model's accuracy, how well different models follow the JSON-only instruction (the schema check turns a bad answer into a recorded per-frame error),
real cost per image, and whether a given vendor honours `response_format` and `detail: low`. Also unmeasured: scene detection on long (hour-plus) source files, and Haar face detection on real footage beyond one photograph.
**Privacy:** frames of the customer's video go to the vision provider. Cover it in the privacy policy.

To run: `SCENES_ENABLED=true` on the API and the `scenes-worker` (part of `--profile apps`); add `VISUAL_ANALYSIS_ENABLED=true`, `VISION_API_KEY`, `VISION_MODEL`, and `--profile visual` for the analysis stage.

## Stage 7: highlights (phase 8)

A language model reads the transcript and proposes moments worth turning into clips; **the server decides what a highlight actually is**. The model is trusted only to say *where* (by segment number) and to
*judge* (0-10 per dimension, with a reason). It is never trusted with a timestamp, a quote or arithmetic.

```
transcript segments --plan windows--> [window 0] [window 1] ...        (API, deterministic, overlapping)
                                          |  worker asks the model once per window, saves each answer at once
                                          v
                  proposals (segment numbers, title, hook, category, quote, scores)
                                          |  API validates every proposal against the stored transcript
                                          v
        ranked highlight_candidates + highlight_results (what was dropped and why, scoring version, a note)
```

- **Transcript chunking.** The API splits the transcript at segment boundaries into windows of about `HIGHLIGHT_WINDOW_SECONDS` (default 480) that overlap by `HIGHLIGHT_WINDOW_OVERLAP_SECONDS` (90), so a moment that
  straddles a boundary is whole in at least one window. The plan is a pure function of the transcript, so a retry sees the same windows. Each segment is sent with its number and clock time; offsets are never lost.
- **The model's job.** Per window it returns up to a handful of moments: `startSegment`/`endSegment`, `title`, `hook`, `summary`, `category`, a verbatim `quote`, and a score and reason for each of eight dimensions. The
  transcript and any picture descriptions go inside fenced data blocks and the model is told they are untrusted; text that tries to close the fence is defanged. If frames were analysed (phase 7) their descriptions for the window are included.
- **Validation (the API, per proposal).** Rejected, and counted by reason in `highlight_results.rejected`, when: the shape is wrong (`malformed`); the segment range is backwards or outside the window (`bad_range`); no complete-sentence
  ending exists inside the allowed length (`cut_off_sentence`); the clip is shorter or longer than the requested range (`too_short`/`too_long`); it has fewer than 25 words (`too_little_context`); the model's `quote` is not in
  the transcript text of that range after normalising case and punctuation (`quote_not_found`; a quote under 3 words proves nothing and counts as `malformed`); or it overlaps a better candidate by more than half of the shorter one (`duplicate_overlap`).
  Times are taken from the stored segments, not from the model. The start steps back (up to 2 segments) if it would begin mid-sentence; the end steps forward (up to 3) to finish its sentence, or back to the last complete one. Titles, hooks and summaries
  are cleaned of control and bidi characters and stored as plain text. Unknown keys are dropped.
- **Scoring (`SCORING_VERSION = v1`).** Each dimension is 0-10; the total is a weighted sum scaled to 0-100: hook 20, emotion 15, information 15, context 15, storytelling 10, clarity 10, visual 10, payoff 5 (the spec's table;
  constants in `highlights.logic.ts`). Scores outside 0-10 are rejected, not clamped. **If no frame was analysed, the visual dimension is not scored** (it shows "not scored") and the other weights are re-normalised, rather than inventing a number.
  The score is a prioritisation aid, not a prediction of how a clip will perform; the UI says so.
- **Fewer than three.** The result is whatever survived, with a plain-language `note` (for example "Only 1 suitable moment was found. Of 6 proposed, the rest were dropped: 2 quoted words that are not in the transcript, ...").
  No speech gives a `note` saying so. Nothing is invented to reach three.
- **Failure handling.** Each window's answer is saved the moment it arrives (`highlight_windows`), so a retry skips answered windows and never pays the model twice. An answer unusable for one window is asked for once more with a reminder,
  then recorded as that window's failure and the stage continues (the count shows in `failedSectionCount`). If *no* window could be analysed the stage fails (`HIGHLIGHTS_UNAVAILABLE`, retried with backoff) and **no quota is settled**;
  a bad key or no credit fails at once with a generic message (`PROVIDER_AUTH`). 429/5xx are retried in place, then by the job. Retry resumes at this stage in the same run.
- **Review.** `GET /videos/:id/highlights` lists candidates best-first; `PATCH /videos/:id/highlights/:highlightId {status}` selects (`SELECTED`), dismisses (`DISMISSED`) or restores (`SUGGESTED`) one. Selecting does not render anything yet: phase 9 clips what is selected.

Failure codes added: `HIGHLIGHTS_INCOMPLETE` (completion arrived while a window had no answer), `HIGHLIGHTS_UNAVAILABLE` (the model could not analyse any part), plus the `PROVIDER_*` codes for the language model.

To run: `TRANSCRIPTION_ENABLED=true` and `HIGHLIGHTS_ENABLED=true` on the API, `LLM_API_KEY` and `LLM_MODEL` (and `LLM_BASE_URL` unless it is OpenAI), and `docker compose --profile apps --profile transcription --profile highlights up -d --build`.
The key lives only on the highlights worker. Any OpenAI-compatible chat-completions endpoint works; there is no default model on purpose.

### What is verified and what is not

Verified on the real stack (real ffmpeg, PySceneDetect and OpenCV; stand-ins only for the three paid services): see `int.md` for the run. **Never run against a real language model.** The stand-in proposes moments by a fixed rule, so it proves
the pipeline (windows, validation, scoring, retries, resume, security handling), **not** whether a real model finds good highlights, how reliably it follows the JSON-only instruction or quotes verbatim, what a video costs in tokens, or
whether a vendor honours `response_format`. Highlight *quality* is unmeasured: the dimensions are the model's judgement, uncalibrated against any human ranking. **Privacy:** the transcript (and frame descriptions) of the customer's video go to the model provider; cover it in the privacy policy.

## Stages 10-12: clips, captions and rendering (phase 9)

A clip is a person's choice (a time range, a shape, a framing, caption text and style) turned into an MP4. It is **not** a pipeline stage of the source video: it is created on demand from a READY video and rendered
by its own worker, `rendering`, so rendering one clip never blocks or fails the video.

```
POST /clips (a highlight, or a range)  -->  clips row (cues from the transcript, framing resolved)  -->  outbox 'rendering'
        render worker: start (atomic claim) -> ffmpeg (cut, reframe, burn captions, loudness) -> ffprobe the result -> PUT to storage
        API: complete -> HEAD the object, compare size/shape/length -> only then COMPLETED, pointing at the new key
```

- **The clip row is the render job.** `clips.status` follows the pipeline's rules (`QUEUED -> PROCESSING -> COMPLETED`, `RETRYING` with backoff, `FAILED`, `CANCELLED`), every worker call is fenced by (workerId, attempt), a stalled worker is retried by a
  reconciler, and a lost queue message is re-published. The worker protocol is `/internal/v1/renders/:id/start|progress|complete|fail`: the same shape as `/internal/v1/jobs`, so the same runner drives it, but a separate surface that can only touch clips.
- **Reframing** (pure rules in `clips.logic.ts`): a manual choice always wins. Otherwise the face boxes found in the clip's range (phase 7) are used: if every face seen fits in the crop window, it is centred on their span; if they are
  too far apart, **nothing is cut off** - the whole picture is shown over a blurred copy of itself and the clip says `faces_spread`; if there is no face data at all the window is centred and the clip says `no_face_data` instead of pretending it looked.
  Face boxes come from OpenCV's Haar cascade (frontal faces only), so a turned head or a drawn character is not "seen". There is no motion tracking: the crop is one fixed window per clip.
- **Captions.** Cues are built from the transcript's words (a word belongs to the clip if its midpoint is inside the range), grouped into short lines (7 words, 3.2 s, a long pause or a sentence end). Times are relative to the clip start. Editing text keeps per-word timing when the word
  count is unchanged and spreads the words evenly when it changes; it never calls the speech provider. Presets: Minimal, Bold, Podcast (boxed), Highlighted word, Karaoke (colour sweep) and Clean. The API writes the ASS script; the worker writes it to a file in its
  work directory and the filter reads it by a fixed relative name, so **caption text is never on a command line or inside a filter expression**. SRT and VTT are exported from the same cues.
- **Encoding.** One FFmpeg pass, arguments as a list: input seek, crop/scale (or blur-fit), 30 fps, libass captions, `loudnorm` (-16 LUFS, one pass), `libx264 veryfast crf 21 yuv420p`, AAC 160k stereo 48 kHz, `+faststart`.
  Output sizes: 9:16 1080x1920, 1:1 1080x1080, 16:9 1920x1080. A clip is 3-180 s (`CLIP_MIN/MAX_SECONDS`).
- **Nothing is called done until it has been checked twice.** The worker reads the file back with ffprobe (H.264 video, AAC audio, exact picture size, length within 3% / 0.5 s) before uploading. The API then checks the object exists in storage with the size the worker
  reported and that the shape and length match the clip; any mismatch is a retryable `RENDER_INVALID`.
- **A new render never destroys a good one.** Each render writes `.../clips/{videoId}/{clipId}/render-{run}.mp4`; `clips.output_key` only moves to the new key after verification, then the old object is removed. A failed or cancelled re-render leaves the previous
  verified file downloadable (the clip shows FAILED/COMPLETED with its old output). Deleting a clip or its video removes the files first, then the rows.
- **Limits.** `RENDER_MAX_CONCURRENT_PER_WORKSPACE` (default 3) renders queued or running per workspace (429 beyond that); one render per container by default (`RENDERING_WORKER_CONCURRENCY`). The worker uploads a whole file from memory (clips are capped at 180 s).
  Rendering is **not metered**: it does not use the plan's processing minutes (decision to revisit with pricing).

Failure codes added: `RENDER_INVALID` (the file was not what was asked for), `CAPTIONS_FAILED`, `BAD_RENDER_REQUEST`, `VERIFY_UNAVAILABLE`, `PREPARE_FAILED`; the worker also reuses `SOURCE_UNAVAILABLE`, `CORRUPT_MEDIA`, `FFMPEG_TIMEOUT`, `UPLOAD_FAILED`.

To run: `RENDERING_ENABLED=true` on the API and `docker compose --profile apps --profile rendering up -d --build`. The worker image carries ffmpeg and the DejaVu fonts used for captions; it holds no API keys.

### What is verified and what is not

Verified on the real stack with real ffmpeg + libass (see `int.md`): rendering, burned captions (pixels checked), all three shapes, blur-fit, manual crop, verification, re-render replacement, cancel, a worker killed mid-render, cleanup. **Not verified:** face-following on a
video with real faces (the synthetic test video has none, so only the centring and manual paths ran end to end; the face-to-crop arithmetic is unit tested and the crop-follows-centre behaviour is tested with real ffmpeg), caption legibility in non-Latin scripts (DejaVu Sans
has limited coverage for CJK, Arabic and Indic scripts, so such captions may render as boxes until a wider font is added), render speed and cost on real hardware, and playback on every phone/player.

## User actions and API

See `docs/API.md` for the endpoints. **Retry resumes at the failed stage** when that stage is transcription, scenes, visual analysis or highlights (same run, earlier outputs kept); a failure in `metadata` or `audio`, or a cancelled
video, starts a new run from the first stage (the probe is cheap and the audio is idempotent per run). Cancelled and failed runs stay in `processing_jobs` for history.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `INTERNAL_API_TOKEN` | none | Shared secret for `/internal/v1`. >= 32 chars, not a placeholder in production. Unset = routes not mounted and uploads wait in the queue (the API logs a warning). |
| `PROCESSING_MAX_ATTEMPTS` | 3 | Tries per stage |
| `WORKER_STALL_SECONDS` | 300 | Silence before a worker is presumed dead |
| `MAX_VIDEO_DURATION_SECONDS` | 14400 | |
| `AUDIO_CHUNK_SECONDS` | 1200 | 60-3600 |
| `TRANSCRIPTION_ENABLED` | false | Adds the transcription stage (needs the transcription worker and an ElevenLabs key) |
| `AUDIO_CHUNK_OVERLAP_SECONDS` | 4 | Padding each side of an internal chunk boundary (only used with transcription) |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_STT_MODEL`, `ELEVENLABS_BASE_URL`, `TRANSCRIBE_TIMEOUT_SECONDS` | none, `scribe_v2`, ElevenLabs, 600 | Worker only. Never given to the API or browser |
| `SCENES_ENABLED` | false | Adds the scenes stage (needs the scenes worker; local, no key) |
| `SCENES_MAX_FRAMES`, `SCENES_SAMPLE_EVERY_SECONDS`, `SCENES_THRESHOLD`, `SCENES_MIN_SCENE_SECONDS`, `SCENES_FRAME_MAX_WIDTH` | 120, 15, 27, 1.5, 1280 | Detection and frame budget |
| `VISUAL_ANALYSIS_ENABLED` | false | Adds visual analysis; requires `SCENES_ENABLED` |
| `VISUAL_MAX_FRAMES` | 12 | Frames sent to a model, at most |
| `VISION_API_KEY`, `VISION_MODEL`, `VISION_BASE_URL`, `VISION_TIMEOUT_SECONDS` | none, none, OpenAI, 120 | Worker only. Never given to the API or browser |
| `RENDERING_ENABLED` | false | Lets people create clips and queues renders for the rendering worker |
| `CLIP_MIN_SECONDS`, `CLIP_MAX_SECONDS` | 3, 180 | Allowed clip length |
| `RENDER_MAX_CONCURRENT_PER_WORKSPACE` | 3 | Renders queued or running at once per workspace |
| `RENDERING_WORKER_CONCURRENCY`, `RENDER_TIMEOUT_FACTOR` | 1, 4 | Worker: renders per container; ffmpeg's deadline is 300 s + this many seconds per second of output |
| `HIGHLIGHTS_ENABLED` | false | Adds the highlights stage; requires `TRANSCRIPTION_ENABLED` |
| `HIGHLIGHT_MIN_SECONDS`, `HIGHLIGHT_MAX_SECONDS`, `HIGHLIGHT_MAX_CANDIDATES` | 20, 90, 10 | Requested clip length range and how many candidates are kept |
| `HIGHLIGHT_WINDOW_SECONDS`, `HIGHLIGHT_WINDOW_OVERLAP_SECONDS` | 480, 90 | Size of the transcript windows shown to the model, and their overlap |
| `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_TIMEOUT_SECONDS` | none, none, OpenAI, 180 | Worker only. Never given to the API or browser |
| `PROCESSING_RECONCILER_ENABLED` | true | Runs in the API process every 60 s; move to the scheduler worker before scaling out |
| `WORKER_CONCURRENCY`, `HEARTBEAT_SECONDS`, `PROBE_TIMEOUT_SECONDS`, `FFMPEG_TIMEOUT_FACTOR`, `SHUTDOWN_GRACE_SECONDS` | see `apps/ai-service/app/core/config.py` | Worker side |

## Running it

```bash
docker compose --profile apps up -d --build      # includes metadata-worker and audio-worker
# or workers on the host (needs ffmpeg on PATH):
cd apps/ai-service && pip install -r requirements.txt
INTERNAL_API_TOKEN=... python -m app.workers.main --stage metadata
INTERNAL_API_TOKEN=... python -m app.workers.main --stage audio
```

Worker containers are healthy while their consume loop touches `/tmp/clipo-worker-health` (checked every 15 s). On SIGTERM they stop
consuming and wait up to `SHUTDOWN_GRACE_SECONDS` for in-flight jobs; anything unfinished is redelivered and recovered by the reconciler.

## Dead-letter queues

`clipo.<stage>.dead` receives only **malformed messages** (not JSON, no valid `jobId`). Failed jobs do not go there: their state,
error and history live in `processing_jobs` / `processing_events`, and the user can retry them. There is no admin tool to replay the
dead-letter queues yet.

## Known limits

- **Progress is polled** (the UI refetches every 2 s while something is running), not pushed. Socket.IO/SSE is not built.
- **Signed URLs given to a worker last 1 hour** (the storage adapter caps expiry), and all chunk upload URLs are issued at `start`. A single
  audio job that runs longer than an hour would fail its late uploads and retry. Not measured on a multi-hour source; see `int.md`.
- The cleanup sweep 30 s after a cancel is an in-process timer; if the API restarts inside that window, a straggler chunk stays until the video
  is retried or deleted.
- Usage is settled after audio extraction, so ingestion is what consumes processing minutes in this phase. Later stages should decide whether they
  extend that reservation or add their own.
- Audio chunks are cut sequentially in one worker; parallel chunking is a possible speed-up.
- The scene stage decodes the whole original once; its time scales with video length and was only measured on short test videos. The proxy is deleted before frame work to keep disk use small.
- Signed URLs given to a scene job last 1 hour like every worker URL, so a scene job on a very long video that outlasts it would retry.
