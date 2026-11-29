@echo off
setlocal
title Gramps Basavanthaia
cd /d "%~dp0"

set "QUIET="
if /i "%~1"=="/quiet" ( set "QUIET=1" )

rem ---- find a suitable Python (3.10 - 3.13 recommended; 3.14+ may lack prebuilt packages)
set "PY="
for %%V in (3.13 3.12 3.11 3.10) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>&1 && set "PY=py -%%V"
  )
)
if not defined PY (
  python -c "import sys; sys.exit(0 if (3,10)<=sys.version_info[:2]<=(3,13) else 1)" >nul 2>&1 && set "PY=python"
)
if not defined PY (
  python -c "import sys" >nul 2>&1 && set "PY=python"
)
if not defined PY (
  echo.
  echo  Python was not found on this computer.
  echo  1. Open https://www.python.org/downloads/ and install Python 3.12 or 3.13
  echo  2. During setup, tick "Add python.exe to PATH"
  echo  3. Double-click this file again.
  echo.
  start "" https://www.python.org/downloads/
  pause
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
  echo  First start: preparing Gramps Basavanthaia. This happens only once and needs internet...
  %PY% -m venv .venv
  if errorlevel 1 ( echo  Could not create the environment. & pause & exit /b 1 )
)
set "VPY=.venv\Scripts\python.exe"

fc /b requirements.txt .venv\requirements.installed >nul 2>&1
if errorlevel 1 (
  echo  Installing components, please wait a few minutes...
  "%VPY%" -m pip install --upgrade pip >nul 2>&1
  "%VPY%" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo.
    echo  Installing failed. Check your internet connection and try again.
    echo  If it keeps failing, install Python 3.12 from python.org and delete the .venv folder.
    pause & exit /b 1
  )
  copy /y requirements.txt .venv\requirements.installed >nul
)

rem ---- keep only what is used: remove speech models and files from older versions that nothing needs any more
for %%M in (small base large-v3) do (
  if exist "models\whisper\models--Systran--faster-whisper-%%M" rmdir /s /q "models\whisper\models--Systran--faster-whisper-%%M" >nul 2>&1
)

rem ---- accurate transcription engine (optional; the app still works without it)
fc /b requirements-asr.txt .venv\requirements-asr.installed >nul 2>&1
if errorlevel 1 (
  echo  Installing the accurate transcription engine...
  "%VPY%" -m pip install -r requirements-asr.txt
  if errorlevel 1 (
    echo  The accurate transcription engine could not be installed. Transcribing will use the in-browser engine.
  ) else (
    copy /y requirements-asr.txt .venv\requirements-asr.installed >nul
  )
)

rem ---- YouTube analyzer components (optional; the rest of the app works without them)
fc /b requirements-video.txt .venv\requirements-video.installed >nul 2>&1
if errorlevel 1 (
  echo  Installing the YouTube analyzer components...
  "%VPY%" -m pip install -r requirements-video.txt
  if errorlevel 1 (
    echo  The YouTube analyzer components could not be installed. The analyzer will say what is missing.
  ) else (
    copy /y requirements-video.txt .venv\requirements-video.installed >nul
  )
)

rem ---- NVIDIA graphics card libraries (only if an NVIDIA card is present)
nvidia-smi >nul 2>&1
if not errorlevel 1 (
  fc /b requirements-gpu.txt .venv\requirements-gpu.installed >nul 2>&1
  if errorlevel 1 (
    echo  Installing graphics card support, this is a big download and happens once...
    "%VPY%" -m pip install -r requirements-gpu.txt
    if not errorlevel 1 copy /y requirements-gpu.txt .venv\requirements-gpu.installed >nul
  )
)


rem ---- Studio voice (separate environment, only with an NVIDIA graphics card; the standard voices keep working if this is skipped)
nvidia-smi >nul 2>&1
if exist fish_key.txt goto :skipstudio
if not errorlevel 1 (
  if not exist ".venv-v\.ready" (
    echo  Installing the studio voice, this is a big download and happens once...
    if not exist ".venv-v\Scripts\python.exe" %PY% -m venv .venv-v
    ".venv-v\Scripts\python.exe" -m pip install --upgrade pip >nul 2>&1
    ".venv-v\Scripts\python.exe" -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128
    if not errorlevel 1 ".venv-v\Scripts\python.exe" -m pip install numpy soundfile einops "transformers>=4.36.2" safetensors huggingface_hub pydantic tqdm librosa
    if not errorlevel 1 ".venv-v\Scripts\python.exe" -m pip install voxcpm --no-deps
    if not errorlevel 1 echo ok>.venv-v\.ready
    if not exist ".venv-v\.ready" echo  The studio voice could not be installed now. The standard voices still work; run.bat will try again next time.
  )
)

if exist fish_key.txt echo  Studio voices: using your Fish Audio account.
:skipstudio

rem ---- remove anything this version does not use (old packages, models, leftovers)
"%VPY%" tools\cleanup.py

echo.
echo  Gramps Basavanthaia is starting. The website will open as a new tab in your browser (a new window only if none is open).
echo  Keep this window open while you use the website. Close it to stop.
echo.
"%VPY%" app.py
if not defined QUIET pause
