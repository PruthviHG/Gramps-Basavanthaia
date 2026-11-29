# Gramps Basavanthaia

A text-to-speech website with a set of audio tools. Calm, Claude-inspired design (light and dark).

## What's inside

**Text to speech** (home page)
- Up to **35,000 characters** per generation.
- **Local voices (Kokoro, open source, Apache-2.0)** — free, runs on your own computer, no account, nothing is sent anywhere, and usable in a business.
- **Speaking style** (11): Natural, Warm, Cheerful, Excited, Dramatic, Intense/angry, Calm, Gentle/soft, Serious, Sad, Storyteller. Each shapes pace, pauses, loudness and the *pitch melody* of every sentence (questions rise, statements fall, sad voices sink, excited ones lift).
- **Studio polish** on downloads (on by default): cleans the low end, evens the loudness to −16 LUFS and delivers 48 kHz audio. MP3 is 256 kbps.
- Inline controls inside your text: `[pause 1s]`, `[slow]…[/slow]`, `[fast]…[/fast]`, and `[excited]…[/excited]` (any style name).
- **Character voices** (one click): YouTuber, Teen boy, Smart assistant, Walkie-talkie, Telephone, Rock singer-talk, Movie trailer, News anchor, Robot, Megaphone, Chipmunk, Grandpa, Storyteller — plus a separate **Voice effect** list (telephone, walkie-talkie, megaphone, old radio, robot, rock, deep trailer, muffled, small speaker).
- Speed (0.5×–2×) and pitch (−6 to +6 semitones) with exact numbers.
- Preview (play / pause / seek), full Generate, download as **WAV** or **MP3**.
- Audio starts playing while the rest is still being generated.

**Tools** (button at the top right)
| Tool | What it does |
| --- | --- |
| Audio Transcriber | Speech → text with timestamps. Full editor: edit text, Resegment, Find & replace, Undo/Redo, Discard changes, Done editing, show/hide timestamps. Export TXT / DOCX / SRT / VTT / CSV / JSON |
| Scene Breaker | Splits a voiceover into timed, meaningful scenes (whole-second timestamps) |
| Audio Translator | Voiceover → another language → spoken again. English, Mandarin Chinese, Hindi, Spanish, Arabic, French, Bengali, Portuguese, Indonesian, Urdu. You can correct the translation before the voice is made, and if the input is a video you can export a **dubbed video** (translated voice + optional burned-in subtitles). Spoken output: English, Chinese, Hindi, Spanish, French, Portuguese (the others get text + subtitles) |
| Audio Cleaner | Remove rumble, 50/60 Hz hum and steady background noise; shorten long silences; set loudness (podcast −16, YouTube −14, broadcast −23 LUFS) with a peak limiter; before/after readout |
| Video & Audio Merger (video site) | Add audio to a video (picture copied, no quality loss) or join videos into one; MP4, MKV or MOV |
| Background Music | Music that fits the script (mood, key, tempo, build) with smart volume: low under words, rising in breaks |
| Audio Compressor | Make audio much smaller as MP3 or Opus |
| Video to Audio | Extract the sound from a video as WAV or MP3 |
| Video to Frames | Save pictures from a video at any rate ("every N seconds = M frames", e.g. 1 per 2 s or 30 per second), any length, optional start/end. PNG / JPG / WebP, size choice, single-frame download, "save the frame shown", all frames as ZIP or into a folder |
| Spectrum Video | (up to 4K, Ultra quality, 192 kbps audio) Studio for sound-spectrum videos: 9 visual styles, gradients and palettes, glow, rounded bars, background image with blur and beat-zoom, logo/photo in the circle, title + subtitle, progress bar, many sizes incl. vertical |
| Audio Merger | Join many files, drag to reorder, gap or crossfade |
| Audio Cutter | Waveform editor: keep or remove a selection, fades |
| 8D Converter | Makes audio circle around your head |
| Speed & Pitch Changer | Change tempo and pitch independently |

**Saved work:** transcripts (with your edits), translations (with your corrections) and your Spectrum design are remembered on this computer. Open the same file again and choose "Restore it".

**Multitasking:** a tool that is working (extracting frames, transcribing, making a video, generating speech…) keeps going when you open another tool from the Tools menu — a pulsing dot shows what is still running. Come back to it and the result is waiting. Sound previews pause when you switch. Heavy jobs share your computer's power, so two big jobs at once will each run slower.

