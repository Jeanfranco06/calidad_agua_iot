# Laptop B (MySQL): reutiliza el proyecto Compose raiz y su volumen existente mysql_data
# para servir UNICAMENTE MySQL (puerto anfitrion 3307 -> 3306 interno) a Laptop A y Laptop C.
param(
    [switch]$AllowFreshInit,
    [switch]$SkipAuthProvision
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

Push-Location $repoRoot
try {
    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) {
        throw 'Docker Desktop no esta disponible.'
    }

    Write-Host '=== LAPTOP B: VERIFICACION DE IDENTIDAD DE MYSQL Y ARRANQUE ===' -ForegroundColor Cyan

    # 1. Comprobar proyecto Compose y volumen existente antes de iniciar
    $existingContainer = (& docker ps -a --filter 'name=^/mysql_server$' --format '{{.Names}}' 2>$null)
    $existingVolumes = (& docker volume ls --format '{{.Name}}' 2>$null) | Where-Object { $_ -match 'mysql_data$' }
    $expectedVol = 'calidad_agua_iot_mysql_data'
    $hasExpectedVol = $existingVolumes -contains $expectedVol

    if (-not $existingContainer -and -not $hasExpectedVol -and -not $AllowFreshInit) {
        Write-Host "Volumenes encontrados similares: $($existingVolumes -join ', ')" -ForegroundColor Yellow
        throw "No se detecto el contenedor 'mysql_server' ni el volumen '$expectedVol'. Verifica si estas en la laptop correcta o en la carpeta/proyecto correcto (o usa -AllowFreshInit si realmente deseas iniciar una base nueva)."
    }

    if ($hasExpectedVol) {
        $volProject = (& docker volume inspect $expectedVol --format '{{index .Labels "com.docker.compose.project"}}' 2>$null)
        Write-Host "Volumen verificado : $expectedVol (proyecto Compose: $volProject)" -ForegroundColor Green
    }

    # 2. Detener otros servicios locales en B para evitar broker/backend duplicados en la misma LAN
    Write-Host 'Deteniendo servicios distintos de MySQL en Laptop B (si estuvieran activos)...' -ForegroundColor Yellow
    & docker compose stop virtual_nodes emqx mobile_app *> $null

    # 3. Iniciar unicamente mysql usando el Compose raiz (mismo proyecto = mismo volumen)
    & docker compose up -d mysql
    if ($LASTEXITCODE -ne 0) { throw 'Fallo docker compose up -d mysql.' }

    $ready = $false
    for ($i = 0; $i -lt 45; $i++) {
        & docker exec mysql_server mysql --protocol=TCP --host=127.0.0.1 -uroot -prootpass emqx_db -e 'SELECT 1;' *> $null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 2
    }
    if (-not $ready) { throw 'MySQL no estuvo listo a tiempo. Revisa: docker compose logs mysql' }

    # 4. Verificar identidad real del contenido de emqx_db
    Write-Host "`n--- Identidad observada de emqx_db ---" -ForegroundColor Cyan
    & docker exec mysql_server mysql --protocol=TCP --host=127.0.0.1 -uroot -prootpass emqx_db -e "
        SHOW TABLES;
        SELECT COUNT(*) AS filas_telemetria, COALESCE(MIN(id),0) AS min_id, COALESCE(MAX(id),0) AS max_id,
               COALESCE(CAST(MIN(fecha_hora) AS CHAR), 'VACIA') AS primera_fecha,
               COALESCE(CAST(MAX(fecha_hora) AS CHAR), 'VACIA') AS ultima_fecha
        FROM telemetria;
        SELECT id_dispositivo, estado_operativo FROM dispositivos ORDER BY id_dispositivo;
    "
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo consultar la identidad de emqx_db.' }

    if (-not $SkipAuthProvision) {
        Write-Host "`nSincronizando cuentas y permisos MQTT en emqx_db (preservando .env existente)..." -ForegroundColor Yellow
        & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File (Join-Path $repoRoot 'deploy\auth\provision_auth_db.ps1')
        if ($LASTEXITCODE -ne 0) { throw 'Fallo provision_auth_db.ps1 en Laptop B.' }
    }

    Write-Host "`nLaptop B lista: MySQL escuchando en puerto anfitrion 3307 (contenedor interno 3306)." -ForegroundColor Green
    Write-Host 'Asegura el firewall LAN (solo IP_A e IP_C) con: pwsh -File .\deploy\lan\open_firewall_lan.ps1 -Role B'
} finally {
    Pop-Location
}
