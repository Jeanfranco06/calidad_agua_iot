-- =====================================================================
-- MIGRACIÃ“N INCREMENTAL ETAPA 1 (U3): TRAZABILIDAD E INTEGRIDAD DE DATOS
-- =====================================================================
-- Base de datos: emqx_db
-- Objetivo:
--   1. Identificador Ãºnico de evento (event_id = device_id:boot_id:event_seq)
--      con Ã­ndice UNIQUE (permite NULL en registros histÃ³ricos/legado).
--   2. Marcas de tiempo explÃ­citas en UTC (resoluciÃ³n de milisegundos):
--      captura, recepciÃ³n e inserciÃ³n, junto con estado de sincronizaciÃ³n,
--      desfase conocido y comparabilidad de latencia.
--   3. ConservaciÃ³n de temperatura original (temperatura_raw), validez y
--      diagnÃ³stico sin reemplazar valores invÃ¡lidos por 25 Â°C.
--   4. Procedencia explÃ­cita ('FISICO_REAL', 'VIRTUAL_DOCKER', 'DESCONOCIDO')
--      y calidad_registro para distinguir trazabilidad v2, legado v1 y origen
--      desconocido.
--   5. PreservaciÃ³n Ã­ntegra de datos y volÃºmenes existentes.
-- =====================================================================

USE emqx_db;

DROP PROCEDURE IF EXISTS migrar_telemetria_trazabilidad_u3;

DELIMITER $$

