import { pool } from './db.js';
import {
  CONTROL_CHANNEL_RS485,
  CONTROL_CHANNEL_STANDARD,
  TIPO_DATO_EQUIVALENCES,
} from './rs485MaduradorCommandMap.js';

let cache = new Map();
let cacheAt = 0;
const CACHE_MS = 5_000;
/** Set síncrono de IMEIs en canal RS485 (para isAutomatedControlDeviceId). */
const rs485DeviceIds = new Set();

function syncRs485SetFromMap(map) {
  rs485DeviceIds.clear();
  for (const [id, row] of map.entries()) {
    if (row?.channel === CONTROL_CHANNEL_RS485) rs485DeviceIds.add(id);
  }
}

/** ¿Este IMEI está configurado en canal RS485? (sync, cache en memoria). */
export function isRs485MaduradorDeviceIdSync(deviceId) {
  const id = String(deviceId || '').trim();
  return Boolean(id && rs485DeviceIds.has(id));
}

export function listRs485MaduradorDeviceIdsSync() {
  return [...rs485DeviceIds];
}

function defaultRs485ApiBase() {
  return String(
    process.env.RS485_MADURADOR_API_BASE ||
      process.env.MADURADOR_RS485_API_BASE ||
      'http://161.132.53.51:19702'
  ).replace(/\/$/, '');
}

export function normalizeControlChannel(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === CONTROL_CHANNEL_RS485 || v === 'rs485' || v === '9918' || v === 'madurador_rs485') {
    return CONTROL_CHANNEL_RS485;
  }
  return CONTROL_CHANNEL_STANDARD;
}

export function normalizeDeviceControlChannelRow(row) {
  const deviceId = String(row?.device_id ?? '').trim();
  const channel = normalizeControlChannel(row?.channel);
  const apiBase = row?.api_base != null && String(row.api_base).trim()
    ? String(row.api_base).trim().replace(/\/$/, '')
    : null;
  const busDir = row?.bus_dir != null && String(row.bus_dir).trim()
    ? String(row.bus_dir).trim()
    : null;
  return {
    device_id: deviceId,
    channel,
    api_base: apiBase,
    bus_dir: busDir,
    updated_at: row?.updated_at ?? null,
    updated_by: row?.updated_by ?? null,
    effective_api_base: apiBase || defaultRs485ApiBase(),
  };
}

export function invalidateDeviceControlChannelCache() {
  cache = new Map();
  cacheAt = 0;
  rs485DeviceIds.clear();
}

export async function loadDeviceControlChannelMap({ bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && cache && now - cacheAt < CACHE_MS) {
    return cache;
  }
  const { rows } = await pool.query(
    `SELECT device_id, channel, api_base, bus_dir, updated_at, updated_by
     FROM app_device_control_channel
     ORDER BY device_id ASC`
  );
  const map = new Map();
  for (const row of rows) {
    const normalized = normalizeDeviceControlChannelRow(row);
    if (normalized.device_id) map.set(normalized.device_id, normalized);
  }
  cache = map;
  cacheAt = now;
  syncRs485SetFromMap(map);
  return map;
}

/** Precarga al arrancar el API. */
export async function warmDeviceControlChannelCache() {
  try {
    await loadDeviceControlChannelMap({ bypassCache: true });
  } catch (e) {
    console.warn('[device-control-channel] warm cache', e.message);
  }
}

export async function getDeviceControlChannel(deviceId) {
  const id = String(deviceId || '').trim();
  if (!id) return null;
  const map = await loadDeviceControlChannelMap();
  return map.get(id) ?? null;
}

export async function isRs485MaduradorChannel(deviceId) {
  const row = await getDeviceControlChannel(deviceId);
  return row?.channel === CONTROL_CHANNEL_RS485;
}

export async function listDeviceControlChannels() {
  const map = await loadDeviceControlChannelMap({ bypassCache: true });
  return [...map.values()];
}

/**
 * Lista dispositivos del registro + configs de canal (superadmin).
 */
