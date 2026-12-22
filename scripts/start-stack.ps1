$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot

foreach ($name in @("PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PG_LOCAL_PASSWORD", "TESTMESH_CHECKPOINT_SCHEMA", "TESTMESH_BUSINESS_SCHEMA", "TESTMESH_SESSION_SECRET")) {
  if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name, "Process"))) {
    $value = [Environment]::GetEnvironmentVariable($name, "User")
    if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($name, "Machine") }
    if (-not [string]::IsNullOrWhiteSpace($value)) { [Environment]::SetEnvironmentVariable($name, $value, "Process") }
  }
}

function Test-LocalService([string]$Url) {
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 3 | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Start-HiddenService([string]$ScriptPath) {
  Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -ArgumentList @(
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-File", $ScriptPath
  ) | Out-Null
}

function Test-TcpPort([string]$HostName, [int]$Port) {
  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $task = $client.ConnectAsync($HostName, $Port)
    return $task.Wait(2000) -and $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

$pgHost = if ($env:PGHOST) { $env:PGHOST } else { "127.0.0.1" }
$pgPort = if ($env:PGPORT) { [int]$env:PGPORT } else { 5432 }
if (-not (Test-TcpPort $pgHost $pgPort) -and $pgHost -in @("127.0.0.1", "localhost")) {
  $postgresService = Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "postgresql*" } | Select-Object -First 1
  if ($postgresService -and $postgresService.Status -ne "Running") {
    try { Start-Service -Name $postgresService.Name -ErrorAction Stop } catch { Write-Warning "PostgreSQL Windows service could not be started automatically: $($_.Exception.Message)" }
  }
}
if (-not (Test-TcpPort $pgHost $pgPort)) {
  throw "PostgreSQL is unavailable at ${pgHost}:${pgPort}. TestMesh startup stopped before the web service was launched."
}

if (-not (Test-LocalService "http://127.0.0.1:5001/health")) {
  Start-HiddenService (Join-Path $projectRoot "scripts\start-docling.ps1")
}
if (-not (Test-LocalService "http://127.0.0.1:6006/healthz")) {
  Start-HiddenService (Join-Path $projectRoot "scripts\start-phoenix.ps1")
}
if (-not (Test-LocalService "http://127.0.0.1:6333/healthz")) {
  Start-HiddenService (Join-Path $projectRoot "scripts\start-qdrant.ps1")
}

$deadline = (Get-Date).AddMinutes(3)
while ((Get-Date) -lt $deadline) {
  if ((Test-LocalService "http://127.0.0.1:5001/health") -and (Test-LocalService "http://127.0.0.1:6006/healthz") -and (Test-LocalService "http://127.0.0.1:6333/healthz")) {
    break
  }
  Start-Sleep -Seconds 2
}
if (-not (Test-LocalService "http://127.0.0.1:5001/health")) {
  throw "Docling did not become ready at http://127.0.0.1:5001."
}
if (-not (Test-LocalService "http://127.0.0.1:6006/healthz")) {
  throw "Phoenix did not become ready at http://127.0.0.1:6006."
}
if (-not (Test-LocalService "http://127.0.0.1:6333/healthz")) {
  throw "Qdrant did not become ready at http://127.0.0.1:6333."
}


$dependencyStatus = @(
  [pscustomobject]@{ Service = "PostgreSQL"; Required = $true; Ready = (Test-TcpPort $pgHost $pgPort); Endpoint = "${pgHost}:${pgPort}" },
  [pscustomobject]@{ Service = "Docling"; Required = $true; Ready = (Test-LocalService "http://127.0.0.1:5001/health"); Endpoint = "http://127.0.0.1:5001" },
  [pscustomobject]@{ Service = "Phoenix"; Required = $true; Ready = (Test-LocalService "http://127.0.0.1:6006/healthz"); Endpoint = "http://127.0.0.1:6006" },
  [pscustomobject]@{ Service = "Qdrant"; Required = $true; Ready = (Test-LocalService "http://127.0.0.1:6333/healthz"); Endpoint = "http://127.0.0.1:6333" }
)
$dependencyStatus | Format-Table -AutoSize

if (-not $env:PORT) { $env:PORT = "3011" }
if (Test-LocalService "http://127.0.0.1:$($env:PORT)/api/health") {
  Write-Host "TestMesh is already ready at http://127.0.0.1:$($env:PORT)/"
} else {
  & (Join-Path $projectRoot "scripts\start.ps1")
}