CREATE PROCEDURE migrar_telemetria_trazabilidad_u3()
BEGIN
    DECLARE v_tipo_nodo_type TEXT;
    DECLARE v_temp_nullable VARCHAR(10);
    DECLARE v_proc_type TEXT;
    DECLARE v_sync_type TEXT;

    -- 1. Ampliar dispositivos.tipo_nodo para soportar origen desconocido sin fallar FK
    SELECT COLUMN_TYPE INTO v_tipo_nodo_type
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dispositivos' AND COLUMN_NAME = 'tipo_nodo';

    IF v_tipo_nodo_type IS NOT NULL AND LOCATE('DESCONOCIDO', v_tipo_nodo_type) = 0 THEN
        ALTER TABLE dispositivos
            MODIFY COLUMN tipo_nodo ENUM('FISICO_REAL', 'VIRTUAL_DOCKER', 'DESCONOCIDO') NOT NULL DEFAULT 'DESCONOCIDO';
    END IF;

    -- 2. Asegurar turbidez_ntu nullable (compatibilidad si se ejecuta de forma aislada)
    ALTER TABLE telemetria
        MODIFY COLUMN turbidez_ntu DECIMAL(6,2) NULL DEFAULT NULL
        COMMENT 'Turbidez certificada en NTU (NULL si no cuenta con calibracion experimental)';

    -- 3. Permitir temperatura NULL cuando la lectura sea invÃ¡lida o nula
    SELECT IS_NULLABLE INTO v_temp_nullable
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'temperatura';

    IF v_temp_nullable = 'NO' THEN
        ALTER TABLE telemetria
            MODIFY COLUMN temperatura DECIMAL(5,2) NULL DEFAULT NULL
            COMMENT 'Temperatura validada en grados Celsius (NULL si la lectura es invalida; no imputar 25 C)';
    END IF;

    -- 4. Ampliar procedencia con DESCONOCIDO sin alterar valores ya existentes
    SELECT COLUMN_TYPE INTO v_proc_type
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'procedencia';

    IF v_proc_type IS NULL THEN
        ALTER TABLE telemetria
            ADD COLUMN procedencia ENUM('FISICO_REAL', 'VIRTUAL_DOCKER', 'DESCONOCIDO') NULL DEFAULT 'DESCONOCIDO'
            COMMENT 'Origen ciberfisico explicito del registro';
    ELSEIF LOCATE('DESCONOCIDO', v_proc_type) = 0 THEN
        ALTER TABLE telemetria
            MODIFY COLUMN procedencia ENUM('FISICO_REAL', 'VIRTUAL_DOCKER', 'DESCONOCIDO') NULL DEFAULT 'DESCONOCIDO'
            COMMENT 'Origen ciberfisico explicito del registro';
    END IF;

    -- 5. Identidad de evento anti-colisiÃ³n tras reinicios
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'event_id'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN event_id VARCHAR(128) NULL
            COMMENT 'Identificador unico de evento: <id_dispositivo>:<boot_id>:<event_seq>';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'boot_id'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN boot_id VARCHAR(64) NULL
            COMMENT 'Identificador aleatorio unico por arranque del dispositivo';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'event_seq'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN event_seq BIGINT UNSIGNED NULL
            COMMENT 'Contador monotono por arranque (incrementa en cada adquisicion)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'uptime_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN uptime_ms BIGINT UNSIGNED NULL
            COMMENT 'Tiempo desde el arranque del dispositivo en milisegundos (ms)';
    END IF;

    -- 6. Tiempos en UTC (milisegundos) y estado de sincronizaciÃ³n
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'captured_at_utc'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN captured_at_utc DATETIME(3) NULL
            COMMENT 'Instante de captura en UTC (ms); NULL si reloj no sincronizado o legado';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'captured_epoch_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN captured_epoch_ms BIGINT NULL
            COMMENT 'Epoch Unix de captura en milisegundos UTC (NULL si no sincronizado)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'clock_sync_status'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN clock_sync_status ENUM(
            'NTP_SYNCED',
            'NTP_STALE',
            'PLAUSIBLE_UNCONFIRMED',
            'HOST_SYNCED',
            'UNSYNCED',
            'LEGACY_UNKNOWN'
        ) NOT NULL DEFAULT 'LEGACY_UNKNOWN'
            COMMENT 'Estado de sincronizacion horaria del emisor al capturar';
    ELSE
        SELECT COLUMN_TYPE INTO v_sync_type
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'clock_sync_status';
        IF v_sync_type IS NOT NULL AND LOCATE('NTP_STALE', v_sync_type) = 0 THEN
            ALTER TABLE telemetria MODIFY COLUMN clock_sync_status ENUM(
                'NTP_SYNCED',
                'NTP_STALE',
                'PLAUSIBLE_UNCONFIRMED',
                'HOST_SYNCED',
                'UNSYNCED',
                'LEGACY_UNKNOWN'
            ) NOT NULL DEFAULT 'LEGACY_UNKNOWN'
                COMMENT 'Estado de sincronizacion horaria del emisor al capturar';
        END IF;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'ntp_sync_age_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN ntp_sync_age_ms BIGINT UNSIGNED NULL
            COMMENT 'Antiguedad en ms desde la ultima confirmacion SNTP del arranque (NULL si no aplica)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'clock_offset_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN clock_offset_ms INT NULL
            COMMENT 'Desfase horario conocido respecto a UTC en milisegundos (NULL si no medido)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'received_at_utc'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN received_at_utc DATETIME(3) NULL
            COMMENT 'Instante de recepcion MQTT en backend en UTC (ms)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'received_epoch_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN received_epoch_ms BIGINT NULL
            COMMENT 'Epoch Unix de recepcion MQTT en backend en milisegundos UTC';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'inserted_at_utc'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN inserted_at_utc DATETIME(3) NULL
            COMMENT 'Instante de insercion en MySQL en UTC (ms)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'inserted_epoch_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN inserted_epoch_ms BIGINT NULL
            COMMENT 'Epoch Unix de insercion en MySQL en milisegundos UTC';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'time_zone_ref'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN time_zone_ref VARCHAR(16) NOT NULL DEFAULT 'UTC'
            COMMENT 'Convencion horaria de *_utc (UTC); fecha_hora conserva -05:00';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'latency_ms'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN latency_ms INT NULL
            COMMENT 'Latencia recepcion-captura en ms; NULL si relojes no comparables';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'latency_comparable'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN latency_comparable TINYINT(1) NOT NULL DEFAULT 0
            COMMENT '1 solo si captura y recepcion cuentan con evidencia documentada de relojes comparables';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'receiver_clock_sync_status'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN receiver_clock_sync_status ENUM('VERIFIED_NTP', 'VERIFIED_HOST_SHARED', 'UNVERIFIED') NOT NULL DEFAULT 'UNVERIFIED'
            COMMENT 'Estado documentado de sincronizacion horaria del receptor/backend';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'receiver_clock_evidence'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN receiver_clock_evidence VARCHAR(160) NULL
            COMMENT 'Referencia o verificacion documentada del reloj del receptor';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'latency_status'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN latency_status ENUM(
            'VALIDA',
            'SIN_EVIDENCIA_RECEPTOR',
            'EMISOR_NO_SINCRONIZADO',
            'DIFERENCIA_NEGATIVA_DESFASE',
            'FUERA_DE_RANGO',
            'LEGACY_NO_COMPARABLE'
        ) NOT NULL DEFAULT 'LEGACY_NO_COMPARABLE'
            COMMENT 'Diagnostico explicito de validez o motivo de no comparabilidad de la latencia';
    END IF;

    -- 7. ConservaciÃ³n de temperatura cruda y validez explÃ­cita
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'temperatura_raw'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN temperatura_raw DECIMAL(6,2) NULL
            COMMENT 'Valor crudo de temperatura en C antes de validacion (ej. -127.00, 85.00)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'temperatura_valida'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN temperatura_valida TINYINT(1) NULL
            COMMENT '1 = valida [0..60 C]; 0 = invalida; NULL = registro legado sin bandera';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'temperatura_estado'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN temperatura_estado ENUM(
            'VALIDA',
            'INVALIDA_DESCONECTADA',
            'INVALIDA_POWER_ON_85',
            'INVALIDA_FUERA_RANGO',
            'NULA',
            'LEGACY_SIN_ESTADO'
        ) NOT NULL DEFAULT 'LEGACY_SIN_ESTADO'
            COMMENT 'Diagnostico explicito de validez de la temperatura';
    END IF;

    -- 8. Salud de hardware y calidad de trazabilidad del registro
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'hardware_health'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN hardware_health VARCHAR(40) NULL
            COMMENT 'Estado de salud reportado por el nodo (OK, PROBE_DISCONNECTED, etc.)';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND COLUMN_NAME = 'calidad_registro'
    ) THEN
        ALTER TABLE telemetria ADD COLUMN calidad_registro ENUM('COMPLETO_V2', 'LEGADO_V1', 'ORIGEN_DESCONOCIDO') NOT NULL DEFAULT 'LEGADO_V1'
            COMMENT 'Nivel de trazabilidad y declaracion explicita de procedencia';
    END IF;

    -- 9. Ãndices de unicidad y consulta de trazabilidad
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND INDEX_NAME = 'uq_telemetria_event_id'
    ) THEN
        ALTER TABLE telemetria ADD UNIQUE INDEX uq_telemetria_event_id (event_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND INDEX_NAME = 'idx_telemetria_dev_boot_seq'
    ) THEN
        ALTER TABLE telemetria ADD INDEX idx_telemetria_dev_boot_seq (id_dispositivo, boot_id, event_seq);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'telemetria' AND INDEX_NAME = 'idx_telemetria_captured_utc'
    ) THEN
        ALTER TABLE telemetria ADD INDEX idx_telemetria_captured_utc (captured_at_utc);
    END IF;
