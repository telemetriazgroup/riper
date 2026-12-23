/**
 * Seguimiento de Ripening en canal RS485 (API perfil 9918).
 * - Evalúa todos los setpoints y reenvía solo los que falten (lote TW anidado).
 * - Etileno: lectura cada 60 s; inyección RELE con cooldown 180 s desde el último envío.
 */
import { fetchDeviceRowByImei, readTelemetryField } from './tunnelCommandTelemetry.js';
import { controlParamNumber } from './controlProcessParams.js';
import { getDeviceControlChannel } from './deviceControlChannel.js';
import { postRs485MaduradorCommand } from './rs485MaduradorClient.js';
import { clampEthyleneDose, resolveEthyleneReading, applyEthyleneReadingToMeta, recordEthyleneDose } from './ethyleneReading.js';
import { noteImeiCommandSent } from './deviceCommandLedger.js';

export const RS485_SETPOINT_VERIFY_MS = 45 * 1000;
export const RS485_ETHYLENE_MONITOR_MS = 60 * 1000;
export const RS485_ETHYLENE_INJECT_COOLDOWN_MS = 180 * 1000;
export const RS485_SETPOINT_TOL_TEMP = 0.35;
export const RS485_SETPOINT_TOL_HUM = 2;
export const RS485_SETPOINT_TOL_CO2 = 0.35;

function nowIso() {
  return new Date().toISOString();
}

