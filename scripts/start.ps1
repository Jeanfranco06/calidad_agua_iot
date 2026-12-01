# Ejecutar desde PowerShell 7: pwsh -File .\scripts\start.ps1
param()

$ErrorActionPreference = 'Stop'
$repoPath = Split-Path -Parent $PSScriptRoot

function Invoke-Compose([string[]]$ComposeArgs) {
    & docker compose @ComposeArgs
    if ($LASTEXITCODE -ne 0) { throw "Fallo docker compose $($ComposeArgs -join ' ')" }
}

function Invoke-Setup([string]$ScriptPath, [string[]]$ScriptArgs = @()) {
    # Los aprovisionadores usan exit: aislarlos para comprobar su resultado.
    & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File $ScriptPath @ScriptArgs
    if ($LASTEXITCODE -ne 0) { throw "Fallo el aprovisionamiento: $ScriptPath" }
}

Push-Location $repoPath
try {
    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) {
        throw 'Docker no esta disponible. Inicia Docker Desktop con contenedores Linux y vuelve a ejecutar este script.'
    }

    # Genera solo las credenciales ausentes; no rota las claves existentes.
    Invoke-Setup -ScriptPath (Join-Path $repoPath 'deploy/auth/provision_auth_db.ps1') -ScriptArgs @('-SkipDbApply')

    # Detener clientes durante la configuracion evita sesiones con claves antiguas.
    Invoke-Compose -ComposeArgs @('stop', 'virtual_nodes')
    Invoke-Compose -ComposeArgs @('up', '-d', 'mysql', 'emqx', 'phpmyadmin', 'mobile_app')

    $databaseReady = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        # TCP evita confundir el servidor temporal de inicializacion con el definitivo.
        & docker exec mysql_server mysql '--protocol=TCP' '--host=127.0.0.1' '-uroot' '-prootpass' emqx_db -e 'SELECT 1;' *> $null
        if ($LASTEXITCODE -eq 0) { $databaseReady = $true; break }
        Start-Sleep -Seconds 2
    }
    if (-not $databaseReady) { throw 'MySQL no estuvo disponible a tiempo. Revisa docker compose logs mysql.' }

    # Los montajes initdb se ejecutan solo con un volumen vacio; aplicar tambien
    # las migraciones idempotentes permite conservar una base de datos ya existente.
    Get-Content -LiteralPath './database/02_esp32.sql' -Raw |
        & docker exec -i mysql_server mysql -uroot -prootpass emqx_db
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo aplicar la migracion de telemetria ESP32.' }

    Get-Content -LiteralPath './database/03_trazabilidad.sql' -Raw |
        & docker exec -i mysql_server mysql -uroot -prootpass emqx_db
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo aplicar la migracion de trazabilidad U3.' }

    $brokerReady = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        try {
            Invoke-WebRequest -Uri 'http://localhost:18084/status' -TimeoutSec 2 | Out-Null
            $brokerReady = $true
            break
        } catch { Start-Sleep -Seconds 2 }
    }
    if (-not $brokerReady) { throw 'EMQX no estuvo disponible a tiempo. Revisa docker compose logs emqx.' }

    Invoke-Setup -ScriptPath (Join-Path $repoPath 'deploy/auth/provision_auth_db.ps1')
    # Un volumen existente puede tener otra clave de consola. Una cuenta temporal
    # permite configurar MQTT sin modificar la cuenta administrativa del usuario.
    $setupUser = 'deploy_' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $setupPass = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
    & docker exec emqx_broker emqx ctl admins add $setupUser $setupPass 'Temporary local deployment'
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear la cuenta temporal de configuracion EMQX.' }
    try {
        Invoke-Setup -ScriptPath (Join-Path $repoPath 'deploy/auth/configure_emqx_auth.ps1') -ScriptArgs @('-AdminUser', $setupUser, '-AdminPass', $setupPass)
    } finally {
        & docker exec emqx_broker emqx ctl admins del $setupUser
        if ($LASTEXITCODE -ne 0) { Write-Warning "No se pudo retirar la cuenta temporal $setupUser." }
        $setupPass = $null
    }
    Invoke-Compose -ComposeArgs @('up', '-d', '--build', '--force-recreate', 'virtual_nodes')
    Invoke-Compose -ComposeArgs @('ps')
    Write-Host 'Servicios iniciados. Panel web: http://localhost:8086' -ForegroundColor Green
    Write-Host 'En el celular usa la IPv4 Wi-Fi del PC y ws://<IP-DEL-PC>:8084/mqtt.'
    Write-Host 'Usuario mobile_monitor; clave MQTT_PASS_MOBILE del archivo .env local.'
} finally {
    Pop-Location
}