All tools run **in your browser** — files are never uploaded. The layout uses the full window on PC, tablet and phone.

## How to run (easiest)

**Windows:** double-click **`run.bat`**. The first time it sets itself up (needs internet, a few minutes). After that it starts in seconds and opens the website as a tab in your browser. Close the black window to stop.

You need **Python 3.10–3.13** installed (python.org, tick "Add to PATH"). Python 3.14+ may not have ready-made packages yet; the launcher prefers 3.13/3.12 if several are installed.

Manual way: `pip install -r requirements.txt` then `python app.py` (opens http://127.0.0.1:5000).

**Voice models:** *Fast* (about 95 MB) downloads on first start. *Best* (about 325 MB, slightly richer) downloads only when you choose it on the page. After that everything works offline, except MP3 export and the first transcription (they fetch a library/model once).

Use **Chrome or Edge** for the video tools (they need WebCodecs).

## Honest notes about voice quality

- Kokoro is a small, fast model. It sounds clearly human but it does not act: it has no real laughs, sighs, whispers or deep emotion. The speaking styles change pacing and pauses, which helps a lot, but they are not a true emotion model.
- Best voices to start with: **Heart**, **Bella**, **Nicole**, **Michael**, **Emma**.
- For real emotional acting you need a larger model (for example Orpheus or Chatterbox) which wants a GPU.
- Speed is about real-time or faster on a modern computer; slower on old laptops.

## Licenses (free and commercial use)

See `NOTICE.md`. Short version: Flask (BSD), NumPy (BSD), kokoro-onnx (MIT), Kokoro voice model (Apache-2.0), ONNX Runtime (MIT), Transformers.js (Apache-2.0), Whisper models (MIT), Inter and Source Serif 4 fonts (SIL OFL), lamejs MP3 encoder (LGPL, loaded unmodified from a CDN). The phonemizer used by Kokoro depends on espeak-ng (GPL-3.0), which pip installs separately — it is not bundled in this folder; if you redistribute a packaged product, check that obligation with a lawyer.


## New in this version
- **Vocal & Music Separator** (menu: Vocal & Music Separator): splits a *stereo* song into vocals and music, then lets you set each one louder, quieter or off (Karaoke, Vocals only, Louder vocals …) and download the mix, the vocals or the music. It uses centre-channel extraction, not an AI model: it works well when the singer is in the centre of the mix, and some vocal reverb can remain in the music. Mono files can't be separated this way.
- **Transcriber → Show → Visual breaks**: cuts the transcript wherever a new picture would help (new idea, place, time, number, quote, question, change of subject, pauses). Choose Smallest / Smaller / Small. Each line is `0:07  text`, whole seconds.
- **Spectrum Video**: higher bitrates (new Ultra default and Maximum), dithered gradient background (no banding), Opus audio at 256 kbps.
- **Transcriber** now uses the GPU by default when your browser has WebGPU (falls back to the CPU on its own).
- **Visual breaks** now cuts at phrase level (Smallest ≈ a new picture every 1–2 s). Copy with times gives `(0:04) text`.
- **Audio Cleaner (Studio)** gained a *Studio voice finish* (clearer, fuller, more even) on top of noise, hum and loudness clean-up.
- **Vocal separator** improved: pushes drums/clicks into the music and has a *Stronger* mode (two passes). Still not AI, so centred bass/keyboards can only be reduced.
- **Accurate transcription (recommended):** the Transcriber now runs Whisper large-v3-turbo on this computer through faster-whisper (uses an NVIDIA GPU if you have one, otherwise the CPU). Much better than the in-browser model, especially for Hindi and Hindi + English mixed speech: choose *Hindi + English mixed — Roman letters* (Hinglish) or *— Hindi script*. First use downloads the model (about 1.6 GB). It is installed automatically by `run.bat`; if that fails, the in-browser engine still works.
- **Expressive voice (human-like voiceover):** the Text-to-Speech page now offers *Studio narrator*, powered by Chatterbox (MIT, Resemble AI), which delivers real emotion and natural prosody. The *Speaking style* choice and the *Emotion strength* slider control the feeling, and *Use my own voice sample* makes it speak in a voice you provide (only use voices you have the right to use). It lives in its own Python 3.11 environment (`.venv-x`), installed by `run.bat` (needs Python 3.11 or 3.10, several GB, an NVIDIA graphics card strongly recommended). If it isn't installed, the standard Kokoro voices keep working.
- **Expressive voice fixes:** numbers, years, money, times and abbreviations are now spelled out before speaking (fewer mispronunciations); sentences are joined into short chunks for smoother flow; silence at the ends and long silent gaps are trimmed; rambling or broken takes are detected and redone automatically; a reference voice is prepared once instead of for every sentence; the first sentence starts sooner.
- **Create a new voice (expressive):** describe a voice or set it by hand (base voice, blend, pitch, warmth, brightness, pace), hear a quick preview, *Surprise me* for variations, then *Create & use this voice*. It is saved to your voice list and the expressive engine speaks in it. Unlimited voices.
- **Breaks and clean-up (expressive):** set the pause after sentences and paragraphs yourself, insert `[pause 1s]` at the cursor, remove extra sounds (breaths, clicks, noise), have each sentence checked by a small listener and redone if misread, and a faster low-precision mode.
- **System check** (menu): shows your PC's RAM, disk, graphics card, whether the expressive voice and the accurate transcriber are ready, how to fix what isn't, and lets you remove big downloaded models to free space.
- **Your takes** (voice page): every finished voice-over is kept on this computer. Replay, download, reuse the text, star the ones to keep forever. Choose how many to keep.

## Speed
- Long expressive texts finish sooner: the accuracy check (a small listener on the CPU) now runs while the GPU makes the next part; only parts that sound wrong are redone.
- The listener is loaded as soon as the expressive voice is ready, so the first take is not delayed.

## Two websites, two modes
- **Voice & audio site** (port 5000) has two switches at the top: **Creator** (voices and audio tools) and **Agent** (type the job, the agent plans the steps, you can switch steps off, then it runs them on this computer — remove music, clean the voice, transcribe with timestamps, shrink to MP3, or read text aloud).
- **Video site** (port 5001, opened from Tools → Video tools): video to audio, video to frames, spectrum video. It starts together with the main site.
- Style tags in your text also accept the common names: `[whisper]`, `[excited]`, `[laughing]`, `[shouting]`, `[sad]`... and sounds like `[sigh]` become a short breath instead of being read aloud.

In loving memory of Gramps Basavanthaia. His photo is stored as `static/img/gramps.jpg` (the logo is a small crop of it).

## YouTube Analyzer (Video site)
Pick **Channel · Long-form**, **Channel · Shorts** or **Single video**, paste the link, press Analyze. For a channel it takes the 10 most-viewed videos of that kind (all of them if there are fewer). The report holds, for each video: thumbnail, transcript, frames from the first minute, tags, category and the main numbers, plus an overview and patterns across the videos. Preview it on the page, then download it as Word or HTML.
- The API key is read from `youtube_key.txt` (next to `app.py`) and never reaches the browser. Delete that file before sharing the folder with anyone.
- Transcripts come from the captions YouTube shows (automatic ones included). A video without captions says so in the report.
- If YouTube asks for a sign-in when cutting frames, pick your browser under "Use my browser sign-in".

- **Build 2026-11-05d:** the Expressive model (Chatterbox) and the pitch-stretching effect were removed (they made voices shaky). Natural voices only. Sentence pauses are now shorter and vary a little, like a person breathing; edge silence from the engine is trimmed; Studio polish adds presence and air. run.bat deletes the old expressive environment.
- **Build 2026-11-11d:** Audio Compare (main site) and Video Compare (video site): 2–4 files side by side, played in sync (together or one at a time), full measurement tables, difference checks (timing offset, null test, PSNR/SSIM) and a difference picture. Uses FFmpeg on this computer for exact file facts; nothing is uploaded anywhere.
- **Build 2026-11-14a:** voices now read a whole paragraph in one go (intonation and breaths carry across sentences instead of restarting every sentence); steady quiet room tone replaces dead digital silence between phrases. Pauses set by hand still work, sentence by sentence.

## Studio voice
With an NVIDIA graphics card, `run.bat` installs the studio voice (VoxCPM2: German, French, Arabic, Portuguese, Spanish, English and more) in its own environment. The model (about 5 GB) is fetched in the background on first use; until it is ready, and whenever it cannot run, the standard voices are used automatically.