export async function listDevicesWithControlChannels() {
  const [channels, registry] = await Promise.all([
    listDeviceControlChannels(),
    pool.query(
      `SELECT device_id, display_name, empresa_identificador, last_seen_at, last_online_at, fleet_keys
       FROM app_device_registry
       ORDER BY last_seen_at DESC NULLS LAST
       LIMIT 2000`
    ),
  ]);

  const byId = new Map();
  for (const row of registry.rows) {
    const id = String(row.device_id || '').trim();
    if (!id) continue;
    byId.set(id, {
      device_id: id,
      display_name: row.display_name || null,
      empresa_identificador: row.empresa_identificador || null,
      last_seen_at: row.last_seen_at || null,
      last_online_at: row.last_online_at || null,
      fleet_keys: row.fleet_keys || [],
      channel: CONTROL_CHANNEL_STANDARD,
      api_base: null,
      bus_dir: null,
      effective_api_base: defaultRs485ApiBase(),
      updated_at: null,
      updated_by: null,
      configured: false,
    });
  }

  for (const ch of channels) {
    const existing = byId.get(ch.device_id);
    if (existing) {
      Object.assign(existing, {
        channel: ch.channel,
        api_base: ch.api_base,
        bus_dir: ch.bus_dir,
        effective_api_base: ch.effective_api_base,
        updated_at: ch.updated_at,
        updated_by: ch.updated_by,
        configured: true,
      });
    } else {
      byId.set(ch.device_id, {
        device_id: ch.device_id,
        display_name: null,
        empresa_identificador: null,
        last_seen_at: null,
        last_online_at: null,
        fleet_keys: [],
        channel: ch.channel,
        api_base: ch.api_base,
        bus_dir: ch.bus_dir,
        effective_api_base: ch.effective_api_base,
        updated_at: ch.updated_at,
        updated_by: ch.updated_by,
        configured: true,
      });
    }
  }

  const data = [...byId.values()].sort((a, b) => a.device_id.localeCompare(b.device_id));
  return {
    data,
    default_rs485_api_base: defaultRs485ApiBase(),
    equivalences: TIPO_DATO_EQUIVALENCES,
  };
}

export async function upsertDeviceControlChannel(deviceId, patch, updatedBy = null) {
  const id = String(deviceId || '').trim();
  if (!id) throw new Error('deviceId required');

  const channel = normalizeControlChannel(patch?.channel);
  let apiBase = null;
  if (patch?.api_base != null && String(patch.api_base).trim()) {
    apiBase = String(patch.api_base).trim().replace(/\/$/, '');
  }
  let busDir = null;
  if (patch?.bus_dir != null && String(patch.bus_dir).trim()) {
    busDir = String(patch.bus_dir).trim();
  }

  // Si vuelve a estándar sin overrides, eliminar fila (default implícito).
  if (channel === CONTROL_CHANNEL_STANDARD && !apiBase && !busDir) {
    await pool.query(`DELETE FROM app_device_control_channel WHERE device_id = $1`, [id]);
    rs485DeviceIds.delete(id);
    if (cache?.has?.(id)) cache.delete(id);
    return normalizeDeviceControlChannelRow({
      device_id: id,
      channel: CONTROL_CHANNEL_STANDARD,
      api_base: null,
      bus_dir: null,
    });
  }

  const { rows } = await pool.query(
    `INSERT INTO app_device_control_channel (device_id, channel, api_base, bus_dir, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (device_id) DO UPDATE SET
       channel = EXCLUDED.channel,
       api_base = EXCLUDED.api_base,
       bus_dir = EXCLUDED.bus_dir,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by
     RETURNING device_id, channel, api_base, bus_dir, updated_at, updated_by`,
    [id, channel, apiBase, busDir, updatedBy]
  );
  const normalized = normalizeDeviceControlChannelRow(rows[0]);
  if (normalized.channel === CONTROL_CHANNEL_RS485) rs485DeviceIds.add(id);
  else rs485DeviceIds.delete(id);
  if (cache) cache.set(id, normalized);
  return normalized;
}

export async function deleteDeviceControlChannel(deviceId) {
  const id = String(deviceId || '').trim();
  if (!id) throw new Error('deviceId required');
  await pool.query(`DELETE FROM app_device_control_channel WHERE device_id = $1`, [id]);
  rs485DeviceIds.delete(id);
  if (cache?.has?.(id)) cache.delete(id);
}

export { defaultRs485ApiBase, CONTROL_CHANNEL_STANDARD, CONTROL_CHANNEL_RS485 };
