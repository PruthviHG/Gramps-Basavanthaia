@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Gramps Basavanthaia - Fish Audio S3 Pro
cd /d "%~dp0"

set "QUIET="
set "FORCE_UPDATE="
set "REQ_PY=%PYTHON_VER%"

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="/quiet"  set "QUIET=1" & shift & goto :parse_args
if /i "%~1"=="/update" set "FORCE_UPDATE=1" & shift & goto :parse_args
if /i "%~1"=="--py"    set "REQ_PY=%~2" & shift & shift & goto :parse_args
shift
goto :parse_args
:args_done

rem ---- fast path: nothing changed since the last full setup, so go straight to the app (no probing, no installs, no cleanup)
if defined FORCE_UPDATE goto :full_setup
if not exist ".venv\Scripts\python.exe" goto :full_setup
if not exist ".venv\fast.sig" goto :full_setup
set "SIG="
for %%F in (requirements*.txt run.bat) do set "SIG=!SIG!%%~zF;"
set /p OLDSIG=<".venv\fast.sig"
if not "!SIG!"=="!OLDSIG!" goto :full_setup
set "VPY=.venv\Scripts\python.exe"
goto :launch

:full_setup
echo.
echo  ============================================================
echo   Gramps Basavanthaia  ^|  Fish Audio S3 Pro Studio
echo  ============================================================
echo.

rem ---- a working .venv is always kept as it is (no Python probing, no rebuild, no re-download)
if not exist ".venv\Scripts\python.exe" goto :find_python
".venv\Scripts\python.exe" -c "import sys" >nul 2>&1
if errorlevel 1 (rmdir /s /q ".venv" >nul 2>&1 & goto :find_python)
goto :venv_ready

:find_python
rem ---- Python version detection and automatic switching (3.12 -> 3.11 -> 3.13 -> 3.10)
set "PY="
set "PY_VER="

if not defined REQ_PY goto :auto_py
echo  Checking requested Python %REQ_PY%...
py -%REQ_PY% -c "import sys" >nul 2>&1
if errorlevel 1 (
  echo  [WARN] Python %REQ_PY% not found via py launcher; auto-selecting a compatible version...
  goto :auto_py
)
set "PY=py -%REQ_PY%"
set "PY_VER=%REQ_PY%"
goto :py_found

:auto_py
for %%V in (3.12 3.11 3.13 3.10) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>&1
    if not errorlevel 1 (
      set "PY=py -%%V"
      set "PY_VER=%%V"
    )
  )
)
if defined PY goto :py_found

python -c "import sys; sys.exit(0 if (3,10)<=sys.version_info[:2]<=(3,13) else 1)" >nul 2>&1
if not errorlevel 1 goto :use_default_python

python -c "import sys; sys.exit(0 if sys.version_info[0]==3 else 1)" >nul 2>&1
if not errorlevel 1 goto :use_default_python

echo.
echo  [ERROR] Python 3.10 - 3.13 was not found on this computer.
echo  1. Open https://www.python.org/downloads/ and install Python 3.12
echo  2. During setup, tick "Add python.exe to PATH"
echo  3. Double-click run.bat again.
echo.
start "" https://www.python.org/downloads/
if not defined QUIET pause
exit /b 1

:use_default_python
set "PY=python"
for /f "delims=" %%V in ('python -c "import sys; print(str(sys.version_info[0])+chr(46)+str(sys.version_info[1]))" 2^>nul') do set "PY_VER=%%V"

:py_found
echo  [OK] Selected Python %PY_VER% [%PY%]

:create_venv
if exist ".venv\Scripts\python.exe" goto :venv_ready
echo  Creating virtual environment with Python %PY_VER%...
%PY% -m venv .venv
if errorlevel 1 (
  echo  [ERROR] Could not create the virtual environment.
  if not defined QUIET pause
  exit /b 1
)

:venv_ready
set "VPY=.venv\Scripts\python.exe"

rem ---- Install or update requirements (only when a requirements file changed)
set "INSTALLED="
set "NEED_CORE="
if defined FORCE_UPDATE set "NEED_CORE=1"
fc /b requirements.txt .venv\requirements.installed >nul 2>&1
if errorlevel 1 set "NEED_CORE=1"
"%VPY%" -c "import flask, numpy, requests, onnxruntime" >nul 2>&1
if errorlevel 1 set "NEED_CORE=1"
if not defined NEED_CORE (
  echo  [OK] Core dependencies up to date.
  goto :check_asr
)
set "INSTALLED=1"
echo  Installing / updating core dependencies...
"%VPY%" -m pip install --upgrade pip setuptools wheel >nul 2>&1
"%VPY%" -m pip install --upgrade -r requirements.txt
if errorlevel 1 (
  echo.
  echo  [ERROR] Installing core requirements failed. Check your internet connection and try again.
  if not defined QUIET pause
  exit /b 1
)
copy /y requirements.txt .venv\requirements.installed >nul

