@echo off
rem =====================================================================================
rem  Forexia : (re)lance l'AGENT CLAUDE du PC de trading, joignable depuis :
rem    - Telegram (le bot du gardien : vous lui parlez normalement, il enquete et vous repond) ;
rem    - le telephone (application Claude, onglet Code : session "Forexia trading").
rem  Fait la configuration si elle manque : Node.js, Git, Claude Code, Bun, extension Telegram,
rem  outils du gardien (gardien_mcp.py), consignes de l'agent. Rien n'est refait si c'est deja en place.
rem
rem  A placer dans C:\ForexiaAgent (a cote de forexia_gardien.py) et lancer par double-clic.
rem  Le gardien le relance tout seul s'il s'arrete (apres le premier lancement reussi).
rem =====================================================================================
setlocal EnableExtensions
title Agent Claude Forexia (PC de trading)
cd /d "%~dp0"
set "DIR=%CD%"
set "WS=%DIR%\agent-trading"
set "BASE=https://raw.githubusercontent.com/zied99/Forexia-trading/ccr-c3454898-ixmbff/bridge"
set "AUTO=0"
if /i "%~1"=="auto" set "AUTO=1"
set "PLUGIN=telegram@claude-plugins-official"
set "TGDIR=%USERPROFILE%\.claude\channels\telegram"
set "PATH=%USERPROFILE%\.bun\bin;%APPDATA%\npm;%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd;%PATH%"

echo.
echo === Agent Claude du PC de trading : verification ===
echo.

rem ---- 1. outils et consignes de l'agent (toujours a jour ; en cas d'echec on garde l'existant) ----
if not exist "%WS%\.claude" mkdir "%WS%\.claude"
curl.exe -fsSL -o gardien_mcp.py.new "%BASE%/gardien_mcp.py" && move /y gardien_mcp.py.new gardien_mcp.py >nul
curl.exe -fsSL -o "%WS%\CLAUDE.md.new" "%BASE%/agent-trading/CLAUDE.md" && move /y "%WS%\CLAUDE.md.new" "%WS%\CLAUDE.md" >nul
curl.exe -fsSL -o "%WS%\.claude\settings.json.new" "%BASE%/agent-trading/settings.json" && move /y "%WS%\.claude\settings.json.new" "%WS%\.claude\settings.json" >nul
if not exist gardien_mcp.py (echo   ERREUR : gardien_mcp.py introuvable ^(Internet ?^). & goto :fin)
if not exist forexia_gardien.py (echo   ERREUR : installez d'abord le gardien ^(installer-gardien.bat^). & goto :fin)
echo [1/6] Outils et consignes de l'agent : a jour.

rem ---- 2. Python (outils du gardien) ----
set PY=
for %%V in (3.12 3.13 3.11 3.10 3) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>nul && set "PY=%%V"
  )
)
if not defined PY (echo   ERREUR : Python introuvable ^(py install 3.12^). & goto :fin)
py -%PY% -c "import truststore" >nul 2>nul || py -%PY% -m pip install --user --quiet truststore
powershell -NoProfile -Command "$j = @{ mcpServers = @{ gardien = @{ command = 'py'; args = @('-%PY%', (Join-Path '%DIR%' 'gardien_mcp.py')) } } } | ConvertTo-Json -Depth 5; [IO.File]::WriteAllText((Join-Path '%WS%' '.mcp.json'), $j)"
echo [2/6] Python %PY% : outils du gardien branches.

rem ---- 3. Node.js, Git, Claude Code ----
where npm >nul 2>&1 || (
  echo [3/6] Node.js absent : installation...
  winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
)
where git >nul 2>&1 || (
  echo [3/6] Git absent ^(necessaire a Claude Code sous Windows^) : installation...
  winget install --id Git.Git -e --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%ProgramFiles%\Git\cmd;%PATH%"
)
where claude >nul 2>&1
if errorlevel 1 (
  echo [3/6] Claude Code absent : installation...
  where npm >nul 2>&1 || (echo   ERREUR : Node.js toujours introuvable. Fermez cette fenetre et relancez le fichier. & goto :fin)
  call npm install -g @anthropic-ai/claude-code
  where claude >nul 2>&1 || (echo   ERREUR : installation de Claude Code impossible. & goto :fin)
) else (
  echo [3/6] Claude Code : present.
)

