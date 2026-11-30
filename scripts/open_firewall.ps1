# Ejecutar desde PowerShell con permisos de administrador.
# Acceso desde la subred local, solamente en el perfil de red privado.
$ErrorActionPreference = 'Stop'
$ports = @{ 'TurbiSense MQTT WebSocket (EMQX)' = 8084; 'TurbiSense Web movil' = 8086; 'TurbiSense MQTT TCP' = 1883 }
foreach ($name in $ports.Keys) {
    Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $ports[$name] `
        -Action Allow -Profile Private -RemoteAddress LocalSubnet | Out-Null
    Write-Host "OK  puerto $($ports[$name])  ($name)"
}
Write-Host 'Reglas aplicadas. En el celular abre http://<IP-WIFI-DEL-PC>:8086/.'
