/**
 * Cliente API perfil 9918 (control_madurador.md):
 * POST {base}/api/madurador/command con imei + cmd.
 */
import { noteImeiCommandSent } from './deviceCommandLedger.js';
import { getDeviceControlChannel, defaultRs485ApiBase } from './deviceControlChannel.js';
import { CONTROL_CHANNEL_RS485, mapTipoDatoToRs485 } from './rs485MaduradorCommandMap.js';

function timeoutSignal(ms = 20000) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(ms)
    : undefined;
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

  const base = String(opts.apiBase || defaultRs485ApiBase()).replace(/\/$/, '');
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
