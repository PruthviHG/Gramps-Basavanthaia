# Gramps Basavanthaia

A text-to-speech website with a set of audio tools. Calm, Claude-inspired design (light and dark).

## What's inside

**Text to speech** (home page)
- Up to **35,000 characters** per generation.
- **Voices: Fish Audio S3 Pro** — a cloud service. Your key lives in `fish_key.txt` on the server side and is never sent to the browser; the text you voice is sent to Fish Audio. Voices are listed in `fish_voices.txt`.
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

Manual way: `pip install -r requirements.txt` then `python app.py` (opens http://127.0.0.1:47821).

**Voice models:** *Fast* (about 95 MB) downloads on first start. *Best* (about 325 MB, slightly richer) downloads only when you choose it on the page. After that everything works offline, except MP3 export and the first transcription (they fetch a library/model once).

Use **Chrome or Edge** for the video tools (they need WebCodecs).

See `NOTICE.md`. Short version: Flask (BSD), NumPy (BSD), Transformers.js (Apache-2.0), Whisper models (MIT), lamejs MP3 encoder (LGPL, bundled unmodified).


## New in this version
- **Several characters**: **Find characters** works out who says what with a free AI service (OVHcloud AI Endpoints, no key; only the script text is sent). Lines a second model disagrees on are listed for checking. Scripts written as `Name: text` are read exactly and nothing is sent.
- **Vocal & Music Separator**: Deezer's Spleeter (2 stems, MIT) running on this computer. Splits any song or video into vocals and music; set each louder, quieter or off and download the mix or either stem. The first use downloads the model (about 35 MB).
- **Transcriber → Show → Visual breaks**: cuts the transcript wherever a new picture would help (new idea, place, time, number, quote, question, change of subject, pauses). Choose Smallest / Smaller / Small. Each line is `0:07  text`, whole seconds.
- **Spectrum Video**: higher bitrates (new Ultra default and Maximum), dithered gradient background (no banding), Opus audio at 256 kbps.
- **Transcriber** now uses the GPU by default when your browser has WebGPU (falls back to the CPU on its own).
- **Visual breaks** now cuts at phrase level (Smallest ≈ a new picture every 1–2 s). Copy with times gives `(0:04) text`.
- **Audio Cleaner (Studio)** gained a *Studio voice finish* (clearer, fuller, more even) on top of noise, hum and loudness clean-up.
- **Accurate transcription (recommended):** the Transcriber now runs Whisper large-v3-turbo on this computer through faster-whisper (uses an NVIDIA GPU if you have one, otherwise the CPU). Much better than the in-browser model, especially for Hindi and Hindi + English mixed speech: choose *Hindi + English mixed — Roman letters* (Hinglish) or *— Hindi script*. First use downloads the model (about 1.6 GB). It is installed automatically by `run.bat`; if that fails, the in-browser engine still works.
- **System check** (menu): shows your PC's RAM, disk, graphics card, whether the expressive voice and the accurate transcriber are ready, how to fix what isn't, and lets you remove big downloaded models to free space.
- **Your takes** (voice page): every finished voice-over is kept on this computer. Replay, download, reuse the text, star the ones to keep forever. Choose how many to keep.

## Two websites, two modes
- **Voice & audio site** (port 47821) has two switches at the top: **Creator** (voices and audio tools) and **Agent** (type the job, the agent plans the steps, you can switch steps off, then it runs them on this computer — remove music, clean the voice, transcribe with timestamps, shrink to MP3, or read text aloud).
- **Video site** (port 47822, opened from Tools → Video tools): video to audio, video to frames, spectrum video. It starts together with the main site.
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

## Voiceover API (for programs and AI agents)

1. Create `api_keys.txt` next to `app.py` with a long random secret on one line; that is your key. (No `api_keys.txt` = the API is off.)
2. From this computer: `curl -X POST http://127.0.0.1:47821/api/v1/speak -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" -d "{\"text\":\"Hello\"}" -o hello.wav`
3. Other calls: `GET /api/v1/voices`; add `"voice"`, `"speed"` (0.5-2), `"emotion"`; add `"format":"json"` to get a one-hour download link instead of the file.
4. AI agents that speak MCP can use `POST /api/v1/mcp` (tools `speak` and `list_voices`).
5. To let someone outside reach it, run a free Cloudflare Tunnel: `cloudflared tunnel --url http://127.0.0.1:47821` and give them the link and a key. From outside only `/api/v1/` answers; the website, Fish voices and your Fish key stay private. Your computer must be on. Give each person their own line in `api_keys.txt`; delete a line to cut them off.

### Other ways for AI tools to connect
- Open `http://YOUR-LINK/api/v1/` in a browser: it prints the instructions an AI tool needs.
- Tools that can only open links: `http://YOUR-LINK/api/v1/k/KEY/speak?text=Hello` returns a download link for the WAV.
- Claude (custom connector) and other MCP clients: use `http://YOUR-LINK/api/v1/k/KEY/mcp` as the server address.
- ChatGPT Actions and similar: import `http://YOUR-LINK/api/v1/openapi.json`, set the auth to API key (Bearer) and paste the key.
- A key inside a link can show up in logs and history, so use a separate key for those and delete the line when you are done.

## As an MCP server (for AI apps on this computer)
`run.bat` does everything: it connects Claude Code by itself if it is installed, and writes `mcp_config.json` in this folder. For Claude Desktop or Cursor, paste that file's content into the app's MCP settings. Keep `run.bat` running while the AI app uses the tools.
The AI then has three tools: `list_voices`, `speak` (saves a WAV on your computer) and `add_voiceover_to_video` (puts a voiceover on a video file, picture untouched). Saved files go in the `voiceovers` folder unless the AI is told another place.

## Song Studio (full songs with vocals)
Audio > Song Studio. Three ways in, like Suno: **Describe** (one sentence, the engine writes lyrics and style), **Lyrics** (your own words with [Verse] / [Chorus] tags and a style), **Instrumental**. Pick 1 to 4 versions, press Create song, and every song is kept in the Library (reuse settings, download WAV or MP3, delete).
It uses the ACE-Step engine from HumanSong. It is found automatically (`D:\Claude\Song\HumanSong\ace-step`, or a path in `song_engine.txt`) and starts by itself when you press Create (a window titled "ACE-Step engine" opens; keep it open). No engine yet: run `install_song_engine.bat` once.
Describe uses the engine's small language model, loaded the first time you use it. If your card cannot hold it, Describe falls back to a basic lyric draft and says so.

## Music Video (Video site): the marble maker
Video > Music Video. Pick a song (or the demo), choose which part to use (from / for how many seconds) and press Analyse song. A glass marble then lands on a lit instrument at every note, in time with the music.
- **Look:** a title, optional two-team mode (names, a part-by-part score row), and for every part its own name, instrument shape (lantern, speaker, tile, tube, bar, pad), colour and team. The Parts box re-splits the song.
- **Export:** 720p to 4K at 30 or 60 fps, 9:16 or 16:9, written by your GPU's video encoder straight to a file (Chrome, Edge or Brave).
The source is in `rt/`; the built file is included, so nothing there is needed to run the app.

## Batch
Drop several files on **Video to Frames** or **Audio Transcriber** and they run one after another with the same settings. In Chrome or Edge you pick a folder once (each video gets its own folder); in other browsers every result downloads as a ZIP. A file that fails is marked and the rest carry on.

## Music Video from an AI app (MCP)

The same MCP server also offers `music_video_analyze` and `music_video_render` (song in, finished MP4 out; optional title, shape and two teams). Run `run.bat` first (it installs everything needed, including the rendering package). Rendering uses your own Brave, Chrome or Edge, so your GPU does the work.

The MCP server runs the project's own code inside the AI app's process, so `run.bat` does not have to be running for it (Claude Code and Codex are connected by `run.bat` the first time it starts; other apps: use `mcp_config.json`). Voices and the Music Video render work without any site open.

## Starting fast, nothing running in the background
- `run.bat` goes straight to the app when nothing changed (no Python probing, no package checks, no cleanup). A working `.venv` is never rebuilt or re-downloaded, whatever its Python version. Packages are installed only when a `requirements*.txt` file changed; `run.bat /update` forces it.
- While the app is open it does no work of its own: no model downloads, no warm-ups, no timers while a tab is hidden. The accurate speech model is fetched the first time you transcribe.

## Voice fidelity
Text goes to Fish Audio as you typed it, and the audio comes back untouched: 44.1 kHz, no trimming, loudness levelling, polish or effects. Auto-tagging is off unless you switch it on. Playback uses your device's own sample rate, so nothing is squeezed down.

## Several characters (text-to-speech)
Switch "One voice" to "Several characters". The script is read for who says what, each character gets a voice, and everything is made as one voiceover. Scripts with labels ("Ollie: Best day ever!") are read exactly; quoted speech and story scripts with [emotion] cues are a best guess, so "Who says what" lists the lines it is unsure about first (press OK on the right ones, or pick the right character). Your voice choices are remembered by character name.

For an exact result, press "Label with an AI": copy the request into ChatGPT, Claude or Gemini, paste its answer back, and the page uses its labels as given (it also tells you if the AI changed any wording).
