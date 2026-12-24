/**
 * Cliente API perfil 9918 (control_madurador.md):
 * POST {base}/api/madurador/command con imei + cmd.
 * GET  {base}/api/madurador/pget?imei=… para lecturas/setpoints.
 */
import { noteImeiCommandSent } from './deviceCommandLedger.js';
import { getDeviceControlChannel, defaultRs485ApiBase } from './deviceControlChannel.js';
import { CONTROL_CHANNEL_RS485, mapTipoDatoToRs485 } from './rs485MaduradorCommandMap.js';

function timeoutSignal(ms = 20000) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(ms)
    : undefined;
}

function resolveApiBase(opts = {}) {
  return String(opts.apiBase || defaultRs485ApiBase()).replace(/\/$/, '');
}

/**
 * POST único con `cmd` (la API 9918 en :19702 exige `cmd` top-level;
 * el array `commands` solo no pasa — 422 Field required).
 * Si llega `{ commands: [...] }` sin `cmd`, envía cada ítem en serie.
 *
 * @param {string} imei
 * @param {object} body — { cmd, … } o { commands: […] }
 * @param {{ apiBase?: string|null, busDir?: string|null }} [opts]
 */
export async function postRs485MaduradorCommand(imei, body, opts = {}) {
  const id = String(imei || '').trim();
  if (!id) throw new Error('imei required');
  if (!body || typeof body !== 'object') throw new Error('command body required');

  const list = Array.isArray(body.commands) ? body.commands.filter((c) => c && typeof c === 'object') : null;
  if (list && list.length > 0 && body.cmd == null) {
    const results = [];
    for (const item of list) {
      results.push(await postRs485MaduradorCommand(imei, item, opts));
    }
    return {
      ok: true,
      url: results[0]?.url ?? null,
      status: 200,
      body: { ok: true, count: results.length, sequential: true, items: results.map((r) => r.body) },
      results,
      requests: results.map((r) => r.request),
      channel: CONTROL_CHANNEL_RS485,
    };
  }

  const base = resolveApiBase(opts);
  const url = `${base}/api/madurador/command`;
  const { commands: _ignoredCommands, ...rest } = body;
  void _ignoredCommands;
  const payload = { imei: id, ...rest };
  if (opts.busDir) payload.dir = String(opts.busDir).trim();

  const r = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: timeoutSignal(20000),
  });

  const text = await r.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  if (!r.ok) {
    const detailMsg =
      parsed?.detail != null
        ? typeof parsed.detail === 'string'
          ? parsed.detail
          : JSON.stringify(parsed.detail).slice(0, 400)
        : parsed?.error || parsed?.message || '';
    const err = new Error(
      `rs485 madurador upstream ${r.status}${detailMsg ? `: ${detailMsg}` : ''}`
    );
    err.status = r.status;
    err.url = url;
    err.body = parsed;
    err.requestPayload = payload;
    throw err;
  }

  return {
    ok: true,
    url,
    status: r.status,
    body: parsed,
    request: payload,
    channel: CONTROL_CHANNEL_RS485,
  };
}

/**
 * Lectura PGet del perfil 9918 (setpoints + sensores del madurador RS485).
 * @param {string} imei
 * @param {{ apiBase?: string|null }} [opts]
 */
