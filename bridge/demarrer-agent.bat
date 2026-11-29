@echo off
rem Agent Forexia : relie le MetaTrader 5 de ce PC a la page admin (lecture seule). Laisser cette fenetre ouverte.
cd /d "%~dp0"

rem Le module MetaTrader5 n'existe que pour Python 3.9 a 3.13 : on cherche une de ces versions.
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
  echo.
  echo Aucun Python compatible trouve. Le module MetaTrader5 existe pour Python 3.9 a 3.13, pas pour les versions plus recentes.
  echo Installez Python 3.12 ^(il peut cohabiter avec votre version actuelle^) :
  echo   - dans une invite de commandes : py install 3.12
  echo   - ou https://www.python.org/downloads/windows/ : "Windows installer (64-bit)" de Python 3.12, cochez "Add python.exe to PATH"
  echo Puis relancez demarrer-agent.bat.
  echo.
  pause
  exit /b 2
)
echo Python utilise : %PY%

%PY% -c "import MetaTrader5" >nul 2>nul
if errorlevel 1 (
  echo Installation du module MetaTrader5...
  %PY% -m pip install --user --upgrade MetaTrader5
  %PY% -c "import MetaTrader5" >nul 2>nul
  if errorlevel 1 (
    echo.
    echo Le module MetaTrader5 n'a pas pu etre installe ^(voir le message ci-dessus^). Verifiez la connexion Internet puis relancez.
    pause
    exit /b 2
  )
)

:boucle
%PY% forexia_agent.py %*
if errorlevel 2 (
  echo.
  echo L'agent a besoin d'une correction ^(message ci-dessus^). Corrigez puis relancez demarrer-agent.bat.
  pause
  exit /b 2
)
if errorlevel 1 (
  echo.
  echo L'agent s'est arrete. Nouvelle tentative dans 60 secondes ^(fermez la fenetre pour annuler^).
  timeout /t 60 >nul
  goto boucle
)
pause
