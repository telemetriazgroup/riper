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
 * @param {string} imei
 * @param {object} body — { cmd, … } o { commands: […] }
 * @param {{ apiBase?: string|null, busDir?: string|null }} [opts]
 */
export async function postRs485MaduradorCommand(imei, body, opts = {}) {
  const id = String(imei || '').trim();
  if (!id) throw new Error('imei required');
  if (!body || typeof body !== 'object') throw new Error('command body required');

  const base = String(opts.apiBase || defaultRs485ApiBase()).replace(/\/$/, '');
  const url = `${base}/api/madurador/command`;
  const payload = { imei: id, ...body };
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
    const err = new Error(
      `rs485 madurador upstream ${r.status}${parsed?.error || parsed?.message ? `: ${parsed.error || parsed.message}` : ''}`
    );
    err.status = r.status;
    err.url = url;
    err.body = parsed;
    throw err;
  }

  return { ok: true, url, status: r.status, body: parsed, channel: CONTROL_CHANNEL_RS485 };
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