export async function fetchRs485Pget(imei, opts = {}) {
  const id = String(imei || '').trim();
  if (!id) return null;
  const base = resolveApiBase(opts);
  const url = `${base}/api/madurador/pget?imei=${encodeURIComponent(id)}`;
  const r = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: timeoutSignal(15000),
  });
  const text = await r.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  if (!r.ok) {
    const err = new Error(`rs485 pget ${r.status}`);
    err.status = r.status;
    err.url = url;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

/**
 * Extrae setpoints/lecturas útiles del PGet 9918.
 * p_humedad_sp=254 suele significar “sin setpoint reefer” → null.
 */
export function readRs485PgetValues(pget) {
  if (!pget || typeof pget !== 'object') {
    return {
      tempSp: null,
      humSp: null,
      co2Sp: null,
      ethyleneNow: null,
      ethyleneSp: null,
      humReading: null,
      co2Reading: null,
      tempSupply: null,
      tempReturn: null,
      raw: null,
    };
  }

  const byKey = new Map();
  if (Array.isArray(pget.fields)) {
    for (const f of pget.fields) {
      if (f && f.key != null) byKey.set(String(f.key), f.value);
    }
  }

  const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const field = (key) => num(byKey.has(key) ? byKey.get(key) : pget[key]);

  let humSp = field('p_humedad_sp');
  if (humSp != null && (humSp > 100 || humSp < 0)) humSp = null;
  if (humSp == null) {
    const madHum = field('hum_sp');
    if (madHum != null && madHum >= 0 && madHum <= 100) humSp = madHum;
  }

  let co2Sp = field('p_co2_sp');
  if (co2Sp == null) co2Sp = field('co2_sp');

  return {
    tempSp: field('t_setpoint'),
    humSp,
    co2Sp,
    ethyleneNow: field('ppm_now') ?? num(pget.ppm_now),
    ethyleneSp: field('ppm_sp'),
    humReading: field('p_humedad'),
    co2Reading: field('p_co2') ?? num(pget.p_co2),
    tempSupply: field('t_suministro') ?? num(pget.t_suministro),
    tempReturn: field('t_retorno') ?? num(pget.t_retorno),
    raw: pget,
  };
}

/**
 * Si el IMEI tiene canal RS485, envía la equivalencia tipo/dato.
 * @returns {Promise<object|null>} resultado o null si debe usar el canal estándar
 */
export async function maybeSendViaRs485(imei, tipo, dato) {
  const id = String(imei || '').trim();
  if (!id) return null;

  const cfg = await getDeviceControlChannel(id);
  if (!cfg || cfg.channel !== CONTROL_CHANNEL_RS485) return null;

  const mapped = mapTipoDatoToRs485(tipo, dato);
  if (!mapped) {
    const err = new Error(`rs485 map failed for tipo=${tipo} dato=${dato}`);
    err.code = 'rs485_map_failed';
    throw err;
  }

  if (mapped.unsupported || !mapped.payload) {
    // No romper automatización (p. ej. defrost): se omite con aviso.
    console.warn('[rs485] comando sin equivalente', id, 'tipo', tipo, 'dato', dato, mapped.label);
    noteImeiCommandSent(id, {
      tipo: Number(tipo),
      dato: Number(dato),
      url: null,
      channel: CONTROL_CHANNEL_RS485,
      label: mapped.label,
      skipped: true,
    });
    return {
      ok: true,
      skipped: true,
      unsupported: true,
      url: null,
      status: 200,
      body: { skipped: true, reason: mapped.label },
      tipo: Number(tipo),
      dato: Number(dato),
      label: mapped.label,
      channel: CONTROL_CHANNEL_RS485,
    };
  }

  // Telemetría viva: misma regla que el canal estándar (evita órdenes a equipos offline).
  const { assertLiveTelemetryForCommand } = await import('./commandTelemetryGate.js');
  await assertLiveTelemetryForCommand(id);

  const formatted = Number(dato);
  const sent = await postRs485MaduradorCommand(id, mapped.payload, {
    apiBase: cfg.effective_api_base || cfg.api_base,
    busDir: cfg.bus_dir,
  });

  noteImeiCommandSent(id, {
    tipo: Number(tipo),
    dato: Number.isFinite(formatted) ? formatted : dato,
    url: sent.url,
    channel: CONTROL_CHANNEL_RS485,
    label: mapped.label,
  });

  return {
    ...sent,
    tipo: Number(tipo),
    dato: Number.isFinite(formatted) ? formatted : dato,
    label: mapped.label,
    channel: CONTROL_CHANNEL_RS485,
  };
}
