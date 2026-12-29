@echo off
rem =====================================================================================
rem  Forexia : met a jour l'agent (forexia_agent.py, demarrer-agent.bat) puis relance
rem  TOUS les agents de ce PC (un par compte MT5).
rem
rem  A placer dans C:\ForexiaAgent (a cote de forexia_agent.py) et lancer par double-clic.
rem  Peut aussi servir au demarrage de Windows : mettre un raccourci de ce fichier dans
rem  shell:startup (Windows + R) et SUPPRIMER les fichiers "Forexia agent*.bat" de ce
rem  dossier, sinon les agents seraient lances deux fois.
rem
rem  ---- AJOUTER UN NOUVEAU COMPTE ----
rem  Double-clic sur ajouter-compte.bat (rien a modifier ici) : ce fichier relance tout seul
rem  TOUS les agents du PC (un par fichier %APPDATA%\Forexia\agent*.json).
rem =====================================================================================
setlocal
cd /d "%~dp0"
set "DIR=%~dp0"
set "BASE=https://raw.githubusercontent.com/zied99/Forexia-trading/ccr-c3454898-ixmbff/bridge"

echo.
echo === Mise a jour de l'agent Forexia ===
for /f "tokens=3 delims= " %%v in ('findstr /b "VERSION" forexia_agent.py 2^>nul') do set "OLD=%%~v"
echo Version installee : %OLD%

curl.exe -fsSL -o forexia_agent.py.new "%BASE%/forexia_agent.py"
if errorlevel 1 goto :echec
curl.exe -fsSL -o demarrer-agent.bat.new "%BASE%/demarrer-agent.bat"
if errorlevel 1 goto :echec
curl.exe -fsSL -o ajouter-compte.bat.new "%BASE%/ajouter-compte.bat"
if errorlevel 1 goto :echec
rem  gardien du PC (facultatif : un echec ici ne bloque pas la mise a jour des agents)
curl.exe -fsSL -o forexia_gardien.py.new "%BASE%/forexia_gardien.py" 2>nul
curl.exe -fsSL -o installer-gardien.bat.new "%BASE%/installer-gardien.bat" 2>nul
curl.exe -fsSL -o gardien_mcp.py.new "%BASE%/gardien_mcp.py" 2>nul
curl.exe -fsSL -o agent-trading.bat.new "%BASE%/agent-trading.bat" 2>nul

rem verifie que le fichier telecharge est un programme Python valide
set "PY=python"
where py >nul 2>nul && py -3.12 -c "import sys" >nul 2>nul && set "PY=py -3.12"
%PY% -m py_compile forexia_agent.py.new
if errorlevel 1 goto :echec
for /f "tokens=3 delims= " %%v in ('findstr /b "VERSION" forexia_agent.py.new') do set "NEW=%%~v"
echo Version telechargee : %NEW%

echo.
echo Arret des agents en cours...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.ProcessId -ne $PID) -and (($_.CommandLine -like '*demarrer-agent.bat*') -or ($_.CommandLine -like '*forexia_agent.py*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 3 /nobreak >nul

move /y forexia_agent.py.new forexia_agent.py >nul
move /y demarrer-agent.bat.new demarrer-agent.bat >nul
move /y ajouter-compte.bat.new ajouter-compte.bat >nul
if exist __pycache__ rmdir /s /q __pycache__
if exist installer-gardien.bat.new move /y installer-gardien.bat.new installer-gardien.bat >nul
if exist agent-trading.bat.new move /y agent-trading.bat.new agent-trading.bat >nul
%PY% -c "import truststore" >nul 2>nul || %PY% -m pip install --user --quiet truststore >nul 2>nul
if exist gardien_mcp.py.new (
  %PY% -m py_compile gardien_mcp.py.new >nul 2>nul && move /y gardien_mcp.py.new gardien_mcp.py >nul
  if exist gardien_mcp.py.new del gardien_mcp.py.new
)
if exist forexia_gardien.py.new (
  %PY% -m py_compile forexia_gardien.py.new >nul 2>nul && move /y forexia_gardien.py.new forexia_gardien.py >nul
  if exist forexia_gardien.py.new del forexia_gardien.py.new
)

echo Relance des agents...
rem  Un agent par configuration trouvee : agent.json = agent principal, agent-NOM.json = --instance NOM
rem  (le MT5 de chaque agent est enregistre dans sa configuration).
set N=0
setlocal enabledelayedexpansion
for %%f in ("%APPDATA%\Forexia\agent*.json") do (
  set "n=%%~nf"
  if /i "!n!"=="agent" (
    start "Agent Forexia" /min cmd /c ""%DIR%demarrer-agent.bat""
    set /a N+=1
  ) else if /i "!n:~0,6!"=="agent-" (
    set "i=!n:~6!"
    start "Agent Forexia !i!" /min cmd /c ""%DIR%demarrer-agent.bat" --instance !i!"
    set /a N+=1
  )
)
echo !N! agent^(s^) relance^(s^).
endlocal
if exist "%APPDATA%\Forexia\gardien.json" (
  echo Relance du gardien du PC...
  powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.ProcessId -ne $PID) -and ($_.CommandLine -like '*forexia_gardien.py*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  schtasks /Run /TN "Forexia - gardien du PC" >nul 2>nul
)

echo.
echo Termine : agent %OLD% -^> %NEW%, agents relances (fenetres reduites dans la barre des taches).
echo Verifiez la page admin : chaque machine doit afficher "agent %NEW%" en moins d'une minute.
if exist mettre-a-jour-agents.bat.lock del mettre-a-jour-agents.bat.lock
timeout /t 15
exit /b 0

:echec
echo.
echo ECHEC du telechargement ou fichier invalide : rien n'a ete modifie, les agents continuent de tourner.
echo Verifiez la connexion Internet puis relancez ce fichier.
if exist forexia_agent.py.new del forexia_agent.py.new
if exist demarrer-agent.bat.new del demarrer-agent.bat.new
if exist ajouter-compte.bat.new del ajouter-compte.bat.new
if exist mettre-a-jour-agents.bat.lock del mettre-a-jour-agents.bat.lock
if /i "%~1"=="/auto" exit /b 1
pause
exit /b 1