rem ---- 4. Bun (necessaire a l'extension Telegram) ----
where bun >nul 2>&1
if errorlevel 1 (
  echo [4/6] Bun absent : installation...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm bun.sh/install.ps1 | iex"
  where bun >nul 2>&1 || (echo   ERREUR : Bun introuvable apres installation. Fermez cette fenetre et relancez le fichier. & goto :fin)
) else (
  echo [4/6] Bun : present.
)

rem ---- 5. extension Telegram + jeton du bot (celui du gardien : le gardien n'envoie alors plus que ses alertes) ----
call :hasplugin
if "%HASTG%"=="0" (
  echo [5/6] Extension Telegram absente : installation...
  call claude plugin marketplace add anthropics/claude-plugins-official >nul 2>&1
  call claude plugin install %PLUGIN%
  call :hasplugin
)
if "%HASTG%"=="0" (
  echo   L'installation automatique n'a pas marche. A faire une fois a la main :
  echo     tapez  claude  puis dans Claude :  /plugin install %PLUGIN%   puis  /exit  et relancez ce fichier.
  goto :fin
)
if not exist "%TGDIR%\.env" (
  if not exist "%TGDIR%" mkdir "%TGDIR%"
  py -%PY% -c "import json,os,sys; c=json.load(open(os.path.join(os.environ['APPDATA'],'Forexia','gardien.json'),encoding='utf-8')); t=(c.get('telegram') or {}).get('token'); sys.exit(0 if t and open(sys.argv[1],'w').write('TELEGRAM_BOT_TOKEN='+t+'\n') else 1)" "%TGDIR%\.env" 2>nul
  if errorlevel 1 (
    if exist "%TGDIR%\.env" del "%TGDIR%\.env"
    echo   Pas de bot dans la configuration du gardien : relancez installer-gardien.bat ^(partie Telegram^) puis ce fichier.
    goto :fin
  )
  echo   Jeton du bot du gardien repris pour l'agent Claude.
)
echo [5/6] Extension Telegram : prete.

rem ---- 6. le gardien surveille et relance l'agent ; lancement ----
py -%PY% -c "import json,os; p=os.path.join(os.environ['APPDATA'],'Forexia'); os.makedirs(p,exist_ok=True); json.dump({'bat': r'%~f0', 'workspace': r'%WS%'}, open(os.path.join(p,'agent-claude.json'),'w'))"
echo [6/6] Lancement de l'agent...
echo   - Telegram : ecrivez au bot du gardien. La PREMIERE fois il repond par un code d'appairage :
echo                tapez dans cette fenetre   /telegram:access pair CODE   puis   /telegram:access policy allowlist
echo   - Telephone : application Claude, onglet Code, session "Forexia trading".
echo   - Premiere fois aussi : connexion au compte Claude et "faire confiance a ce dossier" ^(repondre oui^).
echo   Laissez cette fenetre ouverte ^(reduite^).
echo.
cd /d "%WS%"
call claude --channels plugin:%PLUGIN% --remote-control "Forexia trading"
echo.
echo L'agent s'est arrete ^(le gardien le relancera^).
goto :fin

:hasplugin
set "HASTG=0"
call claude plugin list 2>nul | findstr /i "telegram" >nul && set "HASTG=1"
if "%HASTG%"=="0" dir /s /b /ad "%USERPROFILE%\.claude\plugins" 2>nul | findstr /i "telegram" >nul && set "HASTG=1"
exit /b

:fin
echo.
if "%AUTO%"=="1" (
  endlocal
  exit /b
)
pause
endlocal
