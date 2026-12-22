@echo off
rem =====================================================================================
rem  Forexia : (re)lance l'agent Claude Code du PC de simulation, joignable depuis :
rem    - le telephone (application Claude, onglet Code : "Remote Control") ;
rem    - Telegram (votre bot, via le canal Telegram de Claude Code).
rem  Fait la configuration si elle manque : Claude Code, Bun, serveur MCP forexia,
rem  extension Telegram, jeton du bot. Rien n'est refait si c'est deja en place.
rem
rem  A placer dans C:\Forexia-trading (le depot) et lancer par double-clic.
rem  Laisser la fenetre ouverte : fermer la fenetre = l'agent n'est plus joignable.
rem =====================================================================================
setlocal EnableExtensions
title Agent Forexia (telephone + Telegram)
cd /d "%~dp0"
set "REPO=%CD%"
rem  "auto" : lance par le chien de garde (agent-gardien.ps1) : aucune question, pas de pause a la fin
set "AUTO=0"
if /i "%~1"=="auto" set "AUTO=1"
set "TGTRY=0"
set "PLUGIN=telegram@claude-plugins-official"
set "TGDIR=%USERPROFILE%\.claude\channels\telegram"
set "PATH=%USERPROFILE%\.bun\bin;%APPDATA%\npm;%PATH%"

echo.
echo === Agent Forexia : verification de la configuration ===
echo Dossier : %REPO%
echo.

