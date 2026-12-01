# Laptop C (Backend Python + Panel web): conecta backend a A (1883) y B (3307),
# y sirve el panel web (puerto 8086) configurado hacia el WebSocket de A (8084).
param()

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$composeFile = Join-Path $PSScriptRoot 'docker-compose.c.yml'
$envFile = Join-Path $PSScriptRoot '.env.c'

if (-not (Test-Path -LiteralPath $envFile)) {
    throw "Falta $envFile. Copia deploy/lan/.env.c.example a deploy/lan/.env.c y completa IP_A, IP_B y credenciales."
}

$envMap = @{}
Get-Content -LiteralPath $envFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
        $p = $line.Split('=', 2)
        $envMap[$p[0].Trim()] = $p[1].Trim()
    }
}

foreach ($req in @('BROKER_HOST', 'BROKER_PORT', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'MQTT_PASS_NODES', 'MQTT_PASS_BACKEND', 'PANEL_BROKER_WS_URL')) {
    $v = $envMap[$req]
    if (-not $v -or $v -match 'IP_A|IP_B|CAMBIAR_POR_') {
        throw "Valor faltante o con marcador en $envFile para $req."
    }
}

if ($envMap['PANEL_BROKER_WS_URL'] -notmatch '^wss?://') {
    throw "PANEL_BROKER_WS_URL debe empezar por ws:// o wss:// (actual: $($envMap['PANEL_BROKER_WS_URL']))."
}
if ($envMap['PANEL_BROKER_WS_URL'] -match '^wss?://(localhost|127\.0\.0\.1)(:|/|$)') {
    throw "En modo LAN, PANEL_BROKER_WS_URL debe apuntar a la IP de Laptop A (ws://<IP_A>:8084/mqtt), no a localhost."
}

Push-Location $repoRoot
try {
    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop no esta disponible.' }

    Write-Host "Verificando conectividad TCP desde C hacia EMQX de A ($($envMap['BROKER_HOST']):$($envMap['BROKER_PORT']))..." -ForegroundColor Yellow
    $tcpA = (Test-NetConnection -ComputerName $envMap['BROKER_HOST'] -Port ([int]$envMap['BROKER_PORT']) -WarningAction SilentlyContinue).TcpTestSucceeded
    if (-not $tcpA) { throw "No hay conectividad TCP hacia EMQX de A ($($envMap['BROKER_HOST']):$($envMap['BROKER_PORT']))." }
    Write-Host "  [OK] EMQX de A accesible." -ForegroundColor Green

    Write-Host "Verificando conectividad TCP desde C hacia MySQL de B ($($envMap['DB_HOST']):$($envMap['DB_PORT']))..." -ForegroundColor Yellow
    $tcpB = (Test-NetConnection -ComputerName $envMap['DB_HOST'] -Port ([int]$envMap['DB_PORT']) -WarningAction SilentlyContinue).TcpTestSucceeded
    if (-not $tcpB) { throw "No hay conectividad TCP hacia MySQL de B ($($envMap['DB_HOST']):$($envMap['DB_PORT']))." }
    Write-Host "  [OK] MySQL de B accesible." -ForegroundColor Green

    & docker compose -f $composeFile --env-file $envFile up -d --build --force-recreate
    if ($LASTEXITCODE -ne 0) { throw 'Fallo al iniciar backend y panel en Laptop C.' }

    & docker compose -f $composeFile --env-file $envFile ps
    Write-Host "`nLaptop C lista:" -ForegroundColor Green
    Write-Host "  Panel web HTTP : http://localhost:8086 (o http://<IP_C>:8086 en la LAN)"
    Write-Host "  Broker WS panel: $($envMap['PANEL_BROKER_WS_URL'])"
    Write-Host "  Revisa logs    : docker compose -f deploy/lan/docker-compose.c.yml --env-file deploy/lan/.env.c logs --tail 30 virtual_nodes"
} finally {
    Pop-Location
}
