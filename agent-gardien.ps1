# =====================================================================================
#  Forexia : chien de garde du PC de simulation.
#  Lance par la tache planifiee "Forexia - gardien de l'agent" (a l'ouverture de session,
#  puis toutes les 5 minutes). Relance ce qui manque :
#    - la passerelle MT5 (bridge\forexia_bridge.py) ;
#    - l'agent Claude Code Telegram (agent-telegram.bat auto) ;
#    - l'executeur du suiveur (demarrer-suiveur.bat auto), s'il a ete configure.
#  Pour le mettre en pause (ex. fermer l'agent volontairement) : creer le fichier
#    %USERPROFILE%\.forexia-gardien-pause    (le supprimer pour reprendre).
#  Journal : %USERPROFILE%\.forexia-mcp\gardien.log
# =====================================================================================
$ErrorActionPreference = 'SilentlyContinue'
$repo = $PSScriptRoot
$logDir = Join-Path $env:USERPROFILE '.forexia-mcp'
$log = Join-Path $logDir 'gardien.log'
function Write-GardienLog([string]$m) {
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force $logDir | Out-Null }
  Add-Content -Path $log -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $m)
}

if (Test-Path (Join-Path $env:USERPROFILE '.forexia-gardien-pause')) { exit 0 }

$procs = @(Get-CimInstance Win32_Process)

# ---- passerelle MT5 ----
$bridge = $procs | Where-Object { $_.CommandLine -match 'forexia_bridge\.py' }
if (-not $bridge) {
  $env:PYTHONUTF8 = '1'
  $env:PYTHONIOENCODING = 'utf-8'
  Start-Process py -ArgumentList '-3 forexia_bridge.py' -WorkingDirectory (Join-Path $repo 'bridge') -WindowStyle Minimized
  Write-GardienLog 'passerelle MT5 absente : relancee'
}

# ---- executeur du suiveur (mcp\suiveur.js), seulement s'il a ete configure (demarrer-suiveur.bat) ----
if (Test-Path (Join-Path $env:APPDATA 'Forexia\suiveur.json')) {
  $suiv = $procs | Where-Object { $_.CommandLine -match 'suiveur\.js' }
  if (-not $suiv) {
    Start-Process cmd.exe -ArgumentList ('/c ""' + (Join-Path $repo 'demarrer-suiveur.bat') + '" auto"') -WorkingDirectory $repo -WindowStyle Minimized
    Write-GardienLog 'executeur du suiveur absent : relance'
  }
}

# ---- agent Telegram (claude --channels ... telegram, ou agent-telegram.bat en cours de demarrage) ----
$agent = $procs | Where-Object {
  ($_.CommandLine -match 'claude' -and $_.CommandLine -match '--channels' -and $_.CommandLine -match 'telegram') -or
  ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'agent-telegram\.bat')
}
if (-not $agent) {
  $bat = Join-Path $repo 'agent-telegram.bat'
  Start-Process cmd.exe -ArgumentList ('/c ""' + $bat + '" auto"') -WorkingDirectory $repo
  Write-GardienLog 'agent Telegram absent : relance'
}
