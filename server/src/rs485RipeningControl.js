/**
 * Seguimiento de Ripening en canal RS485 (API perfil 9918).
 *
 * Secuencia obligatoria:
 *  1) Configuración de maduración (SET_PPM_SP / HDURATION / MDURATION)
 *  2) Esperar 1 minuto
 *  3) Lote TW (temp / CO₂ / humedad reefer) + RIPENER_RUN si falta
 *
 * Validación de setpoints y etileno: PGet de la API 9918 (`/api/madurador/pget`),
 * no la telemetría del listado madurador estándar (9051).
 */
import { controlParamNumber } from './controlProcessParams.js';
import { getDeviceControlChannel } from './deviceControlChannel.js';
import {
  postRs485MaduradorCommand,
  fetchRs485Pget,
  readRs485PgetValues,
} from './rs485MaduradorClient.js';
import { clampEthyleneDose, resolveEthyleneReading, applyEthyleneReadingToMeta, recordEthyleneDose } from './ethyleneReading.js';
import { resolveEthyleneDoseForDevice } from './ethyleneDeviceConfig.js';
import { noteImeiCommandSent } from './deviceCommandLedger.js';

export const RS485_SETPOINT_VERIFY_MS = 45 * 1000;
export const RS485_CONFIG_TO_TW_MS = 60 * 1000;
/** Evaluación de etileno en RS485 cada 120 s (canal estándar mantiene su ciclo/180 s). */
export const RS485_ETHYLENE_MONITOR_MS = 120 * 1000;
export const RS485_ETHYLENE_INJECT_COOLDOWN_MS = 120 * 1000;
export const RS485_SETPOINT_TOL_TEMP = 0.35;
export const RS485_SETPOINT_TOL_HUM = 2;
export const RS485_SETPOINT_TOL_CO2 = 0.35;

/**
 * PGet a veces reporta humedad SP = 1% (dato mal sensado / no válido).
 * No debe bloquear etileno ni reenviar TW en bucle.
 */
