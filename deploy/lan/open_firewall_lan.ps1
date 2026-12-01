# Ejecutar en PowerShell 7 con permisos de administrador segun el rol de cada laptop.
# Roles:
#   B -> abre TCP 3307 (MySQL) UNICAMENTE para las IP LAN de Laptop A y Laptop C.
#   A -> abre TCP 1883 (MQTT) y TCP 8084 (MQTT WebSocket) en perfil Privado (LocalSubnet).
#   C -> abre TCP 8086 (Panel web) en perfil Privado (LocalSubnet).
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('A', 'B', 'C')]
    [string]$Role,
    [string[]]$AllowedIps = @(),
    [string]$EnvFileB = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Read-EnvMap([string]$Path) {
    $map = @{}
    if (Test-Path -LiteralPath $Path) {
        Get-Content -LiteralPath $Path | ForEach-Object {
            $line = $_.Trim()
            if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
                $p = $line.Split('=', 2)
                $map[$p[0].Trim()] = $p[1].Trim()
            }
        }
    }
    return $map
}

function Set-InboundRule([string]$Name, [int]$Port, [string[]]$RemoteAddress) {
    Get-NetFirewallRule -DisplayName $Name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $Name -Direction Inbound -Protocol TCP -LocalPort $Port `
        -Action Allow -Profile Private -RemoteAddress $RemoteAddress | Out-Null
    Write-Host "OK  puerto $Port ($Name) -> origen permitido: $($RemoteAddress -join ', ')" -ForegroundColor Green
}

switch ($Role) {
    'B' {
        $ips = @()
        if ($AllowedIps.Count -gt 0) {
            $ips = $AllowedIps
        } else {
            $envPath = if ($EnvFileB) { $EnvFileB } else { Join-Path $repoRoot 'deploy\lan\.env.b' }
            if (-not (Test-Path -LiteralPath $envPath)) {
                throw "Indica -AllowedIps @('<IP_A>','<IP_C>') o crea $envPath desde .env.b.example."
            }
            $m = Read-EnvMap $envPath
            foreach ($k in @('IP_A', 'IP_C')) {
                $val = $m[$k]
                if (-not $val -or $val -match 'REEMPLAZAR|IP_A|IP_C') {
                    throw "Variable $k invalida o sin completar en $envPath."
                }
                $ips += $val
            }
        }
        foreach ($ip in $ips) {
            [void][System.Net.IPAddress]::Parse($ip)
        }
        Set-InboundRule -Name 'TurbiSense MySQL LAN (Solo A y C)' -Port 3307 -RemoteAddress $ips
    }
    'A' {
        Set-InboundRule -Name 'TurbiSense EMQX MQTT TCP (LAN)' -Port 1883 -RemoteAddress @('LocalSubnet')
        Set-InboundRule -Name 'TurbiSense EMQX MQTT WebSocket (LAN)' -Port 8084 -RemoteAddress @('LocalSubnet')
    }
    'C' {
        Set-InboundRule -Name 'TurbiSense Panel Web HTTP (LAN)' -Port 8086 -RemoteAddress @('LocalSubnet')
    }
}
