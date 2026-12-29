@echo off
rem =====================================================================================
rem  Forexia : installe le GARDIEN de ce PC (surveillance + reparations sans risque + Telegram).
rem  A placer dans C:\ForexiaAgent (a cote de forexia_agent.py) et lancer par double-clic, UNE fois.
rem  Il demande : le compte admin Forexia (une seule fois), le nom du PC, puis le bot Telegram (facultatif).
rem  Ensuite le gardien tourne sans fenetre et redemarre tout seul (tache planifiee toutes les 5 minutes).
rem  Journal : %APPDATA%\Forexia\gardien.log      Reconfigurer Telegram : relancer ce fichier.
rem =====================================================================================
setlocal
cd /d "%~dp0"
set "BASE=https://raw.githubusercontent.com/zied99/Forexia-trading/ccr-c3454898-ixmbff/bridge"

set PY=
for %%V in (3.12 3.13 3.11 3.10 3) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>nul && set "PY=py -%%V"
  )
)
if not defined PY python -c "import sys" >nul 2>nul && set "PY=python"
if not defined PY (
  echo Python introuvable. Installez Python 3.12 ^(py install 3.12^) puis relancez ce fichier.
  pause
  exit /b 2
)

rem  certificats du magasin Windows (antivirus ou reseau qui inspecte le HTTPS)
%PY% -c "import truststore" >nul 2>nul || %PY% -m pip install --user --quiet truststore

rem  toujours la derniere version du gardien (en cas d'echec, on garde celle qui est la)
curl.exe -fsSL -o forexia_gardien.py.new "%BASE%/forexia_gardien.py" && %PY% -m py_compile forexia_gardien.py.new && move /y forexia_gardien.py.new forexia_gardien.py >nul
if exist forexia_gardien.py.new del forexia_gardien.py.new
if not exist forexia_gardien.py (
  echo ECHEC du telechargement du gardien : verifiez Internet puis relancez.
  pause
  exit /b 2
)

if exist "%APPDATA%\Forexia\gardien.json" (
  echo Le gardien est deja relie au compte admin.
  choice /c ON /m "Reconfigurer Telegram"
  if not errorlevel 2 %PY% forexia_gardien.py --telegram
) else (
  %PY% forexia_gardien.py --setup --installer
  if errorlevel 1 (
    echo.
    echo Installation interrompue ^(message ci-dessus^). Corrigez puis relancez ce fichier.
    pause
    exit /b 2
  )
)
%PY% forexia_gardien.py --installer
if errorlevel 1 (
  pause
  exit /b 2
)

echo.
echo Arret de l'ancien gardien eventuel puis demarrage...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*forexia_gardien.py*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 2 /nobreak >nul
schtasks /Run /TN "Forexia - gardien du PC" >nul
echo.
echo Gardien en marche. Verification : page admin, onglet Cluster (le PC apparait en moins d'une minute),
echo ou sur Telegram : /etat
echo.
echo ETAPE SUIVANTE : double-clic sur agent-trading.bat pour installer l'agent Claude a qui parler sur Telegram.
echo.
echo CONSEIL apres une coupure de courant : regler le BIOS sur "Restore on AC power loss = Power On"
echo et l'ouverture de session automatique de Windows (netplwiz), pour que tout redemarre seul.
pause
