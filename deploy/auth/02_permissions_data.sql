-- Permisos operativos de sensores, backend y aplicacion de monitoreo.
-- Las identidades y sus claves se sincronizan en provision_auth_db.ps1.
USE emqx_db;

INSERT INTO mqtt_acl (username, clientid, action, permission, topic)
VALUES
    ('esp32_nodes', '', 'publish', 'allow', 'cistern/+/telemetry'),
    ('esp32_nodes', '', 'subscribe', 'allow', 'cistern/+/commands'),
    ('backend_rules', '', 'subscribe', 'allow', 'cistern/+/telemetry'),
    ('backend_rules', '', 'publish', 'allow', 'cistern/+/commands'),
    ('mobile_monitor', '', 'subscribe', 'allow', 'cistern/+/telemetry'),
    ('$all', '', 'all', 'deny', '#')
ON DUPLICATE KEY UPDATE permission = VALUES(permission);
