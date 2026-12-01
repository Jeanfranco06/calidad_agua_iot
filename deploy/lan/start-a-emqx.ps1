# Laptop A (EMQX): inicia solo EMQX y lo enlaza al MySQL publicado en Laptop B (IP_B:3307).
param()

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$composeFile = Join-Path $PSScriptRoot 'docker-compose.a.yml'
$envFile = Join-Path $PSScriptRoot '.env.a'

if (-not (Test-Path -LiteralPath $envFile)) {
    throw "Falta $envFile. Copia deploy/lan/.env.a.example a deploy/lan/.env.a y completa IP_B y EMQX_RO_DB_PASS."
}

$envMap = @{}
Get-Content -LiteralPath $envFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
        $p = $line.Split('=', 2)
        $envMap[$p[0].Trim()] = $p[1].Trim()
    }
}

foreach ($req in @('DB_HOST', 'DB_PORT', 'DB_NAME', 'EMQX_RO_DB_USER', 'EMQX_RO_DB_PASS')) {
    $v = $envMap[$req]
    if (-not $v -or $v -match '^(IP_B|CAMBIAR_POR_)') {
        throw "Valor faltante o de plantilla en $envFile para $req."
    }
}

Push-Location $repoRoot
try {
    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop no esta disponible.' }

    Write-Host "Verificando conectividad TCP desde Laptop A hacia MySQL de B ($($envMap['DB_HOST']):$($envMap['DB_PORT']))..." -ForegroundColor Yellow
    $tcpOk = (Test-NetConnection -ComputerName $envMap['DB_HOST'] -Port ([int]$envMap['DB_PORT']) -WarningAction SilentlyContinue).TcpTestSucceeded
    if (-not $tcpOk) {
        throw "No hay conectividad TCP hacia $($envMap['DB_HOST']):$($envMap['DB_PORT']). Revisa firewall en Laptop B y red Wi-Fi."
    }
    Write-Host "  [OK] Puerto MySQL de B accesible." -ForegroundColor Green

    & docker compose -f $composeFile --env-file $envFile up -d
    if ($LASTEXITCODE -ne 0) { throw 'Fallo al iniciar EMQX en Laptop A.' }

    $brokerReady = $false
    for ($i = 0; $i -lt 45; $i++) {
        try {
            Invoke-WebRequest -Uri 'http://localhost:18084/status' -TimeoutSec 2 | Out-Null
            $brokerReady = $true
            break
        } catch { Start-Sleep -Seconds 2 }
    }
    if (-not $brokerReady) { throw 'EMQX no respondio a tiempo en http://localhost:18084/status.' }

    $setupUser = 'deploy_' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $setupPass = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
    & docker exec emqx_broker emqx ctl admins add $setupUser $setupPass 'Temporary LAN A setup'
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear cuenta administrativa temporal en emqx_broker.' }

    try {
        & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File (Join-Path $repoRoot 'deploy\auth\configure_emqx_auth.ps1') `
            -EnvFile $envFile -AdminUser $setupUser -AdminPass $setupPass
        if ($LASTEXITCODE -ne 0) { throw 'Fallo configure_emqx_auth.ps1 en Laptop A.' }

        & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File (Join-Path $repoRoot 'deploy\auth\configure_emqx_auth.ps1') `
            -EnvFile $envFile -AdminUser $setupUser -AdminPass $setupPass -StatusOnly
    } finally {
        & docker exec emqx_broker emqx ctl admins del $setupUser *> $null
        $setupPass = $null
    }

    & docker compose -f $composeFile --env-file $envFile ps
    Write-Host "`nLaptop A lista:" -ForegroundColor Green
    Write-Host "  MQTT TCP (ESP32 y Backend C): puerto anfitrion 1883 -> 1883 interno"
    Write-Host "  MQTT WS  (Panel web / APK)  : puerto anfitrion 8084 -> 8083 interno"
    Write-Host "  Consola/API EMQX local      : http://localhost:18084 (18083 interno)"
} finally {
    Pop-Location
}