:check_asr
set "NEED_ASR="
if defined FORCE_UPDATE set "NEED_ASR=1"
fc /b requirements-asr.txt .venv\requirements-asr.installed >nul 2>&1
if errorlevel 1 set "NEED_ASR=1"
if not defined NEED_ASR goto :check_video
set "INSTALLED=1"
echo  Installing / updating accurate transcription engine - faster-whisper...
"%VPY%" -m pip install --upgrade -r requirements-asr.txt
if errorlevel 1 (
  echo  [WARN] faster-whisper could not be installed. Transcribing will use the in-browser engine.
) else (
  copy /y requirements-asr.txt .venv\requirements-asr.installed >nul
)

:check_video
set "NEED_VID="
if defined FORCE_UPDATE set "NEED_VID=1"
fc /b requirements-video.txt .venv\requirements-video.installed >nul 2>&1
if errorlevel 1 set "NEED_VID=1"
if not defined NEED_VID goto :check_gpu
set "INSTALLED=1"
echo  Installing / updating YouTube analyzer and media components...
"%VPY%" -m pip install --upgrade -r requirements-video.txt
if errorlevel 1 (
  echo  [WARN] Some video/YouTube components could not be installed.
) else (
  copy /y requirements-video.txt .venv\requirements-video.installed >nul
)

:check_gpu
nvidia-smi >nul 2>&1
if errorlevel 1 goto :check_key
set "NEED_GPU="
if defined FORCE_UPDATE set "NEED_GPU=1"
fc /b requirements-gpu.txt .venv\requirements-gpu.installed >nul 2>&1
if errorlevel 1 set "NEED_GPU=1"
if not defined NEED_GPU goto :check_key
set "INSTALLED=1"
echo  Installing / updating NVIDIA GPU libraries...
"%VPY%" -m pip install --upgrade -r requirements-gpu.txt
if not errorlevel 1 copy /y requirements-gpu.txt .venv\requirements-gpu.installed >nul

:check_key
if exist "fish_key.txt" (
  echo  [OK] Fish Audio API key found in fish_key.txt.
) else (
  echo  [WARN] fish_key.txt not found. Add your Fish Audio API key to fish_key.txt to enable voices.
)

rem ---- AI-app MCP connection (use CALL so .cmd shims return to run.bat)
set "VPYABS=%~dp0.venv\Scripts\python.exe"
set "VPYJ=%VPYABS:\=\\%"
set "MCPJ=%~dp0mcp_server.py"
set "MCPJ=%MCPJ:\=\\%"
> mcp_config.json echo { "mcpServers": { "gramps-voiceover": { "command": "%VPYJ%", "args": ["%MCPJ%"] } } }

if exist ".venv\mcp.registered" goto :check_codex
where claude >nul 2>&1
if errorlevel 1 goto :check_codex
call claude mcp add gramps-voiceover -- "%VPYABS%" "%~dp0mcp_server.py" >nul 2>&1
if not errorlevel 1 echo ok>.venv\mcp.registered

:check_codex
if exist ".venv\codex.registered" goto :run_cleanup
where codex >nul 2>&1
if errorlevel 1 goto :run_cleanup
call codex mcp add gramps-voiceover -- "%VPYABS%" "%~dp0mcp_server.py" >nul 2>&1
if not errorlevel 1 echo ok>.venv\codex.registered

:run_cleanup
if defined INSTALLED (
  echo  Checking for unused packages and leftovers...
  "%VPY%" tools\cleanup.py
)

set "SIG="
for %%F in (requirements*.txt run.bat) do set "SIG=!SIG!%%~zF;"
>".venv\fast.sig" echo !SIG!

:launch
echo.
echo  Gramps Basavanthaia - Fish Audio S3 Pro - is starting.
echo  The website will open in your browser. Keep this window open while using the app.
echo  Tip: run "run.bat /update" to force-upgrade packages, or "run.bat --py 3.11" to switch Python.
echo.
"%VPY%" app.py
echo.
echo  App exited with code %errorlevel%.
if not defined QUIET pause
