@echo off
rem =====================================================================================
rem  Forexia : ajouter un compte MT5 a ce PC (un MT5 = un compte = un agent).
rem  Avant : installer le MT5 du courtier (autre dossier si meme courtier), s'y connecter au
rem  compte en cochant "Enregistrer le mot de passe", activer le trading algorithmique, le
rem  laisser ouvert. Puis double-clic sur ce fichier et suivre les questions.
rem =====================================================================================
cd /d "%~dp0"
set PY=
for %%V in (3.12 3.13 3.11 3.10) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>nul && set "PY=py -%%V"
  )
)
if not defined PY (
  python -c "import sys; sys.exit(0 if (3,9) <= sys.version_info[:2] <= (3,13) else 1)" >nul 2>nul && set "PY=python"
)
if not defined PY (
  echo Aucun Python compatible ^(3.10 a 3.13^) : installez Python 3.12 puis relancez.
  pause
  exit /b 2
)
%PY% -c "import MetaTrader5" >nul 2>nul
if errorlevel 1 %PY% -m pip install --user --upgrade MetaTrader5
%PY% forexia_agent.py --ajouter-compte
echo.
pause
