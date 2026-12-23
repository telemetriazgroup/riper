import 'dotenv/config';
import { pool } from './db.js';
import { SQL_ALARM_CODES } from './migrateAlarmCodes.js';

const SQL_INITIAL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS app_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email_active
  ON app_users (lower(email))
  WHERE deleted_at IS NULL;
`;

const SQL_ALTER = `
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255);
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS company VARCHAR(255) NOT NULL DEFAULT 'sin empresa';
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS photo_path VARCHAR(1024) NULL;
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_superuser BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS identificador VARCHAR(64) NULL;
`;

const SQL_CATALOG = `
CREATE TABLE IF NOT EXISTS app_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_products_name_active
  ON app_products (lower(name))
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS app_recipes (
  id TEXT PRIMARY KEY,
  name VARCHAR(500) NOT NULL,
  fruit VARCHAR(255) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  phases JSONB NOT NULL DEFAULT '[]'::jsonb,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_app_recipes_deleted ON app_recipes (deleted_at);
`;

const SQL_RECIPE_SYSTEM = `
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT false;
`;

const SQL_RECIPE_VISUAL = `
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS icon_key VARCHAR(64) NULL;
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS custom_image_url VARCHAR(2048) NULL;
`;

const SQL_RECIPE_OWNER = `
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS created_by_user_id UUID NULL REFERENCES app_users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_app_recipes_created_by ON app_recipes (created_by_user_id);
`;

const SQL_CATALOG_I18N = `
ALTER TABLE app_products ADD COLUMN IF NOT EXISTS name_en VARCHAR(255) NULL;
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS name_en VARCHAR(500) NULL;
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS fruit_en VARCHAR(255) NULL;
ALTER TABLE app_recipes ADD COLUMN IF NOT EXISTS description_en TEXT NULL;
`;

const SQL_DEVICE_NAMES = `
CREATE TABLE IF NOT EXISTS app_user_device_names (
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  device_id VARCHAR(128) NOT NULL,
  display_name VARCHAR(255) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_app_user_device_names_user ON app_user_device_names (user_id);
`;

const SQL_PROCESS_FOLLOW = `
CREATE TABLE IF NOT EXISTS app_user_device_process_follow (
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  device_id VARCHAR(128) NOT NULL,
  proceso VARCHAR(128) NOT NULL DEFAULT '',
  id_proceso BIGINT NULL,
  fecha_inicio TIMESTAMPTZ NULL,
  hasta TIMESTAMPTZ NULL,
  progress INT NULL,
  numero_alarma INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_app_user_device_process_follow_user ON app_user_device_process_follow (user_id);
`;

const SQL_RIPENING_PROCESSES = `
CREATE TABLE IF NOT EXISTS app_ripening_processes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  display_name VARCHAR(500) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_app_ripening_user ON app_ripening_processes (user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_app_ripening_created ON app_ripening_processes (created_at DESC) WHERE deleted_at IS NULL;
`;

const SQL_DEVICE_CONTROL = `
CREATE TABLE IF NOT EXISTS app_device_control_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  device_id VARCHAR(128) NOT NULL,
  process_type VARCHAR(32) NOT NULL,
  display_label VARCHAR(500) NOT NULL DEFAULT '',
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'completed')),
  started_at TIMESTAMPTZ NOT NULL,
  estimated_end_at TIMESTAMPTZ NOT NULL,
  duration_hours NUMERIC(10,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dctrl_user_dev_active
  ON app_device_control_sessions (user_id, device_id)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_dctrl_user_created
  ON app_device_control_sessions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dctrl_device
  ON app_device_control_sessions (device_id, status);
`;

const SQL_DEVICE_CONTROL_CANCEL_META = `
ALTER TABLE app_device_control_sessions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;
ALTER TABLE app_device_control_sessions ADD COLUMN IF NOT EXISTS cancelled_by_user_id UUID NULL REFERENCES app_users(id) ON DELETE SET NULL;
`;

const SQL_DEVICE_CONTROL_ARCHIVE = `
ALTER TABLE app_device_control_sessions ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ NULL;
CREATE INDEX IF NOT EXISTS idx_dctrl_sessions_not_archived ON app_device_control_sessions (created_at DESC) WHERE archived_at IS NULL;
`;

const SQL_UI_PREFERENCES = `
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS ui_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;
`;

/** Trazabilidad: solo inserción; no hay DELETE desde la aplicación. */
const SQL_TUNNEL_COMMAND_JOBS = `
CREATE TABLE IF NOT EXISTS app_tunnel_command_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  device_id VARCHAR(128) NOT NULL,
  batch_id UUID NOT NULL,
  kind VARCHAR(32) NOT NULL CHECK (kind IN ('temperature', 'humidity', 'ethylene', 'ventilation')),
  target_value NUMERIC(12, 4) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'verifying', 'waiting', 'completed', 'failed', 'cancelled')),
  tunnel_tipo SMALLINT NOT NULL,
  verify_field VARCHAR(64) NOT NULL,
  tolerance NUMERIC(12, 4) NOT NULL DEFAULT 0.5,
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 40,
  next_check_at TIMESTAMPTZ NULL,
  last_read_value NUMERIC(12, 4) NULL,
  last_error TEXT NULL,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_tunnel_cmd_device_status
  ON app_tunnel_command_jobs (device_id, status, next_check_at);
CREATE INDEX IF NOT EXISTS idx_tunnel_cmd_batch
  ON app_tunnel_command_jobs (batch_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tunnel_cmd_pending
  ON app_tunnel_command_jobs (next_check_at)
  WHERE status IN ('pending', 'sent', 'verifying', 'waiting');
`;

const SQL_AUDIT = `
CREATE TABLE IF NOT EXISTS app_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id UUID NULL REFERENCES app_users(id) ON DELETE SET NULL,
  actor_email VARCHAR(255),
  actor_role VARCHAR(32),
  action VARCHAR(96) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(128),
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address VARCHAR(128),
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_app_audit_logs_created ON app_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_audit_logs_action ON app_audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_app_audit_logs_entity ON app_audit_logs (entity_type, entity_id);
`;

const SQL_COMPANIES = `
CREATE TABLE IF NOT EXISTS app_companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(500) NOT NULL,
  ruc_id VARCHAR(64) NULL,
  address TEXT NULL,
  email VARCHAR(255) NULL,
  contact_name VARCHAR(255) NULL,
  phone VARCHAR(64) NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_app_companies_active_name ON app_companies (lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_app_companies_created ON app_companies (created_at DESC) WHERE deleted_at IS NULL;
`;

const SQL_EMAIL_NOTIFICATIONS = `
CREATE TABLE IF NOT EXISTS app_email_config (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  from_email VARCHAR(255) NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  provider VARCHAR(32) NOT NULL DEFAULT 'gmail',
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_email_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS app_email_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  events JSONB NOT NULL DEFAULT '["manual_control","process_start","process_cancel","tracking_start","phase_complete","tracking_complete","sampling","ethylene_no_supply"]'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_email_group_recipients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES app_email_groups(id) ON DELETE CASCADE,
  email VARCHAR(255) NOT NULL,
  UNIQUE (group_id, email)
);

CREATE TABLE IF NOT EXISTS app_email_group_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES app_email_groups(id) ON DELETE CASCADE,
  device_id VARCHAR(64) NOT NULL,
  UNIQUE (group_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_app_email_group_devices_device ON app_email_group_devices (device_id);
`;

const SQL_CONTROL_AUTOMATION_CONFIG = `
CREATE TABLE IF NOT EXISTS app_control_automation_config (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ripening_co2_ventilation_220 BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_control_automation_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
`;

const SQL_DEVICE_ETHYLENE_CONFIG = `
CREATE TABLE IF NOT EXISTS app_device_ethylene_config (
  device_id TEXT PRIMARY KEY,
  injection_multiplier NUMERIC(6,2) NOT NULL DEFAULT 1 CHECK (injection_multiplier > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES app_users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_app_device_ethylene_config_updated ON app_device_ethylene_config (updated_at DESC);
`;

/** Canal de control por dispositivo: estándar (Túnel/TermoKing) o RS485 API perfil 9918. */
const SQL_DEVICE_CONTROL_CHANNEL = `
CREATE TABLE IF NOT EXISTS app_device_control_channel (
  device_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'standard'
    CHECK (channel IN ('standard', 'rs485_madurador')),
  api_base TEXT NULL,
  bus_dir TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES app_users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_app_device_control_channel_channel
  ON app_device_control_channel (channel);
CREATE INDEX IF NOT EXISTS idx_app_device_control_channel_updated
  ON app_device_control_channel (updated_at DESC);
`;

/** Bitácora de control (separada de params JSONB de sesión). */
const SQL_CONTROL_BITACORA = `
CREATE TABLE IF NOT EXISTS app_control_bitacora (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at TIMESTAMPTZ NOT NULL,
  device_id VARCHAR(128) NOT NULL,
  session_id UUID NULL REFERENCES app_device_control_sessions(id) ON DELETE SET NULL,
  tracking_id UUID NULL REFERENCES app_ripening_processes(id) ON DELETE SET NULL,
  source VARCHAR(64) NOT NULL DEFAULT 'control',
  action VARCHAR(96) NOT NULL,
  kind VARCHAR(64) NULL,
  process_type VARCHAR(32) NULL,
  summary TEXT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_email VARCHAR(320) NULL,
  legacy_key VARCHAR(240) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bitacora_device_time
  ON app_control_bitacora (device_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_bitacora_time
  ON app_control_bitacora (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_bitacora_session
  ON app_control_bitacora (session_id, occurred_at DESC)
  WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bitacora_tracking
  ON app_control_bitacora (tracking_id, occurred_at DESC)
  WHERE tracking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bitacora_action
  ON app_control_bitacora (action, occurred_at DESC);
`;

/** Inventario local + samples de telemetría (respaldo si falla Madurador). */
const SQL_DEVICE_REGISTRY = `
CREATE TABLE IF NOT EXISTS app_device_registry (
  device_id VARCHAR(128) PRIMARY KEY,
  empresa_identificador VARCHAR(64) NULL,
  fleet_keys TEXT[] NOT NULL DEFAULT '{}',
  display_name VARCHAR(255) NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at TIMESTAMPTZ NULL,
  last_online_at TIMESTAMPTZ NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  upstream_fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source VARCHAR(64) NOT NULL DEFAULT 'madurador',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_device_registry_empresa
  ON app_device_registry (empresa_identificador);
CREATE INDEX IF NOT EXISTS idx_device_registry_last_seen
  ON app_device_registry (last_seen_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_device_registry_fetched
  ON app_device_registry (upstream_fetched_at DESC);

CREATE TABLE IF NOT EXISTS app_device_telemetry_samples (
  id BIGSERIAL PRIMARY KEY,
  device_id VARCHAR(128) NOT NULL REFERENCES app_device_registry(device_id) ON DELETE CASCADE,
  sampled_at TIMESTAMPTZ NOT NULL,
  metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  source VARCHAR(64) NOT NULL DEFAULT 'madurador_list',
  UNIQUE (device_id, sampled_at, source)
);
CREATE INDEX IF NOT EXISTS idx_telemetry_device_time
  ON app_device_telemetry_samples (device_id, sampled_at DESC);
`;

/** Instalación / cambio de balón de etileno + prueba de calibración. */
const SQL_ETHYLENE_INSTALLATIONS = `
CREATE TABLE IF NOT EXISTS app_ethylene_installations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id VARCHAR(128) NOT NULL,
  user_id UUID NULL REFERENCES app_users(id) ON DELETE SET NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'documented',
  notes TEXT NULL,
  flowmeter_lpm NUMERIC(8,2) NULL,
  test_target_ppm NUMERIC(6,2) NULL,
  test_started_at TIMESTAMPTZ NULL,
  test_completed_at TIMESTAMPTZ NULL,
  test_elapsed_seconds INT NULL,
  test_total_injection_seconds NUMERIC(12,2) NOT NULL DEFAULT 0,
  test_baseline_ppm NUMERIC(8,2) NULL,
  test_final_ppm NUMERIC(8,2) NULL,
  test_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  notified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eth_install_device_time
  ON app_ethylene_installations (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eth_install_status
  ON app_ethylene_installations (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS app_ethylene_installation_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id UUID NOT NULL REFERENCES app_ethylene_installations(id) ON DELETE CASCADE,
  kind VARCHAR(32) NOT NULL,
  file_path VARCHAR(1024) NOT NULL,
  original_name VARCHAR(512) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eth_install_photos
  ON app_ethylene_installation_photos (installation_id);

CREATE TABLE IF NOT EXISTS app_ethylene_installation_doses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id UUID NOT NULL REFERENCES app_ethylene_installations(id) ON DELETE CASCADE,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dose_ppm NUMERIC(8,2) NOT NULL,
  physical_dato NUMERIC(8,2) NULL,
  reading_before NUMERIC(8,2) NULL,
  reading_after NUMERIC(8,2) NULL,
  injection_seconds NUMERIC(10,2) NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_eth_install_doses
  ON app_ethylene_installation_doses (installation_id, occurred_at ASC);
`;

/** Actualiza CHECK de role para incluir superadmin */
async function migrateRoleConstraint(client) {
  await client.query(`
    ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
  `);
  await client.query(`
    ALTER TABLE app_users ADD CONSTRAINT app_users_role_check
      CHECK (role IN ('superadmin', 'admin', 'operator', 'viewer'));
  `);
}

export async function runMigrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(SQL_INITIAL);
    await client.query(SQL_ALTER);
    await client.query(SQL_UI_PREFERENCES);
    await client.query(SQL_CATALOG);
    await client.query(SQL_RECIPE_SYSTEM);
    await client.query(SQL_RECIPE_VISUAL);
    await client.query(SQL_RECIPE_OWNER);
    await client.query(SQL_CATALOG_I18N);
    await client.query(SQL_DEVICE_NAMES);
    await client.query(SQL_PROCESS_FOLLOW);
    await client.query(SQL_RIPENING_PROCESSES);
    await client.query(SQL_DEVICE_CONTROL);
    await client.query(SQL_DEVICE_CONTROL_CANCEL_META);
    await client.query(SQL_DEVICE_CONTROL_ARCHIVE);
    await client.query(SQL_TUNNEL_COMMAND_JOBS);
    await client.query(SQL_AUDIT);
    await client.query(SQL_COMPANIES);
    await client.query(SQL_ALARM_CODES);
    await client.query(SQL_EMAIL_NOTIFICATIONS);
    await client.query(SQL_CONTROL_AUTOMATION_CONFIG);
    await client.query(SQL_DEVICE_ETHYLENE_CONFIG);
    await client.query(SQL_DEVICE_CONTROL_CHANNEL);
    await client.query(SQL_CONTROL_BITACORA);
    await client.query(SQL_DEVICE_REGISTRY);
    await client.query(SQL_ETHYLENE_INSTALLATIONS);
    await migrateRoleConstraint(client);
    await client.query('COMMIT');
    console.log('[migrate] OK');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

if (process.argv[1]?.endsWith('migrate.js')) {
  runMigrate()
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