rem ---- 1. depot a jour (sans risque : abandonne s'il y a des modifications locales) ----
where git >nul 2>&1 && (
  echo [1/6] Mise a jour du depot...
  git pull --ff-only >nul 2>&1 && echo       depot a jour. || echo       depot non mis a jour ^(modifications locales ?^) : on continue.
)

rem ---- 2. Claude Code ----
where claude >nul 2>&1
if errorlevel 1 (
  echo [2/6] Claude Code absent : installation...
  where npm >nul 2>&1 || (echo   ERREUR : Node.js n'est pas installe. Installez-le depuis https://nodejs.org puis relancez. & goto :fin)
  call npm install -g @anthropic-ai/claude-code
  where claude >nul 2>&1 || (echo   ERREUR : installation de Claude Code impossible. & goto :fin)
) else (
  echo [2/6] Claude Code : present.
)

rem ---- 3. Bun (necessaire a l'extension Telegram) ----
where bun >nul 2>&1
if errorlevel 1 (
  echo [3/6] Bun absent : installation...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm bun.sh/install.ps1 | iex"
  where bun >nul 2>&1 || (echo   ERREUR : Bun introuvable apres installation. Fermez cette fenetre et relancez le fichier. & goto :fin)
) else (
  echo [3/6] Bun : present.
)

rem ---- 4. serveur MCP forexia (outils de l'agent) ----
call claude mcp get forexia >nul 2>&1
if errorlevel 1 (
  echo [4/6] Serveur MCP forexia absent : ajout...
  call claude mcp add --scope user forexia -- node "%REPO%\mcp\forexia-mcp.js"
) else (
  echo [4/6] Serveur MCP forexia : present.
)

rem ---- 4b. transcription des messages vocaux (Whisper local, pour parler a l'agent) ----
set "PYEXE="
where python >nul 2>&1 && set "PYEXE=python"
if not defined PYEXE where py >nul 2>&1 && set "PYEXE=py"
if not defined PYEXE (
  echo [4b] Python absent : les messages vocaux ne seront pas compris ^(installez Python depuis python.org^).
) else (
  %PYEXE% -c "import faster_whisper" >nul 2>&1
  if errorlevel 1 (
    echo [4b] Transcription des vocaux absente : installation de faster-whisper ^(une fois, quelques minutes^)...
    %PYEXE% -m pip install --quiet faster-whisper
    %PYEXE% -c "import faster_whisper" >nul 2>&1 && echo       vocaux : prets ^(le modele se telecharge au premier vocal, ~460 Mo^). || echo       ERREUR : installation de faster-whisper impossible : les vocaux ne seront pas compris.
  ) else (
    echo [4b] Transcription des vocaux : presente.
  )
)

rem ---- 5. extension Telegram + jeton du bot ----
call :hasplugin
if "%HASTG%"=="0" (
  echo [5/6] Extension Telegram absente : installation...
  call claude plugin marketplace add anthropics/claude-plugins-official >nul 2>&1
  call claude plugin install %PLUGIN%
  call :hasplugin
)
if "%HASTG%"=="0" (
  echo   L'installation automatique n'a pas marche. A faire une fois a la main :
  echo     tapez  claude  puis dans Claude :  /plugin install %PLUGIN%
  echo     puis   /exit   et relancez ce fichier.
  goto :fin
) else (
  echo [5/6] Extension Telegram : presente.
)
rem ---- jeton du bot : present, non vide et accepte par Telegram ----
set "TGTOKEN="
if exist "%TGDIR%\.env" for /f "usebackq tokens=1,* delims==" %%A in ("%TGDIR%\.env") do if /i "%%A"=="TELEGRAM_BOT_TOKEN" set "TGTOKEN=%%B"
:checktoken
if "%TGTOKEN%"=="" goto asktoken
set "TGOK=0"
powershell -NoProfile -Command "try { if ((Invoke-RestMethod -TimeoutSec 15 ('https://api.telegram.org/bot' + $env:TGTOKEN.Trim() + '/getMe')).ok) { exit 0 } } catch {} ; exit 1" >nul 2>&1 && set "TGOK=1"
if "%TGOK%"=="1" (
  echo       Jeton du bot : valide.
  goto tokenok
)
echo.
echo   Le jeton enregistre est refuse par Telegram ^(faux, revoque, ou internet coupe^).
:asktoken
rem  lancement automatique : jeton refuse (souvent internet pas encore pret) = nouvel essai, jamais de question
if "%AUTO%"=="1" if not "%TGTOKEN%"=="" if %TGTRY% LSS 10 (
  set /a TGTRY+=1
  echo   Nouvel essai dans 60 s...
  timeout /t 60 /nobreak >nul
  goto checktoken
)
if "%AUTO%"=="1" (
  echo   Lancement automatique : l'agent demarre sans verifier le jeton.
  goto tokenok
)
echo.
echo   Jeton du bot Telegram a saisir.
echo   Dans Telegram : @BotFather, /mybots, votre bot, "API Token" : touchez le jeton pour le copier.
set "TGTOKEN="
set /p "TGTOKEN=  Collez le jeton du bot puis Entree (rien = continuer sans Telegram) : "
if "%TGTOKEN%"=="" (
  echo   Pas de jeton : l'agent demarre sans Telegram.
  goto tokenok
)
set "TGTOKEN=%TGTOKEN: =%"
if not exist "%TGDIR%" mkdir "%TGDIR%"
> "%TGDIR%\.env" echo TELEGRAM_BOT_TOKEN=%TGTOKEN%
echo   Jeton enregistre dans %TGDIR%\.env
goto checktoken
:tokenok

rem ---- 6. lancement ----
echo.
echo [6/6] Lancement de l'agent...
echo   - Telephone : application Claude, onglet Code, session "Forexia simulation".
echo   - Telegram  : ecrivez a votre bot. S'il repond par un code d'appairage, tapez dans
echo                 cette fenetre :  /telegram:access pair CODE   puis  /telegram:access policy allowlist
echo   - Si le telephone ne voit pas la session : tapez  /remote-control Forexia simulation
echo   Laissez cette fenetre ouverte.
echo.
rem  --chrome : Claude in Chrome (extension a installer dans Chrome et a connecter au compte Claude)
call claude --chrome --channels plugin:%PLUGIN% --remote-control "Forexia simulation"
echo.
echo L'agent s'est arrete.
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
