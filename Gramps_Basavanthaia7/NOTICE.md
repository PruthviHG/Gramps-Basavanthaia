# Licences of what Gramps Basavanthaia uses

Everything below is free to use commercially. Nothing is copied from VoiceStudio (AGPL-3.0), and no model with a
non-commercial licence is used (for example NLLB-200 and XTTS are not).

| Part | What it is | Licence |
|---|---|---|
| Flask, NumPy | app server, maths | BSD |
| Kokoro (kokoro-onnx, ONNX Runtime) | standard voices | Apache-2.0 / MIT |
| faster-whisper, CTranslate2, OpenAI Whisper models, Silero VAD | accurate transcription, accuracy check | MIT |
| PyAV (FFmpeg inside) | audio decoding for faster-whisper | BSD (FFmpeg LGPL) |
| Transformers.js, Whisper, M2M100 (Meta) | in-browser transcription and translation | Apache-2.0 / MIT |
| lamejs | MP3 encoding in the browser (loaded from a CDN) | LGPL |
| Inter, Source Serif | fonts | SIL OFL |
| espeak-ng | used by Kokoro for pronunciation; installed through pip, not bundled | GPL-3.0 (note if you redistribute the whole package) |


## YouTube analyzer (video site)
| Component | Licence | How it is used |
|---|---|---|
| YouTube Data API v3 | Google API terms (your own key) | Channel, video, tag and category data |
| yt-dlp | Unlicense (public domain) | Finds the video stream; the full video is not downloaded |
| youtube-transcript-api | MIT | Reads the captions YouTube already shows |
| python-docx | MIT | Builds the Word report |
| imageio-ffmpeg | BSD-2 | Supplies ffmpeg, which runs as a separate program to cut frames |

## Background Music
| Component | Licence | How it is used |
|---|---|---|
| HumanSong (your own project, `humansong.py`) | yours | Synth parts (chords, bass, drums, reverb) play the music; nothing is downloaded or sampled |
| Script mood reading | written for this app | Word lists, punctuation, pace and story shape; runs on this computer, no online AI |

## Motion
| Component | Licence | How it is used |
|---|---|---|
| anime.js 4.5 (Julian Garnier) | MIT | Page, menu, result and toast animation; bundled locally in `static/js/vendor` with its licence file |

## Video & Audio Merger
| Component | Licence | How it is used |
|---|---|---|
| Splice (your own project, MIT) | MIT | The merge approach: FFmpeg copies the picture and writes one file with the new sound |
| FFmpeg (imageio-ffmpeg build, or the one on your PATH) | LGPL/GPL, run as a separate program | Mixing sound, copying or encoding video; not bundled in this package |

## Studio voice
| Component | Licence | How it is used |
|---|---|---|
| VoxCPM2 (OpenBMB) | Apache-2.0 | Optional studio voice, run in its own environment (`.venv-v`); weights are fetched once from Hugging Face on first use, not bundled |
| PyTorch | BSD-3-Clause | Runs VoxCPM2 on the NVIDIA graphics card |

## Fish Audio voices
| Component | Licence | How it is used |
|---|---|---|
| Fish Audio API (s2.1-pro-free) | Fish Audio terms, personal use | Optional cloud voices; text is sent to api.fish.audio using your own key from `fish_key.txt` |

## Smooth to 60 fps
| Component | Licence | How it is used |
|---|---|---|
| Video2X (k4yt3x) with RIFE | AGPL-3.0 | Downloaded once from its official releases into `engines/` on your computer when you press Install; run as a separate program, not bundled |