END$$

DELIMITER ;

CALL migrar_telemetria_trazabilidad_u3();
DROP PROCEDURE IF EXISTS migrar_telemetria_trazabilidad_u3;

-- 10. Actualizar vista fÃ­sica para no mezclar filas simuladas o de origen desconocido
CREATE OR REPLACE VIEW v_ultimas_lecturas_fisicas AS
SELECT
    t.id,
    t.event_id,
    t.boot_id,
    t.event_seq,
    t.id_dispositivo,
    d.nombre_identificador,
    d.ubicacion,
    t.temperatura AS temp_celsius,
    t.temperatura_raw,
    t.temperatura_valida,
    t.temperatura_estado,
    t.turbidez_ntu AS ntu_validada,
    t.turbidez_estimada AS ntu_estimada_preliminar,
    t.voltaje_sensor AS sensor_volts,
    t.adc_raw,
    CASE
        WHEN t.turbidez_calibrada = 1 THEN 'CERTIFICADA (NTU)'
        ELSE 'NO CALIBRADA (VOLTAJE/ADC)'
    END AS estado_calibracion,
    t.hardware_health,
    t.estado_alerta,
    t.procedencia,
    t.calidad_registro,
    t.clock_sync_status,
    t.receiver_clock_sync_status,
    t.receiver_clock_evidence,
    t.captured_at_utc,
    t.received_at_utc,
    t.inserted_at_utc,
    t.latency_ms,
    t.latency_comparable,
    t.latency_status,
    t.fecha_hora AS fecha_hora_lima
FROM telemetria t
JOIN dispositivos d ON t.id_dispositivo = d.id_dispositivo
WHERE t.procedencia = 'FISICO_REAL'
ORDER BY t.id DESC
LIMIT 50;

-- 11. Vista dedicada de auditorÃ­a y trazabilidad completa de eventos recientes
CREATE OR REPLACE VIEW v_trazabilidad_eventos AS
SELECT
    t.id,
    t.event_id,
    t.boot_id,
    t.event_seq,
    t.uptime_ms,
    t.id_dispositivo,
    t.procedencia,
    t.calidad_registro,
    t.captured_at_utc,
    t.captured_epoch_ms,
    t.received_at_utc,
    t.received_epoch_ms,
    t.inserted_at_utc,
    t.inserted_epoch_ms,
    t.time_zone_ref,
    t.clock_sync_status,
    t.ntp_sync_age_ms,
    t.clock_offset_ms,
    t.receiver_clock_sync_status,
    t.receiver_clock_evidence,
    t.latency_ms,
    t.latency_comparable,
    t.latency_status,
    t.temperatura,
    t.temperatura_raw,
    t.temperatura_valida,
    t.temperatura_estado,
    t.adc_raw,
    t.voltaje_sensor,
    t.turbidez_estimada,
    t.turbidez_ntu,
    t.turbidez_calibrada,
    t.hardware_health,
    t.estado_alerta,
    t.fecha_hora AS fecha_hora_lima
FROM telemetria t
ORDER BY t.id DESC
LIMIT 200;