function msFromNow(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function valuesMatch(actual, target, tol) {
  if (actual == null || target == null) return false;
  return Math.abs(Number(actual) - Number(target)) <= tol;
}

async function postWithDirFallback(imei, body, opts) {
  try {
    return await postRs485MaduradorCommand(imei, body, opts);
  } catch (e) {
    if (opts?.busDir) {
      console.warn('[rs485-ripening] reintento sin dir', imei, e.message);
      return postRs485MaduradorCommand(imei, body, { ...opts, busDir: null });
    }
    throw e;
  }
}

/**
 * Arma POSTs para setpoints faltantes.
 * Múltiples cambios de reefer van en UN solo `cmd: TW` con varios `writes`
 * (formato API 9918), p. ej.:
 *   { imei, cmd: "TW", writes: [{ idx:0, value:20.1, div:100 }, { idx:8, value:1, div:1 }] }
 * Temp (idx 0) primero; CO₂ exige AFAM+ (idx 9=2) antes.
 * SET_PPM_* / RIPENER_RUN van en POSTs siguientes (cada uno con su `cmd`).
 */
export function buildRs485SetpointCommands({
  tempTarget,
  humTarget,
  co2Target,
  ethyleneTarget,
  durationHours,
  needTemp,
  needHum,
  needCo2,
  includeRipenerRun,
}) {
  const commands = [];
  const writes = [];

  if (needTemp && tempTarget != null && Number.isFinite(Number(tempTarget))) {
    writes.push({ idx: 0, value: Number(Number(tempTarget).toFixed(1)), div: 100 });
  }
  if (needCo2 && co2Target != null && Number.isFinite(Number(co2Target))) {
    writes.push({ idx: 9, value: 2, div: 1 });
    writes.push({ idx: 3, value: Number(Number(co2Target).toFixed(1)), div: 100 });
  }
  if (needHum && humTarget != null && Number.isFinite(Number(humTarget))) {
    const hum = Math.round(Math.min(100, Math.max(0, Number(humTarget))));
    writes.push({ idx: 8, value: 1, div: 1 });
    writes.push({ idx: 4, value: hum, div: 100 });
  }

  if (writes.length) {
    commands.push({ cmd: 'TW', writes });
  }

  if (ethyleneTarget != null && Number.isFinite(Number(ethyleneTarget)) && Number(ethyleneTarget) >= 0) {
    commands.push({ cmd: 'SET_PPM_SP', value: Math.round(Number(ethyleneTarget)) });
  }

  if (Number.isFinite(durationHours) && durationHours > 0) {
    const hours = Math.min(254, Math.max(0, Math.floor(durationHours)));
    const mins = Math.min(59, Math.max(0, Math.round((durationHours - hours) * 60)));
    commands.push({ cmd: 'SET_PPM_HDURATION', value: hours });
    commands.push({ cmd: 'SET_PPM_MDURATION', value: mins });
  }

  if (includeRipenerRun) {
    commands.push({ cmd: 'RIPENER_RUN' });
  }

  return commands;
}

/**
 * @returns {{ auto, events }}
 */
export async function tickRs485Ripening(ctx, params, auto, { patchAutomation }) {
  const imei = String(ctx.device_id || '').trim();
  const events = [];
  let next = { ...auto, mode: auto.mode === 'sequential' ? 'rs485_track' : auto.mode || 'rs485_track' };

  const tempTarget = controlParamNumber(params, 'setPoint', 'set_point');
  const humTargetRaw = controlParamNumber(params, 'humiditySetPoint', 'humidity_set_point');
  const humTarget = humTargetRaw != null ? Math.round(humTargetRaw) : null;
  const co2Target = controlParamNumber(params, 'co2', 'co2_limit');
  const ethyleneTarget = controlParamNumber(params, 'ethylene', 'ethylene_injection_programmed');
  const durationH = Number(params?.durationHours ?? params?.duration_hours);

  const cfg = await getDeviceControlChannel(imei);
  const opts = {
    apiBase: cfg?.effective_api_base || cfg?.api_base,
    busDir: cfg?.bus_dir,
  };

  const row = await fetchDeviceRowByImei(imei, cfg?.empresa_identificador);
  const actualTemp = readTelemetryField(row, 'set_point');
  const actualHum = readTelemetryField(row, 'humidity_set_point');
  const actualCo2 = readTelemetryField(row, 'set_point_co2');
  const ethyleneRaw = readTelemetryField(row, 'campo_1');

  const tempOk =
    tempTarget == null || valuesMatch(actualTemp, tempTarget, RS485_SETPOINT_TOL_TEMP);
  const humOk = humTarget == null || valuesMatch(actualHum, humTarget, RS485_SETPOINT_TOL_HUM);
  const co2Ok = co2Target == null || valuesMatch(actualCo2, co2Target, RS485_SETPOINT_TOL_CO2);

  events.push({
    action: 'rs485_check_setpoints',
    channel: 'rs485_madurador',
    targets: { temp: tempTarget, hum: humTarget, co2: co2Target, ethylene: ethyleneTarget },
    actual: { temp: actualTemp, hum: actualHum, co2: actualCo2, ethylene: ethyleneRaw },
    ok: { temp: tempOk, hum: humOk, co2: co2Ok },
  });

  const needTemp = !tempOk && tempTarget != null;
  const needHum = !humOk && humTarget != null;
  const needCo2 = !co2Ok && co2Target != null;
  const setpointsOk = tempOk && humOk && co2Ok;
  const includeRipenerRun = !next.rs485RipenerArmed;

  if (needTemp || needHum || needCo2 || includeRipenerRun) {
    const commands = buildRs485SetpointCommands({
      tempTarget,
      humTarget,
      co2Target,
      ethyleneTarget,
      durationHours: durationH,
      needTemp,
      needHum,
      needCo2,
      includeRipenerRun,
    });

    if (commands.length) {
      const requestBody = commands.length === 1 ? commands[0] : { commands };
      try {
        const sent = await postWithDirFallback(imei, requestBody, opts);
        noteImeiCommandSent(imei, {
          channel: 'rs485_madurador',
          label: 'rs485_setpoint_batch',
          url: sent.url,
        });
        events.push({
          action: 'rs485_send_setpoint_batch',
          channel: 'rs485_madurador',
          commands,
          missing: { temp: needTemp, hum: needHum, co2: needCo2 },
          includeRipenerRun,
          url: sent.url,
          status: sent.status ?? 200,
          request: sent.requests ?? sent.request ?? { imei, ...requestBody },
          response: sent.body,
          analysisEs:
            'RS485: setpoints enviados (TW anidado + SET/RIPENER en serie; API exige cmd por POST)' +
            (includeRipenerRun ? ' + RIPENER_RUN' : '') +
            '.',
        });
        if (includeRipenerRun) {
          next = {
            ...next,
            rs485RipenerArmed: true,
            rs485RipenerArmedAt: nowIso(),
          };
        }
        next = {
          ...next,
          rs485LastSetpointBatchAt: nowIso(),
          setpointBatchAttempts: (Number(next.setpointBatchAttempts) || 0) + 1,
          nextActionAt: msFromNow(RS485_SETPOINT_VERIFY_MS),
        };
      } catch (e) {
        events.push({
          action: 'rs485_send_setpoint_batch_error',
          message: String(e.message),
          channel: 'rs485_madurador',
          commands,
          url: e.url ?? null,
          status: e.status ?? null,
          request: e.requestPayload ?? { imei, ...requestBody },
          response: e.body ?? null,
          analysisEs: String(e.message),
        });
        // No bloquear: reintentar pronto; RIPENER_RUN se reintenta si sigue sin armar.
        next = {
          ...next,
          nextActionAt: msFromNow(30 * 1000),
        };
      }

      await patchAutomation(() => ({ ...next, newEvents: events }));
      return { auto: next, events };
    }
  }

  // Setpoints OK → seguimiento de etileno cada minuto, con cooldown 180 s post-inyección.
  let eth = { ...(next.ethylene ?? {}) };
  const resolved = resolveEthyleneReading(ethyleneRaw, eth);
  eth = applyEthyleneReadingToMeta(eth, resolved);
  const effective = resolved.effective;

  events.push({
    action: resolved.ignoredZero ? 'ethylene_read_ignored_zero' : 'ethylene_read',
    value: ethyleneRaw,
    effective,
    ignoredZero: resolved.ignoredZero,
    target: ethyleneTarget,
    channel: 'rs485_madurador',
    analysisEs: 'RS485: comparación con lectura automática (sin poll tipo 0).',
  });

  if (ethyleneTarget == null || ethyleneTarget <= 0) {
    next = {
      ...next,
      mode: 'rs485_track',
      phase: 'ethylene',
      ethylene: eth,
      nextActionAt: msFromNow(RS485_ETHYLENE_MONITOR_MS),
    };
    await patchAutomation(() => ({ ...next, newEvents: events }));
    return { auto: next, events };
  }

  if (effective != null && effective >= ethyleneTarget - 0.5) {
    events.push({
      action: 'ethylene_skip_dose',
      reason: 'at_target',
      effective,
      target: ethyleneTarget,
      channel: 'rs485_madurador',
    });
    next = {
      ...next,
      mode: 'rs485_track',
      phase: 'ethylene',
      ethylene: { ...eth, lastReading: effective },
      nextActionAt: msFromNow(RS485_ETHYLENE_MONITOR_MS),
    };
    await patchAutomation(() => ({ ...next, newEvents: events }));
    return { auto: next, events };
  }

  const lastDoseMs = eth.lastDoseAt ? new Date(eth.lastDoseAt).getTime() : 0;
  const sinceDose = lastDoseMs ? Date.now() - lastDoseMs : Infinity;
  const cooldownLeft = Math.max(0, RS485_ETHYLENE_INJECT_COOLDOWN_MS - sinceDose);

  if (cooldownLeft > 0) {
    events.push({
      action: 'ethylene_inject_cooldown',
      channel: 'rs485_madurador',
      cooldownMs: RS485_ETHYLENE_INJECT_COOLDOWN_MS,
      remainingMs: cooldownLeft,
      lastDoseAt: eth.lastDoseAt,
      effective,
      target: ethyleneTarget,
      analysisEs: `RS485: esperando ${Math.ceil(cooldownLeft / 1000)} s desde la última inyección (mín. 180 s).`,
    });
    next = {
      ...next,
      mode: 'rs485_track',
      phase: 'ethylene',
      ethylene: eth,
      nextActionAt: msFromNow(Math.min(cooldownLeft, RS485_ETHYLENE_MONITOR_MS)),
    };
    await patchAutomation(() => ({ ...next, newEvents: events }));
    return { auto: next, events };
  }

  if (effective != null && effective < ethyleneTarget - 0.5 && resolved.canInject !== false) {
    const remaining = ethyleneTarget - effective;
    const dose = clampEthyleneDose(remaining >= 10 ? Math.min(30, Math.round(remaining / 2)) : 2);
    if (dose > 0) {
      try {
        const releBody = { cmd: 'RELE', n: 1, t: dose };
        const sent = await postWithDirFallback(imei, releBody, opts);
        noteImeiCommandSent(imei, {
          tipo: 5,
          dato: dose,
          channel: 'rs485_madurador',
          url: sent.url,
          label: `RELE(1,${dose})`,
        });
        eth = recordEthyleneDose(eth, dose, effective);
        events.push({
          action: 'ethylene_tipo5_rs485',
          channel: 'rs485_madurador',
          imei,
          doseLogical: dose,
          datoSent: dose,
          cmd: 'RELE',
          n: 1,
          t: dose,
          effective,
          target: ethyleneTarget,
          url: sent.url,
          status: sent.status ?? 200,
          request: sent.request ?? { imei, ...releBody },
          response: sent.body,
          analysisEs: `RS485: lectura ${effective} ppm < objetivo ${ethyleneTarget} → RELE(1,${dose}). Próxima inyección ≥ 180 s.`,
        });
      } catch (e) {
        events.push({
          action: 'ethylene_dose_error',
          message: String(e.message),
          channel: 'rs485_madurador',
          url: e.url ?? null,
          status: e.status ?? null,
          request: e.requestPayload ?? null,
          response: e.body ?? null,
        });
      }
    }
  } else if (effective == null) {
    events.push({
      action: 'ethylene_await_reading',
      channel: 'rs485_madurador',
      target: ethyleneTarget,
      analysisEs: 'RS485: sin lectura de etileno aún; se reintenta en 60 s.',
    });
  }

  // Revalidar setpoints en el próximo ciclo de etileno (por si se desviaron).
  next = {
    ...next,
    mode: 'rs485_track',
    phase: 'ethylene',
    ethylene: eth,
    nextActionAt: msFromNow(RS485_ETHYLENE_MONITOR_MS),
  };
  await patchAutomation(() => ({ ...next, newEvents: events }));
  return { auto: next, events };
}
