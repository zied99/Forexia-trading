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
rem  1. Brancher le compte une premiere fois a la main (page admin > Documentation > 4) :
rem       demarrer-agent.bat --instance compte3 --terminal "C:\...\terminal64.exe"
rem  2. Puis, dans la LISTE DES AGENTS ci-dessous, copier la ligne de compte2 et adapter
rem     (chaque ligne DOIT avoir le --terminal de son propre MT5) :
rem       - le titre de la fenetre ("Agent Forexia compte3"),
rem       - le nom apres --instance (le meme qu'a l'etape 1),
rem       - le chemin de terminal64.exe du MT5 de ce compte,
rem       - ajouter --portable a la fin si ce MT5 est lance en mode portable.
rem  3. Enregistrer (clic droit sur ce fichier > Modifier, puis Fichier > Enregistrer).
rem  Pour retirer un compte : supprimer sa ligne.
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
if exist __pycache__ rmdir /s /q __pycache__

echo Relance des agents...
rem ================================ LISTE DES AGENTS ====================================
rem  Une ligne par compte MT5. Garder les guillemets exactement comme dans les exemples.

rem  Compte 1 (MT5 principal, agent sans --instance). Toujours indiquer son MT5 avec --terminal :
rem  sans lui, l'agent se branche sur le dernier MT5 ouvert, qui peut etre celui d'un autre compte.
start "Agent Forexia" /min cmd /c ""%DIR%demarrer-agent.bat" --terminal "C:\Program Files\MetaTrader 5\terminal64.exe""

rem  Compte 2
start "Agent Forexia compte2" /min cmd /c ""%DIR%demarrer-agent.bat" --instance compte2 --terminal "C:\Program Files\MetaTrader 5-2\terminal64.exe""

rem  Compte 3 (exemple : enlever "rem " au debut et adapter)
rem start "Agent Forexia compte3" /min cmd /c ""%DIR%demarrer-agent.bat" --instance compte3 --terminal "C:\MT5-Compte3\terminal64.exe""
rem ======================================================================================

echo.
echo Termine : agent %OLD% -^> %NEW%, agents relances (fenetres reduites dans la barre des taches).
echo Verifiez la page admin : chaque machine doit afficher "agent %NEW%" en moins d'une minute.
timeout /t 15
exit /b 0

:echec
echo.
echo ECHEC du telechargement ou fichier invalide : rien n'a ete modifie, les agents continuent de tourner.
echo Verifiez la connexion Internet puis relancez ce fichier.
if exist forexia_agent.py.new del forexia_agent.py.new
if exist demarrer-agent.bat.new del demarrer-agent.bat.new
pause
exit /b 1
