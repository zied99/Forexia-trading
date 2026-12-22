@echo off
rem =====================================================================================
rem  Forexia : executeur du suiveur (PC de simulation).
rem  Lance le suiveur des FX mis en avant quand la page admin le demande (bouton, programmation)
rem  et cree les alertes de degradation. Relance automatiquement par agent-gardien.ps1.
rem
rem  Premiere fois : double-clic, puis identifiant (ou e-mail) et mot de passe du compte admin Forexia
rem  (le mot de passe n'est pas enregistre, seulement un jeton de session).
rem  "auto" : lance par le chien de garde (pas de question).
rem =====================================================================================
setlocal
title Suiveur Forexia (executeur)
cd /d "%~dp0"
set "AUTO=0"
if /i "%~1"=="auto" set "AUTO=1"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js est introuvable : installez-le depuis https://nodejs.org puis relancez.
  goto :fin
)
if exist "%APPDATA%\Forexia\suiveur.json" goto :lancer
if "%AUTO%"=="1" exit /b 0
echo === Premiere configuration ===
node mcp\suiveur.js --setup
if not exist "%APPDATA%\Forexia\suiveur.json" goto :fin
echo.
:lancer
echo Executeur du suiveur en marche : laissez cette fenetre ouverte (reduite).
node mcp\suiveur.js
:fin
if "%AUTO%"=="0" pause
