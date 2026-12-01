# Respaldo previo a migración y verificación reproducible de campos históricos (emqx_db)
param(
    [ValidateSet('Backup', 'Verify')]
    [string]$Mode = 'Backup',
    [string]$ContainerName = 'mysql_server',
    [string]$DatabaseName = 'emqx_db',
    [string]$BackupDir = '',
    [string]$SnapshotFile = '',
    [string]$RootUser = 'root',
    [string]$RootPass = 'rootpass'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $BackupDir = Join-Path $repoRoot 'backups'
}

function Invoke-MySqlQuery([string]$Sql) {
    $out = $Sql | & docker exec -i $ContainerName mysql --batch --raw --skip-column-names -u $RootUser "-p$RootPass" $DatabaseName 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Error ejecutando consulta MySQL: $out"
    }
    return ($out | Where-Object { $_ -notmatch 'Using a password on the command line interface can be insecure' })
}

function Get-HistoricalSnapshotData([long]$TelemetriaCutoffId, [long]$BitacoraCutoffId) {
    $countsLines = Invoke-MySqlQuery @"
SELECT 'dispositivos', COUNT(*) FROM dispositivos
UNION ALL
SELECT 'telemetria', COUNT(*) FROM telemetria
UNION ALL
SELECT 'bitacora_ordenes_mqtt', COUNT(*) FROM bitacora_ordenes_mqtt
UNION ALL
SELECT 'mqtt_user', COUNT(*) FROM mqtt_user
UNION ALL
SELECT 'mqtt_acl', COUNT(*) FROM mqtt_acl;
"@
    $tableCounts = [ordered]@{}
    foreach ($line in $countsLines) {
        $parts = $line -split "`t"
        if ($parts.Count -eq 2) {
            $tableCounts[$parts[0]] = [long]$parts[1]
        }
    }

    if ($TelemetriaCutoffId -lt 0) {
        $maxLine = (Invoke-MySqlQuery "SELECT COALESCE(MAX(id), 0) FROM telemetria;") | Select-Object -Last 1
        $TelemetriaCutoffId = [long]$maxLine
    }
    if ($BitacoraCutoffId -lt 0) {
        $bMaxLine = (Invoke-MySqlQuery "SELECT COALESCE(MAX(id), 0) FROM bitacora_ordenes_mqtt;") | Select-Object -Last 1
        $BitacoraCutoffId = [long]$bMaxLine
    }

    # Expresión canónica de campos históricos originales (independiente de columnas nuevas de migración)
    $rowExpr = "CONCAT_WS('|', id, id_dispositivo, COALESCE(CAST(temperatura AS CHAR),'NULL'), COALESCE(CAST(turbidez_ntu AS CHAR),'NULL'), COALESCE(CAST(voltaje_sensor AS CHAR),'NULL'), COALESCE(estado_alerta,'NULL'), COALESCE(DATE_FORMAT(fecha_hora,'%Y-%m-%d %H:%i:%s'),'NULL'))"

    $aggLine = (Invoke-MySqlQuery @"
SELECT COUNT(*),
       COALESCE(MIN(id), 0),
       COALESCE(MAX(id), 0),
       COALESCE(CAST(SUM(CRC32($rowExpr)) AS CHAR), '0'),
       COALESCE(BIT_XOR(CRC32($rowExpr)), 0),
       COALESCE(CAST(SUM(temperatura) AS CHAR), '0.00'),
       COALESCE(CAST(SUM(voltaje_sensor) AS CHAR), '0.000'),
       COALESCE(CAST(SUM(turbidez_ntu) AS CHAR), '0.00')
FROM telemetria
WHERE id <= $TelemetriaCutoffId;
"@) | Select-Object -Last 1

    $aggParts = $aggLine -split "`t"
    $telemetriaAgg = [ordered]@{
        cutoff_id  = $TelemetriaCutoffId
        row_count  = [long]$aggParts[0]
        min_id     = [long]$aggParts[1]
        max_id     = [long]$aggParts[2]
        sum_crc32  = $aggParts[3]
        xor_crc32  = $aggParts[4]
        sum_temp   = $aggParts[5]
        sum_volt   = $aggParts[6]
        sum_ntu    = $aggParts[7]
    }

    $devLines = Invoke-MySqlQuery @"
SELECT id_dispositivo,
       COUNT(*),
       MIN(id),
       MAX(id),
       CAST(SUM(CRC32($rowExpr)) AS CHAR),
       BIT_XOR(CRC32($rowExpr)),
       COALESCE(CAST(SUM(temperatura) AS CHAR), '0.00'),
       COALESCE(CAST(SUM(voltaje_sensor) AS CHAR), '0.000')
FROM telemetria
WHERE id <= $TelemetriaCutoffId
GROUP BY id_dispositivo
ORDER BY id_dispositivo ASC;
"@
    $byDevice = [ordered]@{}
    foreach ($line in $devLines) {
        $p = $line -split "`t"
        if ($p.Count -ge 8) {
            $byDevice[$p[0]] = [ordered]@{
                row_count = [long]$p[1]
                min_id    = [long]$p[2]
                max_id    = [long]$p[3]
                sum_crc32 = $p[4]
                xor_crc32 = $p[5]
                sum_temp  = $p[6]
                sum_volt  = $p[7]
            }
        }
    }

    $bitExpr = "CONCAT_WS('|', id, id_dispositivo, orden_enviada, motivo, COALESCE(DATE_FORMAT(fecha_emision,'%Y-%m-%d %H:%i:%s'),'NULL'))"
    $bitLine = (Invoke-MySqlQuery @"
SELECT COUNT(*),
       COALESCE(CAST(SUM(CRC32($bitExpr)) AS CHAR), '0'),
       COALESCE(BIT_XOR(CRC32($bitExpr)), 0)
FROM bitacora_ordenes_mqtt
WHERE id <= $BitacoraCutoffId;
"@) | Select-Object -Last 1
    $bp = $bitLine -split "`t"

    return [ordered]@{
        captured_at_utc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        database        = $DatabaseName
        table_counts    = $tableCounts
        telemetria      = $telemetriaAgg
        by_device       = $byDevice
        bitacora        = [ordered]@{
            cutoff_id = $BitacoraCutoffId
            row_count = [long]$bp[0]
            sum_crc32 = $bp[1]
            xor_crc32 = $bp[2]
        }
    }
}

if ($Mode -eq 'Backup') {
    if (-not (Test-Path $BackupDir)) {
        New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    }
    $stamp = (Get-Date).ToString('yyyyMMdd_HHmmss')
    $dumpPath = Join-Path $BackupDir "${DatabaseName}_pre_u3_${stamp}.sql"
    $snapPath = Join-Path $BackupDir "${DatabaseName}_baseline_${stamp}.json"

    Write-Host "[1/3] Capturando snapshot de conteos e integridad historica..." -ForegroundColor Cyan
    $snap = Get-HistoricalSnapshotData -TelemetriaCutoffId -1 -BitacoraCutoffId -1

    Write-Host "[2/3] Generando respaldo logico mysqldump (--single-transaction)..." -ForegroundColor Cyan
    & docker exec $ContainerName mysqldump `
        --single-transaction --routines --triggers --events --set-gtid-purged=OFF `
        -u $RootUser "-p$RootPass" $DatabaseName > $dumpPath 2>$null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $dumpPath) -or (Get-Item $dumpPath).Length -eq 0) {
        throw "Fallo al generar mysqldump en $dumpPath"
    }
    $hash = (Get-FileHash -Path $dumpPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -Path "${dumpPath}.sha256" -Value "$hash  $(Split-Path -Leaf $dumpPath)" -Encoding ASCII

    $snap['backup_sql_file'] = (Split-Path -Leaf $dumpPath)
    $snap['backup_sql_bytes'] = (Get-Item $dumpPath).Length
    $snap['backup_sql_sha256'] = $hash

    Write-Host "[3/3] Guardando linea base reproducible en $snapPath ..." -ForegroundColor Cyan
    $snap | ConvertTo-Json -Depth 6 | Set-Content -Path $snapPath -Encoding UTF8

    Write-Host "Respaldo completado:" -ForegroundColor Green
    Write-Host "  SQL    : $dumpPath ($($snap['backup_sql_bytes']) bytes, sha256=$hash)"
    Write-Host "  Base   : $snapPath"
    Write-Host "  Cutoff : telemetria.id <= $($snap.telemetria.cutoff_id) ($($snap.telemetria.row_count) filas), sum_crc32=$($snap.telemetria.sum_crc32), xor_crc32=$($snap.telemetria.xor_crc32)"
} else {
    if ([string]::IsNullOrWhiteSpace($SnapshotFile) -or -not (Test-Path $SnapshotFile)) {
        throw "Debe indicar un -SnapshotFile valido para -Mode Verify."
    }
    $baseline = Get-Content -Path $SnapshotFile -Raw | ConvertFrom-Json
    $current = Get-HistoricalSnapshotData `
        -TelemetriaCutoffId ([long]$baseline.telemetria.cutoff_id) `
        -BitacoraCutoffId ([long]$baseline.bitacora.cutoff_id)

    $mismatches = @()
    foreach ($k in @('row_count', 'min_id', 'max_id', 'sum_crc32', 'xor_crc32', 'sum_temp', 'sum_volt', 'sum_ntu')) {
        $exp = [string]$baseline.telemetria.$k
        $got = [string]$current.telemetria[$k]
        if ($exp -ne $got) {
            $mismatches += "telemetria.$k esperado='$exp' actual='$got'"
        }
    }

    foreach ($prop in $baseline.by_device.PSObject.Properties) {
        $dev = $prop.Name
        if (-not $current.by_device.Contains($dev)) {
            $mismatches += "by_device.$dev ausente tras migracion"
            continue
        }
        foreach ($k in @('row_count', 'min_id', 'max_id', 'sum_crc32', 'xor_crc32', 'sum_temp', 'sum_volt')) {
            $exp = [string]$prop.Value.$k
            $got = [string]$current.by_device[$dev][$k]
            if ($exp -ne $got) {
                $mismatches += "by_device.$dev.$k esperado='$exp' actual='$got'"
            }
        }
    }

    foreach ($k in @('row_count', 'sum_crc32', 'xor_crc32')) {
        $exp = [string]$baseline.bitacora.$k
        $got = [string]$current.bitacora[$k]
        if ($exp -ne $got) {
            $mismatches += "bitacora.$k esperado='$exp' actual='$got'"
        }
    }

    if ($mismatches.Count -gt 0) {
        Write-Host "[ERROR DE INTEGRIDAD] Se detectaron alteraciones en datos historicos:" -ForegroundColor Red
        $mismatches | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
        exit 1
    }

    Write-Host "[OK] Verificacion reproducible aprobada sobre campos historicos cubiertos (telemetria.id <= $($current.telemetria.cutoff_id): $($current.telemetria.row_count) filas; bitacora.id <= $($current.bitacora.cutoff_id): $($current.bitacora.row_count) filas; sumas y CRC32 coincidentes)." -ForegroundColor Green
}