export function isBogusRs485HumiditySp(value) {
  if (value == null || value === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && Math.round(n) === 1;
}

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

/** Solo configuración de maduración (sin TW). */
export function buildRs485RipeningConfigCommands({ ethyleneTarget, durationHours }) {
  const commands = [];
  if (ethyleneTarget != null && Number.isFinite(Number(ethyleneTarget)) && Number(ethyleneTarget) >= 0) {
    commands.push({ cmd: 'SET_PPM_SP', value: Math.round(Number(ethyleneTarget)) });
  }
  if (Number.isFinite(durationHours) && durationHours > 0) {
    const hours = Math.min(254, Math.max(0, Math.floor(durationHours)));
    const mins = Math.min(59, Math.max(0, Math.round((durationHours - hours) * 60)));
    commands.push({ cmd: 'SET_PPM_HDURATION', value: hours });
    commands.push({ cmd: 'SET_PPM_MDURATION', value: mins });
  }
  return commands;
}

/** Solo escrituras reefer TW (+ RIPENER_RUN opcional). */
export function buildRs485TwCommands({
  tempTarget,
  humTarget,
  co2Target,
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
  if (includeRipenerRun) {
    commands.push({ cmd: 'RIPENER_RUN' });
  }
  return commands;
}

/**
 * Compat: combina config + TW (tests / callers legacy).
 * Preferir buildRs485RipeningConfigCommands + buildRs485TwCommands en el tick.
 */
export function buildRs485SetpointCommands(args) {
  return [
    ...buildRs485RipeningConfigCommands(args),
    ...buildRs485TwCommands(args),
  ];
}

function configSignature({ ethyleneTarget, durationHours }) {
  const eth =
    ethyleneTarget != null && Number.isFinite(Number(ethyleneTarget))
      ? Math.round(Number(ethyleneTarget))
      : null;
  const dur =
    Number.isFinite(durationHours) && durationHours > 0 ? Number(durationHours).toFixed(2) : null;
  return `${eth ?? ''}|${dur ?? ''}`;
}

async function loadPgetReadings(imei, opts) {
  try {
    const pget = await fetchRs485Pget(imei, opts);
    return { ok: true, values: readRs485PgetValues(pget), error: null };
  } catch (e) {
    console.warn('[rs485-ripening] pget failed', imei, e.message);
    return {
      ok: false,
      values: readRs485PgetValues(null),
      error: String(e.message || e),
    };
  }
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

  const sig = configSignature({ ethyleneTarget, durationHours: durationH });
  const configStale = next.rs485ConfigSignature != null && next.rs485ConfigSignature !== sig;
  const needConfig = !next.rs485ConfigSentAt || configStale;

  // ——— Fase 1: configuración maduración (SET_PPM_*) ———
  if (needConfig) {
    const commands = buildRs485RipeningConfigCommands({
      ethyleneTarget,
      durationHours: durationH,
    });
    if (!commands.length) {
      next = {
        ...next,
        rs485ConfigSentAt: nowIso(),
        rs485ConfigSignature: sig,
        nextActionAt: msFromNow(RS485_CONFIG_TO_TW_MS),
      };
      events.push({
        action: 'rs485_config_skipped',
        channel: 'rs485_madurador',
        analysisEs: 'RS485: sin SET_PPM_* (sin etileno/duración); se espera 1 min antes del TW.',
      });
      await patchAutomation(() => ({ ...next, newEvents: events }));
      return { auto: next, events };
    }

    try {
      const requestBody = commands.length === 1 ? commands[0] : { commands };
      const sent = await postWithDirFallback(imei, requestBody, opts);
      noteImeiCommandSent(imei, {
        channel: 'rs485_madurador',
        label: 'rs485_ripening_config',
        url: sent.url,
      });
      events.push({
        action: 'rs485_send_ripening_config',
        channel: 'rs485_madurador',
        commands,
        url: sent.url,
        status: sent.status ?? 200,
        request: sent.requests ?? sent.request ?? { imei, ...requestBody },
        response: sent.body,
        analysisEs:
          'RS485: configuración de maduración enviada (SET_PPM_*). TW se envía tras 1 minuto.',
      });
      next = {
        ...next,
        rs485ConfigSentAt: nowIso(),
        rs485ConfigSignature: sig,
        rs485TwSentAt: null,
        nextActionAt: msFromNow(RS485_CONFIG_TO_TW_MS),
      };
    } catch (e) {
      events.push({
        action: 'rs485_send_ripening_config_error',
        message: String(e.message),
        channel: 'rs485_madurador',
        commands,
        url: e.url ?? null,
        status: e.status ?? null,
        request: e.requestPayload ?? null,
        response: e.body ?? null,
        analysisEs: String(e.message),
      });
      next = { ...next, nextActionAt: msFromNow(30 * 1000) };
    }
    await patchAutomation(() => ({ ...next, newEvents: events }));
    return { auto: next, events };
  }

  // ——— Esperar 1 min entre config y TW ———
  const configAtMs = next.rs485ConfigSentAt ? new Date(next.rs485ConfigSentAt).getTime() : 0;
  const sinceConfig = configAtMs ? Date.now() - configAtMs : Infinity;
  const waitTwLeft = Math.max(0, RS485_CONFIG_TO_TW_MS - sinceConfig);
  const twNeverSent = !next.rs485TwSentAt;

  const pgetLoad = await loadPgetReadings(imei, opts);
  const actual = pgetLoad.values;
  const actualTemp = actual.tempSp;
  const actualHum = actual.humSp;
  const actualCo2 = actual.co2Sp;
  const ethyleneRaw = actual.ethyleneNow;

  const humSpBogus = isBogusRs485HumiditySp(actualHum);
  const humTwAlreadySent = Boolean(next.rs485HumTwSentAt);
  // HR=1 → mal sensado: en rango. Tras un TW de humedad, no volver a exigir HR.
  const humMatched = valuesMatch(actualHum, humTarget, RS485_SETPOINT_TOL_HUM);
  const humOk =
    humTarget == null ||
    humSpBogus ||
    humTwAlreadySent ||
    humMatched;

  const tempOk =
    tempTarget == null || valuesMatch(actualTemp, tempTarget, RS485_SETPOINT_TOL_TEMP);
  const co2Ok = co2Target == null || valuesMatch(actualCo2, co2Target, RS485_SETPOINT_TOL_CO2);
  const setpointsOk = tempOk && humOk && co2Ok;

  events.push({
    action: 'rs485_check_setpoints',
    channel: 'rs485_madurador',
    source: 'rs485_pget',
    pgetOk: pgetLoad.ok,
    pgetError: pgetLoad.error,
    // Campos planos para columnas T° / HR% / ETILENO / CO₂% en bitácora.
    temp: actualTemp,
    humidity: actualHum,
    co2: actualCo2,
    ethylene: ethyleneRaw,
    targets: { temp: tempTarget, hum: humTarget, co2: co2Target, ethylene: ethyleneTarget },
    actual: {
      temp: actualTemp,
      hum: actualHum,
      co2: actualCo2,
      ethylene: ethyleneRaw,
      ethyleneSp: actual.ethyleneSp,
      humReading: actual.humReading,
      co2Reading: actual.co2Reading,
    },
    ok: { temp: tempOk, hum: humOk, co2: co2Ok },
    humSpBogus,
    humTwAlreadySent,
    analysisEs: pgetLoad.ok
      ? `PGet: T° ${actualTemp ?? '—'} (obj. ${tempTarget ?? '—'}), HR ${actualHum ?? '—'}${humSpBogus ? ' [mal sensado→OK]' : ''} (${humTarget ?? '—'}), CO₂ ${actualCo2 ?? '—'} (${co2Target ?? '—'}), C₂H₄ ${ethyleneRaw ?? '—'}.`
      : `RS485: no se pudo leer PGet (${pgetLoad.error || 'error'}); se asume desvío hasta tener lectura.`,
  });

  const needTemp = !tempOk && tempTarget != null;
  // Humedad: como máximo un ajuste TW; si SP=1 no reenviar.
  const needHum =
    humTarget != null &&
    !humTwAlreadySent &&
    !humSpBogus &&
    !humMatched;
  const needCo2 = !co2Ok && co2Target != null;
  const includeRipenerRun = !next.rs485RipenerArmed;
  const needTw = needTemp || needHum || needCo2 || includeRipenerRun;

  // Primera vez (o reintento): respetar el minuto de espera tras la config.
  if (twNeverSent && waitTwLeft > 0) {
    events.push({
      action: 'rs485_await_tw_delay',
      channel: 'rs485_madurador',
      remainingMs: waitTwLeft,
      configSentAt: next.rs485ConfigSentAt,
      analysisEs: `RS485: esperando ${Math.ceil(waitTwLeft / 1000)} s tras SET_PPM_* antes de enviar TW.`,
    });
    next = {
      ...next,
      phase: 'await_tw',
      nextActionAt: msFromNow(Math.min(waitTwLeft, 15 * 1000)),
    };
    await patchAutomation(() => ({ ...next, newEvents: events }));
    return { auto: next, events };
  }

  // ——— Fase 2: TW (solo lo que falte; nunca mezclar con SET_PPM_*) ———
  if (needTw && (needTemp || needHum || needCo2 || includeRipenerRun)) {
    // Primera TW: incluir humedad una sola vez si hay objetivo (salvo SP=1 mal sensado).
    const includeHumThisBatch =
      needHum || (twNeverSent && humTarget != null && !humTwAlreadySent && !humSpBogus);
    const commands = buildRs485TwCommands({
      tempTarget,
      humTarget,
      co2Target,
      needTemp: needTemp || (twNeverSent && tempTarget != null),
      needHum: includeHumThisBatch,
      needCo2: needCo2 || (twNeverSent && co2Target != null),
      includeRipenerRun,
    });
    if (!commands.length && includeRipenerRun) {
      commands.push({ cmd: 'RIPENER_RUN' });
    }

    if (commands.length) {
      try {
        const requestBody = commands.length === 1 ? commands[0] : { commands };
        const sent = await postWithDirFallback(imei, requestBody, opts);
        noteImeiCommandSent(imei, {
          channel: 'rs485_madurador',
          label: 'rs485_tw_batch',
          url: sent.url,
        });
        events.push({
          action: 'rs485_send_tw_batch',
          channel: 'rs485_madurador',
          commands,
          missing: { temp: needTemp, hum: includeHumThisBatch, co2: needCo2 },
          includeRipenerRun,
          // Lectura PGet al momento del envío (columnas bitácora).
          temp: actualTemp,
          humidity: actualHum,
          co2: actualCo2,
          ethylene: ethyleneRaw,
          targets: { temp: tempTarget, hum: humTarget, co2: co2Target, ethylene: ethyleneTarget },
          actual: {
            temp: actualTemp,
            hum: actualHum,
            co2: actualCo2,
            ethylene: ethyleneRaw,
          },
          url: sent.url,
          status: sent.status ?? 200,
          request: sent.requests ?? sent.request ?? { imei, ...requestBody },
          response: sent.body,
          analysisEs:
            'RS485: lote TW enviado (separado de SET_PPM_* por ≥ 1 min)' +
            (includeRipenerRun ? ' + RIPENER_RUN' : '') +
            (includeHumThisBatch ? ' (HR una sola vez)' : '') +
            `. PGet antes: T° ${actualTemp ?? '—'}, HR ${actualHum ?? '—'}, CO₂ ${actualCo2 ?? '—'}.`,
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
          rs485TwSentAt: nowIso(),
          ...(includeHumThisBatch ? { rs485HumTwSentAt: nowIso() } : {}),
          rs485LastSetpointBatchAt: nowIso(),
          setpointBatchAttempts: (Number(next.setpointBatchAttempts) || 0) + 1,
          // Si solo faltaba HR mal sensada / ya enviada, pasar a etileno pronto.
          phase: setpointsOk || (tempOk && co2Ok && (humOk || includeHumThisBatch))
            ? 'ethylene'
            : 'verify_tw',
          nextActionAt: msFromNow(
            tempOk && co2Ok && (humOk || includeHumThisBatch)
              ? RS485_ETHYLENE_MONITOR_MS
              : RS485_SETPOINT_VERIFY_MS
          ),
        };
      } catch (e) {
        events.push({
          action: 'rs485_send_tw_batch_error',
          message: String(e.message),
          channel: 'rs485_madurador',
          commands,
          url: e.url ?? null,
          status: e.status ?? null,
          request: e.requestPayload ?? null,
          response: e.body ?? null,
          analysisEs: String(e.message),
        });
        next = { ...next, nextActionAt: msFromNow(30 * 1000) };
      }
      await patchAutomation(() => ({ ...next, newEvents: events }));
      return { auto: next, events };
    }
  }

  // ——— Setpoints OK → etileno (lectura PGet / evaluación cada 120 s) ———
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
    source: 'rs485_pget',
    temp: actualTemp,
    humidity: actualHum,
    co2: actualCo2,
    ethylene: ethyleneRaw,
    actual: {
      temp: actualTemp,
      hum: actualHum,
      co2: actualCo2,
      ethylene: ethyleneRaw,
    },
    analysisEs: `RS485: etileno PGet ${ethyleneRaw ?? '—'} ppm (obj. ${ethyleneTarget ?? '—'}); T° ${actualTemp ?? '—'}, HR ${actualHum ?? '—'}, CO₂ ${actualCo2 ?? '—'}.`,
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
      analysisEs: `RS485: esperando ${Math.ceil(cooldownLeft / 1000)} s desde la última inyección (mín. ${Math.round(RS485_ETHYLENE_INJECT_COOLDOWN_MS / 1000)} s).`,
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
    // Dosis lógica (algoritmo RS485): tope 30 por pulso; cerca del set → 2.
    const doseLogicalRaw = clampEthyleneDose(
      remaining >= 10 ? Math.min(30, Math.round(remaining / 2)) : 2
    );
    if (doseLogicalRaw > 0) {
      try {
        // Aplica multiplicador por IMEI (misma regla que canal estándar).
        const resolvedDose = await resolveEthyleneDoseForDevice(imei, doseLogicalRaw);
        const { doseLogical, datoSent, injectionMultiplier } = resolvedDose;
        const releBody = { cmd: 'RELE', n: 1, t: datoSent };
        const sent = await postWithDirFallback(imei, releBody, opts);
        noteImeiCommandSent(imei, {
          tipo: 5,
          dato: doseLogical,
          channel: 'rs485_madurador',
          url: sent.url,
          label: `RELE(1,${datoSent})`,
        });
        // Historial proporcional con dosis lógica (no la física × multiplicador).
        eth = recordEthyleneDose(eth, doseLogical, effective);
        events.push({
          action: 'ethylene_tipo5_rs485',
          channel: 'rs485_madurador',
          imei,
          doseLogical,
          datoSent,
          injectionMultiplier,
          cmd: 'RELE',
          n: 1,
          t: datoSent,
          effective,
          target: ethyleneTarget,
          url: sent.url,
          status: sent.status ?? 200,
          request: sent.request ?? { imei, ...releBody },
          response: sent.body,
          analysisEs:
            `RS485: lectura PGet ${effective} ppm < objetivo ${ethyleneTarget} → dosis lógica ${doseLogical}` +
            (injectionMultiplier > 1 ? ` ×${injectionMultiplier} = RELE(1,${datoSent})` : ` → RELE(1,${datoSent})`) +
            `. Próxima evaluación/inyección ≥ ${Math.round(RS485_ETHYLENE_INJECT_COOLDOWN_MS / 1000)} s.`,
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
      analysisEs: `RS485: sin ppm_now en PGet; se reintenta en ${Math.round(RS485_ETHYLENE_MONITOR_MS / 1000)} s.`,
    });
  }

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
