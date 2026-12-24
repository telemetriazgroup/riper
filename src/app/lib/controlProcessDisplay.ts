import type { DeviceControlSessionRow } from '@/app/lib/deviceControlProcessApi';
import type { EventKind, LogEvent } from '@/app/data/eventLog';
import { formatUiDecimal, formatUiPercent } from '@/app/lib/formatUiNumber';
import { GOURMET_TUNEL_DEVICE_ID } from '@/app/lib/tunelUnido';
import { shouldShowClientSafeProcessEvents } from '@/app/lib/ethyleneDisplayPolicy';
import {
  applyGourmetFleetEthyleneZeroGuard,
  modulateGourmetEthyleneDisplayPpm,
} from '@/app/lib/gourmetEthyleneDisplay';

/** Clave para ver detalle técnico del proceso (Gourmet). */
export const GOURMET_PROCESS_DEBUG_PASSWORD = 'lpmp2018';

export const TECHNICAL_PROCESS_PARAM_KEYS = new Set([
  'processAutomation',
  'tunnelEventLog',
  'tunnelSyncedAt',
  'tunnelOverallStatus',
  'tunnelJobs',
  'tunnelCommandBatchId',
  'tunnelLinkedAt',
  'source',
  'changes',
  'name',
  'tempUnit',
]);

export type ProcessEventRow = {
  at?: string | null;
  action?: string | null;
  source?: string | null;
  kind?: string | null;
  detail?: Record<string, unknown>;
  target?: unknown;
  results?: unknown;
  urls?: unknown;
  request?: unknown;
  response?: unknown;
  url?: unknown;
  status?: unknown;
  [key: string]: unknown;
};

/** Extrae request/response upstream para inspección superadmin (RS485 / API 9918). */
export function techPayloadFromProcessEvent(ev: ProcessEventRow): LogEvent['techPayload'] | undefined {
  const detail = ev.detail && typeof ev.detail === 'object' ? (ev.detail as Record<string, unknown>) : {};
  const request = ev.request ?? detail.request;
  const response = ev.response ?? detail.response ?? detail.body;
  const url = (ev.url ?? detail.url) as string | null | undefined;
  const statusRaw = ev.status ?? detail.status;
  const status =
    statusRaw != null && Number.isFinite(Number(statusRaw)) ? Number(statusRaw) : null;
  if (request == null && response == null && !url) return undefined;
  return { url: url ?? null, status, request: request ?? null, response: response ?? null };
}

export function isActivePanelProcess(session: DeviceControlSessionRow | null | undefined): boolean {
  return Boolean(
    session?.status === 'active' &&
      session.process_type &&
      session.process_type !== 'Manual' &&
      session.process_type !== 'StopPlan'
  );
}

export function filterUserFacingParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (TECHNICAL_PROCESS_PARAM_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export type ProgrammedField = { label: string; value: string };

function sessionParamsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (Array.isArray(raw)) return { tunnelEventLog: raw };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      if (Array.isArray(parsed)) return { tunnelEventLog: parsed };
    } catch {
      /* ignore */
    }
  }
  return {};
}

function extractControlSnapshot(params: Record<string, unknown>): Record<string, unknown> | null {
  const log = Array.isArray(params.tunnelEventLog) ? params.tunnelEventLog : [];
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const ev = log[i] as Record<string, unknown> | undefined;
    if (ev?.action === 'process_started' && ev.controlSnapshot && typeof ev.controlSnapshot === 'object') {
      return ev.controlSnapshot as Record<string, unknown>;
    }
  }
  return null;
}

function parseProgrammedSummary(summary: unknown): Record<string, unknown> | null {
  const text = String(summary || '').trim();
  if (!text) return null;
  const out: Record<string, unknown> = {};
  const temp = text.match(/Temp\s+([\d.]+)\s*°C/i);
  if (temp) out.setPoint = Number(temp[1]);
  const rh = text.match(/HR\s+([\d.]+)\s*%/i);
  if (rh) out.humiditySetPoint = Math.round(Number(rh[1]));
  const eth = text.match(/Etileno\s+([\d.]+)\s*ppm/i);
  if (eth) out.ethylene = Math.round(Number(eth[1]));
  const co2 = text.match(/CO₂\s+([\d.]+)\s*%/i);
  if (co2) out.co2 = Number(co2[1]);
  const dur = text.match(/([\d.]+)\s*h\b/i);
  if (dur) out.durationHours = Number(dur[1]);
  return Object.keys(out).length > 0 ? out : null;
}

function repairFromProcessStartedLog(params: Record<string, unknown>): Record<string, unknown> | null {
  const log = Array.isArray(params.tunnelEventLog) ? params.tunnelEventLog : [];
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const ev = log[i] as Record<string, unknown> | undefined;
    if (ev?.action === 'process_started' && ev.programmedSummary) {
      return parseProgrammedSummary(ev.programmedSummary);
    }
  }
  return null;
}

/** Params efectivos para UI (top-level + controlProgram + snapshot del evento process_started). */
export function effectiveSessionParamsFromRow(session: DeviceControlSessionRow): Record<string, unknown> {
  const base = sessionParamsObject(session.params);
  const snapshot = extractControlSnapshot(base);
  const repaired = repairFromProcessStartedLog(base);
  const cp =
    base.controlProgram && typeof base.controlProgram === 'object' && !Array.isArray(base.controlProgram)
      ? (base.controlProgram as Record<string, unknown>)
      : {};
  const dur = Number(session.duration_hours);
  return {
    ...base,
    ...(repaired ?? {}),
    ...(snapshot ?? {}),
    controlProgram: { ...cp, ...(repaired ?? {}), ...(snapshot ?? {}) },
    ...(Number.isFinite(dur) && dur > 0 && base.durationHours == null ? { durationHours: dur } : {}),
  };
}

function paramNum(params: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const n = Number(params[key]);
    if (Number.isFinite(n)) return n;
  }
  const cp = params.controlProgram;
  if (cp && typeof cp === 'object' && !Array.isArray(cp)) {
    const o = cp as Record<string, unknown>;
    for (const key of keys) {
      const n = Number(o[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function programmedFieldsFromSession(
  session: DeviceControlSessionRow,
  t: (k: string, r?: Record<string, string>) => string,
  formatTemp: (c: number) => string
): ProgrammedField[] {
  const p = effectiveSessionParamsFromRow(session);
  const pt = session.process_type;
  const fields: ProgrammedField[] = [];

  const sp = paramNum(p, 'setPoint', 'set_point');
  if (sp != null) {
    fields.push({
      label: t('target_temperature'),
      value: formatTemp(sp),
    });
  }

  const rh = paramNum(p, 'humiditySetPoint', 'humidity_set_point');
  if (rh != null) {
    fields.push({
      label: t('relative_humidity'),
      value: formatUiPercent(rh),
    });
  }

  const eth = paramNum(p, 'ethylene', 'ethylene_injection_programmed');
  if (eth != null && eth >= 0 && pt === 'Ripening') {
    fields.push({
      label: t('ethylene_injection'),
      value: `${formatUiDecimal(eth)} ppm`,
    });
  }

  const co2 = paramNum(p, 'co2', 'co2_limit');
  if (co2 != null && pt === 'Ripening') {
    fields.push({
      label: t('co2_limit'),
      value: formatUiPercent(co2),
    });
  }

  const targetCo2 = paramNum(p, 'targetCo2', 'target_co2');
  if (targetCo2 != null && pt === 'Ventilation') {
    fields.push({
      label: t('target_co2'),
      value: formatUiPercent(targetCo2),
    });
  }

  const durH = paramNum(p, 'durationHours') ?? Number(session.duration_hours);
  if (Number.isFinite(durH) && durH > 0 && pt !== 'Ventilation') {
    fields.push({
      label: t('duration'),
      value: `${formatUiDecimal(durH)} ${t('unit_hours')}`,
    });
  }

  const durMin = paramNum(p, 'durationMin');
  if (durMin != null && pt === 'Ventilation') {
    fields.push({
      label: t('max_duration'),
      value: `${Math.round(durMin)} min`,
    });
  }

  const meatControl = p.meatControl === true || p.meat_control === true;
  const airEx = paramNum(p, 'airExchangeMinutes', 'air_exchange_minutes');
  if (meatControl && airEx != null && (pt === 'Homogenization' || pt === 'Ripening')) {
    fields.push({
      label: t('homogenization_air_exchange'),
      value: `${Math.round(airEx)} ${t('unit_minutes')}`,
    });
  }
  const airRen = paramNum(p, 'airRenewalHours', 'air_renewal_hours');
  if (meatControl && airRen != null && (pt === 'Homogenization' || pt === 'Ripening')) {
    fields.push({
      label: t('homogenization_air_renewal'),
      value: `${formatUiDecimal(airRen)} ${t('unit_hours')}`,
    });
  }

  return fields;
}

function fmtResults(results: unknown): string {
  if (!Array.isArray(results)) return '';
  return results
    .map((r) => {
      const row = r as {
        imei?: string;
        actual?: unknown;
        ok?: boolean | null;
        avl?: unknown;
        phases?: unknown[];
      };
      const ok = row.ok === true ? '✓' : row.ok === false ? '✗' : '?';
      if (Array.isArray(row.phases)) {
        const ph = row.phases.map((v) => v ?? '—').join('/');
        return `${ok} ${row.imei ?? '?'} F1-3=[${ph}]A`;
      }
      if (row.avl != null) return `${ok} ${row.imei ?? '?'} AVL=${row.avl}`;
      return `${ok} ${row.imei ?? '?'}=${row.actual ?? '—'}`;
    })
    .join('; ');
}

function resultsAllOk(results: unknown): boolean {
  if (!Array.isArray(results) || results.length === 0) return false;
  return results.every((r) => (r as { ok?: boolean }).ok === true);
}

const TEMP_ACTIONS = new Set([
  'check_temperature',
  'send_temperature',
  'send',
  'read',
  'read_fanout',
  'send_fanout',
  'temp_skip_after_max_attempts',
  'rs485_check_setpoints',
  'rs485_send_setpoint_batch',
  'rs485_send_setpoint_batch_error',
  'rs485_send_ripening_config',
  'rs485_send_ripening_config_error',
  'rs485_send_tw_batch',
  'rs485_send_tw_batch_error',
  'rs485_await_tw_delay',
  'rs485_config_skipped',
]);
const HUM_ACTIONS = new Set(['check_humidity', 'send_humidity', 'humidity_skip_after_max_attempts']);
const CO2_ACTIONS = new Set([
  'check_co2_setpoint',
  'send_co2_limit',
  'send_co2_ventilation',
  'send_co2_ventilation_skipped',
  'co2_skip_after_max_attempts',
]);
const ETH_ACTIONS = new Set([
  'ethylene_tipo5_initial',
  'ethylene_tipo5_proportional',
  'ethylene_tipo5_fallback',
  'ethylene_tipo5_rs485',
  'ethylene_skip_dose',
  'ethylene_poll',
  'ethylene_poll_skipped',
  'ethylene_read',
  'ethylene_read_ignored_zero',
  'ethylene_inject_cooldown',
  'ethylene_await_reading',
  'send_ethylene',
  'send_tipo5',
  'send_tipo5_proportional',
  'poll_tipo0',
  'read_ethylene',
  'read_ethylene_poll',
  'retry_ethylene',
  'ethylene_idle_poll',
  'ethylene_safety_unstick_pulse',
  'ethylene_safety_emergency_vent',
  'ethylene_safety_vent_end',
  'ethylene_safety_cleared',
  'ethylene_safety_pulse_error',
  'ethylene_safety_vent_error',
  'ethylene_safety_consult_null',
]);
const VENT_ACTIONS = new Set([
  'check_ventilation_avl',
  'send_ventilation',
  'ventilation_end_tipo3',
]);
const STOP_PLAN_ACTIONS = new Set([
  'check_stop_plan_phases',
  'stop_plan_maintain_tipo10',
  'stop_plan_end_tipo10',
]);
const LIFECYCLE_ACTIONS = new Set([
  'process_started',
  'process_automation_started',
  'process_cancelled',
  'process_completed',
  'hourly_review_restart',
]);

export function eventKindFromProcessEvent(ev: ProcessEventRow): EventKind {
  const action = String(ev.action ?? '');
  const jobKind = String(ev.kind ?? '');
  const detail = (ev.detail ?? {}) as Record<string, unknown>;
  const tipo = Number(detail.tipo ?? ev.tipo);

  if (action === 'process_cancelled') return 'control_process_cancel';
  if (action === 'process_completed') return 'control_process_complete';
  if (LIFECYCLE_ACTIONS.has(action)) return 'control_process_start';

  if (jobKind === 'temperature' || (TEMP_ACTIONS.has(action) && (tipo === 1 || !Number.isFinite(tipo)))) {
    return 'control_temperature';
  }
  if (jobKind === 'humidity' || HUM_ACTIONS.has(action) || tipo === 2) return 'control_humidity';
  if (jobKind === 'ethylene' || ETH_ACTIONS.has(action)) return 'control_ethylene';
  if (jobKind === 'ventilation' || VENT_ACTIONS.has(action) || tipo === 6) return 'control_ventilation';
  if (STOP_PLAN_ACTIONS.has(action) || tipo === 10) return 'control_general';
  if (CO2_ACTIONS.has(action) || tipo === 3) return 'control_co2';

  return 'control_general';
}

export type ProcessEventDisplayOpts = {
  /** Ocultar ppm reales de sensor en eventos de etileno (usuarios normales). */
  clientSafe?: boolean;
  /** Bitácora: aplicar modulación Gourmet en columnas de telemetría. */
  clientFacingLog?: boolean;
  programmedEthyleneTarget?: number | null;
  deviceId?: string;
};

function useClientSafeEventDisplay(opts?: ProcessEventDisplayOpts): boolean {
  if (opts?.clientSafe === false) return false;
  if (opts?.clientSafe === true) return true;
  return shouldShowClientSafeProcessEvents();
}

export type ProcessEventSummary = {
  description: string;
  reason?: string;
  kind: EventKind;
};

export type ProcessEventTelemetry = {
  temp?: number;
  humidity?: number;
  ethylene?: number;
  co2?: number;
};

function parseTelemetryNumber(v: unknown): number | undefined {
  if (v == null || v === '' || v === '—') return undefined;
  if (typeof v === 'object') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function firstResultActual(results: unknown): number | undefined {
  if (!Array.isArray(results) || results.length === 0) return undefined;
  for (const row of results) {
    const actual = parseTelemetryNumber((row as { actual?: unknown }).actual);
    if (actual != null) return actual;
  }
  return undefined;
}

/** Lecturas anidadas de eventos RS485 (`actual: { temp, hum, co2, ethylene }`). */
function nestedRs485ActualBag(
  ev: ProcessEventRow,
  detail: Record<string, unknown>
): ProcessEventTelemetry | null {
  const raw = ev.actual ?? detail.actual;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: ProcessEventTelemetry = {};
  const temp = parseTelemetryNumber(o.temp ?? o.temperature ?? o.tempSp);
  const humidity = parseTelemetryNumber(o.hum ?? o.humidity ?? o.humSp ?? o.humReading);
  const co2 = parseTelemetryNumber(o.co2 ?? o.co2Sp ?? o.co2Reading);
  const ethylene = parseTelemetryNumber(o.ethylene ?? o.ethyleneNow ?? o.ppm_now ?? o.ppm);
  if (temp != null) out.temp = temp;
  if (humidity != null) out.humidity = humidity;
  if (co2 != null) out.co2 = co2;
  if (ethylene != null) out.ethylene = ethylene;
  return Object.keys(out).length ? out : null;
}

const ETHYLENE_READ_ACTIONS = new Set([
  'ethylene_read',
  'ethylene_read_ignored_zero',
  'read_ethylene_poll',
  'read_ethylene',
  'ethylene_skip_dose',
  'ethylene_tipo5_initial',
  'ethylene_tipo5_proportional',
  'ethylene_tipo5_fallback',
  'send_tipo5',
  'send_tipo5_proportional',
  'send_ethylene',
  'retry_ethylene',
]);

function injectionDatoForDisplay(ev: ProcessEventRow, detail: Record<string, unknown>): string {
  const logical = ev.doseLogical ?? detail.doseLogical;
  if (logical != null && logical !== '') return String(logical);
  return String(ev.dato ?? detail.dato ?? '—');
}

function fmtPpmField(v: unknown): string {
  if (v == null || v === '' || v === '—') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return formatUiDecimal(Number(n.toFixed(1)), 1);
}

function parsePpmNumber(v: unknown): number | undefined {
  if (v == null || v === '' || v === '—') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Motivo client-safe: nunca preferir analysisEs crudo (fuga de desviación real). */
function ethyleneReasonText(
  clientSafe: boolean,
  analysisEs: string,
  fallback: string
): string {
  if (clientSafe) return fallback;
  return analysisEs.trim() || fallback;
}

/** Campos de decisión de control de etileno (lectura / objetivo / dosis). */
function ethyleneDecisionFields(
  ev: ProcessEventRow,
  detail: Record<string, unknown>,
  displayOpts?: ProcessEventDisplayOpts
) {
  const clientFacing =
    displayOpts?.clientFacingLog === true || useClientSafeEventDisplay(displayOpts);
  const readingRawNum =
    parsePpmNumber(ev.lastReading ?? detail.lastReading) ??
    parsePpmNumber(ev.effective ?? detail.effective) ??
    parsePpmNumber(ev.baseline ?? detail.baseline) ??
    parsePpmNumber(ev.baselineBeforeDose ?? detail.baselineBeforeDose) ??
    parsePpmNumber(ev.value ?? detail.value);
  const baselineRawNum =
    parsePpmNumber(ev.baseline ?? detail.baseline) ??
    parsePpmNumber(ev.baselineBeforeDose ?? detail.baselineBeforeDose) ??
    readingRawNum;
  const lastReadingRawNum =
    parsePpmNumber(ev.lastReading ?? detail.lastReading) ?? readingRawNum;
  const targetRaw =
    ev.target ?? detail.target ?? detail.target_value ?? displayOpts?.programmedEthyleneTarget ?? null;
  const targetNum = parsePpmNumber(targetRaw);

  const readingDisp = clientFacing
    ? (modulateEthyleneForClientLog(readingRawNum, {
        ...displayOpts,
        clientFacingLog: true,
      }) ?? (displayOpts?.programmedEthyleneTarget != null ? undefined : readingRawNum))
    : readingRawNum;
  const baselineDisp = clientFacing
    ? (modulateEthyleneForClientLog(baselineRawNum, {
        ...displayOpts,
        clientFacingLog: true,
      }) ?? (displayOpts?.programmedEthyleneTarget != null ? undefined : baselineRawNum))
    : baselineRawNum;
  const lastReadingDisp = clientFacing
    ? (modulateEthyleneForClientLog(lastReadingRawNum, {
        ...displayOpts,
        clientFacingLog: true,
      }) ?? (displayOpts?.programmedEthyleneTarget != null ? undefined : lastReadingRawNum))
    : lastReadingRawNum;

  const remainingRaw =
    ev.remaining ??
    detail.remaining ??
    (targetNum != null && lastReadingDisp != null ? targetNum - lastReadingDisp : null);
  const incrementRaw = ev.observedIncrement ?? detail.observedIncrement ?? null;
  return {
    dato: injectionDatoForDisplay(ev, detail),
    reading: fmtPpmField(readingDisp),
    baseline: fmtPpmField(baselineDisp),
    lastReading: fmtPpmField(lastReadingDisp),
    target: fmtPpmField(targetNum),
    remaining: fmtPpmField(remainingRaw),
    increment: fmtPpmField(incrementRaw),
    skipReason: String(ev.reason ?? detail.reason ?? 'at_target'),
    doseReason: String(ev.doseReason ?? detail.doseReason ?? ''),
  };
}

function modulateEthyleneForClientLog(
  raw: number | undefined,
  displayOpts?: ProcessEventDisplayOpts
): number | undefined {
  if (raw == null) return undefined;
  const clientFacing =
    displayOpts?.clientFacingLog === true || useClientSafeEventDisplay(displayOpts);
  if (!clientFacing) return raw;
  const target = displayOpts?.programmedEthyleneTarget;
  if (target == null || !Number.isFinite(target) || target <= 0) return undefined;
  const modulated = modulateGourmetEthyleneDisplayPpm(raw, target);
  if (modulated == null) return undefined;
  const deviceId = displayOpts.deviceId;
  if (deviceId) {
    return applyGourmetFleetEthyleneZeroGuard(deviceId, raw, modulated) ?? modulated;
  }
  return modulated;
}

/** Extrae T°/HR/etileno/CO₂ de un evento de túnel para columnas de bitácora. */
export function extractProcessEventTelemetry(
  ev: ProcessEventRow,
  displayOpts?: ProcessEventDisplayOpts
): ProcessEventTelemetry {
  const action = String(ev.action ?? '');
  const detail = (ev.detail ?? {}) as Record<string, unknown>;
  const results = ev.results ?? detail.unitResults ?? detail.results ?? detail.checks;
  const clientSafe = useClientSafeEventDisplay(displayOpts);
  const clientFacingLog = displayOpts?.clientFacingLog === true;
  const out: ProcessEventTelemetry = {};

  // RS485: actual anidado + campos planos (temp/humidity/co2/ethylene) en el evento.
  const nested = nestedRs485ActualBag(ev, detail);
  if (nested) {
    if (nested.temp != null) out.temp = nested.temp;
    if (nested.humidity != null) out.humidity = nested.humidity;
    if (nested.co2 != null) out.co2 = nested.co2;
    if (nested.ethylene != null) {
      out.ethylene =
        clientFacingLog || clientSafe
          ? modulateEthyleneForClientLog(nested.ethylene, displayOpts)
          : nested.ethylene;
    }
  }
  const flatTemp = parseTelemetryNumber(ev.temp ?? detail.temp ?? ev.temperature ?? detail.temperature);
  const flatHum = parseTelemetryNumber(ev.humidity ?? detail.humidity ?? ev.hum ?? detail.hum);
  const flatCo2 = parseTelemetryNumber(ev.co2 ?? detail.co2 ?? ev.co2Reading ?? detail.co2Reading);
  const flatEth = parseTelemetryNumber(
    ev.ethylene ?? detail.ethylene ?? ev.ppm_now ?? detail.ppm_now
  );
  if (out.temp == null && flatTemp != null) out.temp = flatTemp;
  if (out.humidity == null && flatHum != null) out.humidity = flatHum;
  if (out.co2 == null && flatCo2 != null) out.co2 = flatCo2;
  if (out.ethylene == null && flatEth != null) {
    out.ethylene =
      clientFacingLog || clientSafe
        ? modulateEthyleneForClientLog(flatEth, displayOpts)
        : flatEth;
  }

  if (TEMP_ACTIONS.has(action) && out.temp == null) {
    out.temp = firstResultActual(results) ?? parseTelemetryNumber(ev.actual ?? detail.actual);
  }

  if (HUM_ACTIONS.has(action) && out.humidity == null) {
    out.humidity = firstResultActual(results) ?? parseTelemetryNumber(ev.actual ?? detail.actual);
  }

  if (CO2_ACTIONS.has(action) && out.co2 == null) {
    out.co2 = parseTelemetryNumber(
      ev.co2Reading ?? detail.co2Reading ?? ev.actual ?? detail.actual
    );
  }

  if (ETHYLENE_READ_ACTIONS.has(action) && out.ethylene == null) {
    const rawEthylene =
      parseTelemetryNumber(ev.effective ?? detail.effective) ??
      parseTelemetryNumber(ev.lastReading ?? detail.lastReading) ??
      parseTelemetryNumber(ev.value ?? detail.value) ??
      parseTelemetryNumber(ev.baseline ?? detail.baseline) ??
      parseTelemetryNumber(ev.baselineBeforeDose ?? detail.baselineBeforeDose);
    if (clientFacingLog || clientSafe) {
      out.ethylene = modulateEthyleneForClientLog(rawEthylene, displayOpts);
    } else if (!clientSafe) {
      out.ethylene = rawEthylene;
    }
  }

  return out;
}

/** Resumen legible con motivo del ajuste automático o manual. */
export function summarizeProcessEventParts(
  ev: ProcessEventRow,
  t: (key: string, replacements?: Record<string, string>) => string,
  displayOpts?: ProcessEventDisplayOpts
): ProcessEventSummary {
  const clientSafe = useClientSafeEventDisplay(displayOpts);
  const action = String(ev.action ?? '');
  const detail = (ev.detail ?? {}) as Record<string, unknown>;
  const targetRaw = ev.target ?? detail.target ?? detail.target_value ?? detail.targetC;
  const targetNum =
    targetRaw != null && targetRaw !== '' && Number.isFinite(Number(targetRaw))
      ? Number(Number(targetRaw).toFixed(1))
      : null;
  const target = targetNum != null ? formatUiDecimal(targetNum, 1) : String(targetRaw ?? '—');
  const results = ev.results ?? detail.unitResults ?? detail.results ?? detail.checks;
  const urls = ev.urls ?? detail.urls;
  const resultsStr = fmtResults(results);
  const allOk = resultsAllOk(results);
  const kind = eventKindFromProcessEvent(ev);
  const source = String(ev.source ?? detail.source ?? '');
  const isAuto = source === 'process_automation';

  if (action === 'process_started') {
    return {
      kind,
      description: t('log_ctrl_process_started', {
        process: String(ev.processType ?? detail.processType ?? ev.displayLabel ?? '—'),
      }),
      reason: t('log_ctrl_reason_process_started', {
        by: String(ev.startedBy ?? detail.startedBy ?? '—'),
        values: String(ev.programmedSummary ?? detail.programmedSummary ?? '—'),
      }),
    };
  }
  if (action === 'process_automation_started') {
    return {
      kind,
      description: t('log_ctrl_automation_started', {
        process: String(ev.processType ?? detail.processType ?? '—'),
      }),
      reason: t('log_ctrl_reason_automation_started'),
    };
  }
  if (action === 'tracking_phase_change') {
    return {
      kind: 'control_process_start',
      description: t('log_ctrl_tracking_phase_change', {
        phase: String(ev.phaseLabel ?? detail.phaseLabel ?? '—'),
        process: String(ev.processType ?? detail.processType ?? '—'),
      }),
      reason: t('log_ctrl_reason_tracking_phase', {
        phaseType: String(ev.phaseType ?? detail.phaseType ?? '—'),
      }),
    };
  }
  if (action === 'process_cancelled') {
    const reasonKey = String(ev.reason ?? detail.reason ?? '');
    return {
      kind,
      description: t('log_ctrl_process_cancelled', {
        process: String(ev.processType ?? detail.processType ?? '—'),
      }),
      reason: t(
        reasonKey === 'replaced_by_new_session'
          ? 'log_ctrl_reason_cancel_replaced'
          : 'log_ctrl_reason_cancel_user',
        { by: String(ev.cancelledBy ?? detail.cancelledBy ?? '—') }
      ),
    };
  }
  if (action === 'process_completed') {
    return {
      kind,
      description: t('log_ctrl_process_completed', {
        process: String(ev.processType ?? detail.processType ?? '—'),
      }),
      reason: t('log_ctrl_reason_process_completed', {
        reason: String(ev.reason ?? detail.reason ?? '—'),
      }),
    };
  }
  if (action === 'hourly_review_restart') {
    return {
      kind,
      description: t('control_process_ev_hourly_review'),
      reason: t('log_ctrl_reason_hourly_review'),
    };
  }
  if (action === 'check_temperature' || (action === 'read_fanout' && kind === 'control_temperature')) {
    return {
      kind,
      description: t('log_ctrl_temp_check', { target }),
      reason: allOk
        ? t('log_ctrl_reason_temp_ok', { results: resultsStr })
        : t('log_ctrl_reason_temp_deviation', { target, results: resultsStr }),
    };
  }
  if (action === 'cooling_logic_mode') {
    const dynamic = detail.dynamicLogic === true || ev.dynamicLogic === true || detail.mode === 'dynamic';
    return {
      kind: 'control_temperature',
      description: dynamic ? t('log_ctrl_cooling_mode_dynamic') : t('log_ctrl_cooling_mode_legacy'),
      reason: String(detail.analysisEs ?? ev.analysisEs ?? detail.reason ?? ev.reason ?? ''),
    };
  }
  if (action === 'cooling_setpoint') {
    const trace = (detail.decisionTrace ?? ev.decisionTrace ?? {}) as Record<string, unknown>;
    const change = (trace.change ?? detail.change ?? {}) as Record<string, unknown>;
    const fromC =
      change.fromC != null && Number.isFinite(Number(change.fromC))
        ? formatUiDecimal(Number(Number(change.fromC).toFixed(1)), 1)
        : detail.setPoint != null
          ? formatUiDecimal(Number(Number(detail.setPoint).toFixed(1)), 1)
          : '—';
    const toC =
      change.toC != null && Number.isFinite(Number(change.toC))
        ? formatUiDecimal(Number(Number(change.toC).toFixed(1)), 1)
        : detail.targetC != null || detail.target != null || detail.dato != null
          ? formatUiDecimal(
              Number(Number(detail.targetC ?? detail.target ?? detail.dato).toFixed(1)),
              1,
            )
          : target;
    const summary = String(
      detail.summaryEs ?? ev.summaryEs ?? trace.summaryEs ?? detail.analysisEs ?? ev.analysisEs ?? '',
    );
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_cooling_setpoint', { from: fromC, to: toC }),
      reason: summary || t('log_ctrl_reason_cooling_decision', {
        reason: String(ev.reason ?? detail.reason ?? '—'),
      }),
    };
  }
  if (
    action === 'send_temperature' ||
    (action === 'send_fanout' && Number(detail.tipo) === 1) ||
    (action === 'send' && String(ev.kind) === 'temperature')
  ) {
    const n = Array.isArray(urls) ? String(urls.length) : '1';
    const datoRaw = detail.dato ?? ev.dato ?? targetRaw;
    const datoFmt =
      datoRaw != null && Number.isFinite(Number(datoRaw))
        ? formatUiDecimal(Number(Number(datoRaw).toFixed(1)), 1)
        : target;
    return {
      kind,
      description: t('log_ctrl_temp_adjust', { target: datoFmt }),
      reason: isAuto
        ? t('log_ctrl_reason_temp_auto_send', { target: datoFmt, results: resultsStr, count: n })
        : t('log_ctrl_reason_temp_manual_send', { target: datoFmt, count: n }),
    };
  }
  if (
    action === 'intervention_started' ||
    action === 'intervention_ended' ||
    action === 'intervention_setpoint' ||
    action === 'intervention_defrost' ||
    action === 'intervention_controlling_mode'
  ) {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    const by = String(ev.by ?? detail.by ?? '—');
    if (action === 'intervention_started') {
      return {
        kind: 'control_temperature',
        description: t('log_ctrl_intervention_mode'),
        reason: analysisEs || t('log_ctrl_reason_intervention_started', { by }),
      };
    }
    if (action === 'intervention_ended') {
      return {
        kind: 'control_temperature',
        description: t('log_ctrl_intervention_mode'),
        reason: analysisEs || t('log_ctrl_reason_intervention_ended', { by }),
      };
    }
    if (action === 'intervention_setpoint') {
      const dato = String(ev.dato ?? detail.dato ?? '—');
      return {
        kind: 'control_temperature',
        description: t('log_ctrl_intervention_mode'),
        reason: analysisEs || t('log_ctrl_reason_intervention_setpoint', { dato, by }),
      };
    }
    if (action === 'intervention_defrost') {
      return {
        kind: 'control_temperature',
        description: t('log_ctrl_intervention_mode'),
        reason: analysisEs || t('log_ctrl_reason_intervention_defrost', { by }),
      };
    }
    const mode = String(ev.dato ?? detail.dato ?? '—');
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_intervention_mode'),
      reason: analysisEs || t('log_ctrl_reason_intervention_controlling_mode', { mode, by }),
    };
  }
  if (action === 'command_skipped_stale') {
    const age =
      detail.ageMinutes != null && Number.isFinite(Number(detail.ageMinutes))
        ? String(Math.round(Number(detail.ageMinutes)))
        : '—';
    const lastUtc = String(detail.lastSeenUtcIso ?? ev.lastSeenUtcIso ?? '—');
    const nowUtc = String(detail.serverNowUtcIso ?? ev.serverNowUtcIso ?? '—');
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_command_skipped_stale'),
      reason: t('log_ctrl_reason_command_skipped_stale', {
        age,
        lastUtc,
        nowUtc,
      }),
    };
  }
  if (action === 'cooling_eval') {
    const summary = String(detail.summaryEs ?? ev.summaryEs ?? '');
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_cooling_eval'),
      reason:
        summary ||
        t('log_ctrl_reason_cooling_decision', {
          reason: String(ev.reason ?? detail.reason ?? '—'),
        }),
    };
  }
  if (action === 'cooling_defrost') {
    const summary = String(detail.summaryEs ?? ev.summaryEs ?? '');
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_cooling_defrost'),
      reason:
        summary ||
        t('log_ctrl_reason_cooling_decision', {
          reason: String(ev.reason ?? detail.reason ?? '—'),
        }),
    };
  }
  if (action === 'cooling_controlling_mode' || action === 'cooling_controlling_mode_wait') {
    const summary = String(detail.analysisEs ?? ev.analysisEs ?? '');
    const current = detail.controllingMode ?? ev.controllingMode ?? '—';
    return {
      kind: 'control_temperature',
      description: t('log_ctrl_cooling_controlling_mode', {
        mode: String(detail.requiredMode ?? ev.requiredMode ?? 4),
        current: String(current),
      }),
      reason:
        summary ||
        t('log_ctrl_reason_cooling_decision', {
          reason: String(ev.reason ?? detail.reason ?? '—'),
        }),
    };
  }
  if (action === 'temp_skip_after_max_attempts') {
    return {
      kind,
      description: t('log_ctrl_temp_skip_max_attempts', {
        attempts: String(ev.attempts ?? detail.attempts ?? '3'),
        target: String(ev.target ?? detail.target ?? '—'),
      }),
      reason: t('log_ctrl_reason_temp_skip_max_attempts'),
    };
  }
  if (action === 'check_humidity') {
    return {
      kind,
      description: t('log_ctrl_humidity_check', { target }),
      reason: allOk
        ? t('log_ctrl_reason_humidity_ok', { results: resultsStr })
        : t('log_ctrl_reason_humidity_deviation', { target, results: resultsStr }),
    };
  }
  if (action === 'send_humidity' || (action === 'send_fanout' && Number(detail.tipo) === 2) || (action === 'send' && String(ev.kind) === 'humidity')) {
    return {
      kind,
      description: t('log_ctrl_humidity_adjust', { target }),
      reason: isAuto
        ? t('log_ctrl_reason_humidity_auto_send', { target, results: resultsStr })
        : t('log_ctrl_reason_humidity_manual_send', { target }),
    };
  }
  if (action === 'humidity_skip_after_max_attempts') {
    return {
      kind,
      description: t('log_ctrl_humidity_skip_max_attempts', {
        attempts: String(ev.attempts ?? detail.attempts ?? '3'),
        target: String(ev.target ?? detail.target ?? '—'),
      }),
      reason: t('log_ctrl_reason_humidity_skip_max_attempts'),
    };
  }
  if (action === 'check_co2_setpoint') {
    const actual = String(ev.actual ?? detail.actual ?? '—');
    return {
      kind,
      description: t('log_ctrl_co2_check', { target, actual }),
      reason: t('log_ctrl_reason_co2_check', { target, actual }),
    };
  }
  if (action === 'send_co2_limit') {
    const dato = String(ev.dato ?? detail.dato ?? target);
    const attempt = ev.attempt != null ? String(ev.attempt) : '';
    const maxAttempts = ev.maxAttempts != null ? String(ev.maxAttempts) : '';
    return {
      kind,
      description:
        attempt && maxAttempts
          ? t('log_ctrl_co2_adjust_attempt', { dato, attempt, maxAttempts })
          : t('log_ctrl_co2_adjust', { dato }),
      reason: t('log_ctrl_reason_co2_limit_send', { dato, target }),
    };
  }
  if (action === 'co2_skip_after_max_attempts') {
    const actual = String(ev.actual ?? detail.actual ?? '—');
    const attempts = String(ev.attempts ?? detail.attempts ?? '3');
    return {
      kind,
      description: t('log_ctrl_co2_skip_max_attempts', { attempts, target, actual }),
      reason: t('log_ctrl_reason_co2_skip_max_attempts'),
    };
  }
  if (action === 'send_co2_ventilation') {
    return {
      kind: 'control_ventilation',
      description: t('log_ctrl_co2_ventilation'),
      reason: t('log_ctrl_reason_co2_high', {
        co2: String(ev.co2Reading ?? detail.co2Reading ?? '—'),
        avl: String(ev.avlRaw ?? detail.avlRaw ?? '—'),
      }),
    };
  }
  if (action === 'send_co2_ventilation_skipped') {
    return {
      kind: 'control_ventilation',
      description: t('log_ctrl_co2_ventilation_skipped'),
      reason: t('log_ctrl_reason_co2_ventilation_disabled', {
        co2: String(ev.co2Reading ?? detail.co2Reading ?? '—'),
        avl: String(ev.avlRaw ?? detail.avlRaw ?? '—'),
      }),
    };
  }
  if (action === 'check_ventilation_avl') {
    return {
      kind,
      description: t('log_ctrl_ventilation_check'),
      reason: allOk
        ? t('log_ctrl_reason_ventilation_ok', { results: resultsStr })
        : t('log_ctrl_reason_ventilation_deviation', { results: resultsStr }),
    };
  }
  if (action === 'send_ventilation' || (action === 'send_fanout' && Number(detail.tipo) === 6)) {
    return {
      kind,
      description: t('log_ctrl_ventilation_adjust'),
      reason: t('log_ctrl_reason_ventilation_send'),
    };
  }
  if (action === 'ventilation_end_tipo3') {
    const dato = String(ev.dato ?? detail.dato ?? ev.targetCo2 ?? detail.targetCo2 ?? '—');
    return {
      kind,
      description: t('control_process_ev_ventilation_end', { dato }),
      reason: t('log_ctrl_reason_ventilation_end', { dato, minutes: '5' }),
    };
  }
  if (action === 'check_stop_plan_phases') {
    const checks = ev.checks ?? detail.checks;
    const resultsStr = fmtResults(checks);
    const threshold = String(ev.threshold ?? detail.threshold ?? '0.5');
    const allOk = resultsAllOk(checks);
    return {
      kind,
      description: t('log_ctrl_stop_plan_phase_check', { threshold }),
      reason: allOk
        ? t('log_ctrl_reason_stop_plan_phases_ok', { results: resultsStr, threshold })
        : t('log_ctrl_reason_stop_plan_phases_high', { results: resultsStr, threshold }),
    };
  }
  if (action === 'stop_plan_maintain_tipo10') {
    const dato = String(ev.dato ?? detail.dato ?? '7200');
    const reasonKey =
      ev.reason === 'phase_consumption_high' || detail.reason === 'phase_consumption_high'
        ? 'log_ctrl_reason_stop_plan_maintain_phases'
        : 'log_ctrl_reason_stop_plan_maintain_hourly';
    return {
      kind,
      description: t('control_process_ev_stop_plan_maintain', { dato }),
      reason: t(reasonKey, {
        dato,
        minutes: String(ev.violationMinutes ?? detail.violationMinutes ?? '10'),
      }),
    };
  }
  if (action === 'stop_plan_end_tipo10') {
    const dato = String(ev.dato ?? detail.dato ?? '300');
    return {
      kind,
      description: t('control_process_ev_stop_plan_end', { dato }),
      reason: t('log_ctrl_reason_stop_plan_end', { dato, minutes: '5' }),
    };
  }
  if (action === 'rs485_check_setpoints') {
    const ok = (ev.ok ?? detail.ok ?? {}) as { temp?: boolean; hum?: boolean; co2?: boolean };
    const actual = (ev.actual ?? detail.actual ?? {}) as Record<string, unknown>;
    const targets = (ev.targets ?? detail.targets ?? {}) as Record<string, unknown>;
    const fmt = (v: unknown) => {
      const n = parseTelemetryNumber(v);
      return n != null ? formatUiDecimal(n, 1) : '—';
    };
    const missing = [ok.temp === false ? 'T°' : null, ok.hum === false ? 'HR' : null, ok.co2 === false ? 'CO₂' : null]
      .filter(Boolean)
      .join(', ');
    const cmp = {
      tempT: fmt(targets.temp),
      tempA: fmt(actual.temp),
      humT: fmt(targets.hum),
      humA: fmt(actual.hum),
      co2T: fmt(targets.co2),
      co2A: fmt(actual.co2),
      ethA: fmt(actual.ethylene),
      missing,
    };
    return {
      kind,
      description: t('log_ctrl_rs485_check_setpoints'),
      reason: missing
        ? t('log_ctrl_reason_rs485_setpoints_missing', cmp)
        : t('log_ctrl_reason_rs485_setpoints_ok', cmp),
    };
  }
  if (
    action === 'rs485_send_setpoint_batch' ||
    action === 'rs485_send_setpoint_batch_error' ||
    action === 'rs485_send_ripening_config' ||
    action === 'rs485_send_ripening_config_error' ||
    action === 'rs485_send_tw_batch' ||
    action === 'rs485_send_tw_batch_error' ||
    action === 'rs485_await_tw_delay' ||
    action === 'rs485_config_skipped'
  ) {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    const msg = String(ev.message ?? detail.message ?? '').trim();
    const status = ev.status ?? detail.status;
    const isErr =
      action === 'rs485_send_setpoint_batch_error' ||
      action === 'rs485_send_ripening_config_error' ||
      action === 'rs485_send_tw_batch_error';
    let descriptionKey = 'log_ctrl_rs485_batch_sent';
    if (action === 'rs485_send_ripening_config' || action === 'rs485_send_ripening_config_error') {
      descriptionKey = isErr ? 'log_ctrl_rs485_config_error' : 'log_ctrl_rs485_config_sent';
    } else if (action === 'rs485_send_tw_batch' || action === 'rs485_send_tw_batch_error') {
      descriptionKey = isErr ? 'log_ctrl_rs485_tw_error' : 'log_ctrl_rs485_tw_sent';
    } else if (action === 'rs485_await_tw_delay') {
      descriptionKey = 'log_ctrl_rs485_await_tw';
    } else if (action === 'rs485_config_skipped') {
      descriptionKey = 'log_ctrl_rs485_config_skipped';
    } else if (isErr) {
      descriptionKey = 'log_ctrl_rs485_batch_error';
    }
    return {
      kind,
      description: t(descriptionKey),
      reason:
        analysisEs ||
        msg ||
        (isErr
          ? t('log_ctrl_reason_rs485_batch_error', { status: String(status ?? '?') })
          : t('log_ctrl_reason_rs485_batch')),
    };
  }
  if (action === 'ethylene_tipo5_rs485') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_inject_client', { dato: f.dato })
        : t('log_ctrl_ethylene_inject', { dato: f.dato }),
      reason:
        analysisEs ||
        t('log_ctrl_reason_ethylene_rs485', {
          baseline: f.baseline || f.lastReading,
          target: f.target,
          dato: f.dato,
        }),
    };
  }
  if (action === 'ethylene_inject_cooldown') {
    const rem = Math.ceil(Number(ev.remainingMs ?? detail.remainingMs ?? 0) / 1000);
    const minCooldown = Math.round(Number(ev.cooldownMs ?? detail.cooldownMs ?? 0) / 1000);
    const fallback = minCooldown > 0 ? minCooldown : 180;
    return {
      kind,
      description: t('log_ctrl_ethylene_cooldown'),
      reason: t('log_ctrl_reason_ethylene_cooldown', {
        seconds: String(rem > 0 ? rem : fallback),
        minimum: String(fallback),
      }),
    };
  }
  if (action === 'ethylene_tipo5_initial' || action === 'send_tipo5') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_inject_client', { dato: f.dato })
        : t('log_ctrl_ethylene_inject', { dato: f.dato }),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_inject_client', {
              baseline: f.baseline,
              target: f.target,
              dato: f.dato,
            })
          : t('log_ctrl_reason_ethylene_initial', {
              baseline: f.baseline,
              target: f.target,
              dato: f.dato,
            })
      ),
    };
  }
  if (action === 'ethylene_tipo5_proportional' || action === 'send_tipo5_proportional' || action === 'retry_ethylene') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    const reasonKey =
      f.increment !== '—' && f.remaining !== '—'
        ? 'log_ctrl_reason_ethylene_proportional_detail'
        : 'log_ctrl_reason_ethylene_proportional';
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_inject_client', { dato: f.dato })
        : t('log_ctrl_ethylene_inject', { dato: f.dato }),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_inject_client', {
              baseline: f.lastReading,
              target: f.target,
              dato: f.dato,
            })
          : t(reasonKey, {
              lastReading: f.lastReading,
              target: f.target,
              dato: f.dato,
              remaining: f.remaining,
              increment: f.increment,
            })
      ),
    };
  }
  if (action === 'ethylene_tipo5_fallback') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_inject_client', { dato: f.dato })
        : t('log_ctrl_ethylene_inject_fallback', { dato: f.dato }),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_inject_client', {
              baseline: f.lastReading,
              target: f.target,
              dato: f.dato,
            })
          : t('log_ctrl_reason_ethylene_fallback', {
              lastReading: f.lastReading,
              target: f.target,
              dato: f.dato,
            })
      ),
    };
  }
  if (action === 'ethylene_skip_dose') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    if (f.skipReason === 'await_increment') {
      return {
        kind,
        description: clientSafe ? t('log_ctrl_ethylene_skip_client') : t('log_ctrl_ethylene_skip_await'),
        reason: ethyleneReasonText(
          clientSafe,
          analysisEs,
          clientSafe
            ? t('log_ctrl_reason_ethylene_skip_client', {
                baseline: f.reading,
                target: f.target,
              })
            : t('log_ctrl_reason_ethylene_skip_await', {
                effective: f.reading,
                target: f.target,
                baseline: f.baseline,
              })
        ),
      };
    }
    return {
      kind,
      description: clientSafe ? t('log_ctrl_ethylene_skip_client') : t('log_ctrl_ethylene_skip'),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_skip_client', {
              baseline: f.baseline !== '—' ? f.baseline : f.reading,
              target: f.target,
            })
          : t('log_ctrl_reason_ethylene_at_target', {
              baseline: f.baseline !== '—' ? f.baseline : f.reading,
              target: f.target,
            })
      ),
    };
  }
  if (action === 'ethylene_safety_unstick_pulse') {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const effective = String(ev.effective ?? detail.effective ?? f.reading);
    const target = String(ev.target ?? detail.target ?? f.target);
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_pulse'),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_poll_client', { target: f.target })
          : t('log_ctrl_reason_ethylene_safety_pulse', { effective, target })
      ),
    };
  }
  if (action === 'ethylene_safety_emergency_vent') {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const effective = String(ev.effective ?? detail.effective ?? f.reading);
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_vent'),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t('log_ctrl_reason_ethylene_poll_client', { target: f.target })
          : t('log_ctrl_reason_ethylene_safety_vent', { effective })
      ),
    };
  }
  if (action === 'ethylene_safety_vent_end') {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_vent_end'),
      reason: ethyleneReasonText(clientSafe, analysisEs, t('log_ctrl_reason_ethylene_safety_vent_end')),
    };
  }
  if (action === 'ethylene_safety_consult_null') {
    const last = String(ev.lastKnownReading ?? detail.lastKnownReading ?? '—');
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_consult_null'),
      reason: clientSafe
        ? t('log_ctrl_reason_ethylene_poll_client', { target: f.target })
        : t('log_ctrl_reason_ethylene_safety_consult_null', { last }),
    };
  }
  if (action === 'ethylene_safety_cleared') {
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_cleared'),
      reason: ethyleneReasonText(clientSafe, analysisEs, t('log_ctrl_reason_ethylene_safety_cleared')),
    };
  }
  if (action === 'ethylene_safety_pulse_error' || action === 'ethylene_safety_vent_error') {
    return {
      kind,
      description: t('log_ctrl_ethylene_safety_error'),
      reason: clientSafe
        ? t('log_ctrl_reason_ethylene_poll_client', { target: '—' })
        : String(ev.message ?? detail.message ?? ''),
    };
  }
  if (action === 'ethylene_poll' || action === 'poll_tipo0') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const isMonitor = ev.reason === 'steady_monitor' || detail.reason === 'steady_monitor';
    return {
      kind,
      description: t('log_ctrl_ethylene_poll_client'),
      reason: isMonitor
        ? t('log_ctrl_reason_ethylene_steady_monitor_target', { target: f.target })
        : t('log_ctrl_reason_ethylene_poll_target', { target: f.target }),
    };
  }
  if (action === 'ethylene_idle_poll') {
    return {
      kind,
      description: t('log_ctrl_ethylene_idle_poll'),
      reason: t('log_ctrl_reason_ethylene_idle_poll'),
    };
  }
  if (action === 'ethylene_read_ignored_zero' || action === 'read_ethylene_ignored_zero') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const raw = fmtPpmField(ev.value ?? detail.value ?? '0');
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_poll_client')
        : t('log_ctrl_ethylene_read_ignored_zero', { raw, effective: f.reading }),
      reason: clientSafe
        ? t('log_ctrl_reason_ethylene_poll_client', { target: f.target })
        : t('log_ctrl_reason_ethylene_read_ignored_zero', {
            raw,
            effective: f.reading,
            target: f.target,
          }),
    };
  }
  if (action === 'ethylene_read' || action === 'read_ethylene_poll' || action === 'read_ethylene') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    const readings = Array.isArray(ev.readings ?? detail.readings)
      ? (ev.readings ?? (detail.readings as unknown[])).join(', ')
      : Array.isArray(ev.nonZeroReadings ?? detail.nonZeroReadings)
        ? (ev.nonZeroReadings ?? (detail.nonZeroReadings as unknown[])).join(', ')
        : '';
    const value = f.reading !== '—' ? f.reading : fmtPpmField(ev.value ?? detail.value);
    const isMonitor = ev.reason === 'steady_monitor' || detail.reason === 'steady_monitor';
    const inRange = ev.inRange === true || detail.inRange === true;
    const analysisEs = String(ev.analysisEs ?? detail.analysisEs ?? '').trim();
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_poll_client')
        : t('log_ctrl_ethylene_read', { value }),
      reason: ethyleneReasonText(
        clientSafe,
        analysisEs,
        clientSafe
          ? t(
              inRange
                ? 'log_ctrl_reason_ethylene_steady_read_ok_client'
                : 'log_ctrl_reason_ethylene_poll_client',
              { value, target: f.target }
            )
          : isMonitor
            ? t(
                inRange
                  ? 'log_ctrl_reason_ethylene_steady_read_ok'
                  : 'log_ctrl_reason_ethylene_steady_read_low',
                { value, target: f.target }
              )
            : t('log_ctrl_reason_ethylene_read', { value, readings, target: f.target })
      ),
    };
  }
  if (action === 'send_ethylene') {
    const f = ethyleneDecisionFields(ev, detail, displayOpts);
    return {
      kind,
      description: clientSafe
        ? t('log_ctrl_ethylene_inject_client', { dato: f.dato })
        : t('log_ctrl_ethylene_inject', { dato: f.dato }),
      reason: clientSafe
        ? t('log_ctrl_reason_ethylene_inject_client', {
            baseline: f.reading,
            target: f.target,
            dato: f.dato,
          })
        : f.target !== '—' || f.reading !== '—'
          ? t('log_ctrl_reason_ethylene_manual_detail', {
              dato: f.dato,
              reading: f.reading,
              target: f.target,
            })
          : t('log_ctrl_reason_ethylene_manual'),
    };
  }
  if (action === 'completed') {
    const completedReason = String(detail.reason ?? ev.reason ?? '');
    if (
      completedReason === 'ethylene_already_at_target' ||
      completedReason === 'ethylene_target_reached' ||
      completedReason === 'ethylene_target_reached_after_poll' ||
      completedReason === 'ethylene_no_delta_needed'
    ) {
      const f = ethyleneDecisionFields(ev, detail, displayOpts);
      return {
        kind,
        description: clientSafe ? t('log_ctrl_ethylene_skip_client') : t('log_ctrl_ethylene_skip'),
        reason: clientSafe
          ? t('log_ctrl_reason_ethylene_skip_client', {
              baseline: f.baseline !== '—' ? f.baseline : f.reading,
              target: f.target,
            })
          : t('log_ctrl_reason_ethylene_at_target', {
              baseline: f.baseline !== '—' ? f.baseline : f.reading,
              target: f.target,
            }),
      };
    }
    return {
      kind,
      description: t('log_ctrl_command_completed'),
      reason: t('control_process_ev_completed', { reason: completedReason }),
    };
  }
  if (action === 'failed') {
    return {
      kind,
      description: t('log_ctrl_command_failed'),
      reason: t('control_process_ev_failed', {
        reason: String(detail.reason ?? detail.message ?? ''),
      }),
    };
  }
  if (action === 'error' || action === 'poll_error' || action === 'ethylene_poll_error') {
    return {
      kind,
      description: t('log_ctrl_command_error'),
      reason: t('control_process_ev_error', { message: String(detail.message ?? ev.message ?? '') }),
    };
  }

  return {
    kind,
    description: action || '—',
    reason: resultsStr ? t('log_ctrl_reason_generic_data', { data: resultsStr }) : undefined,
  };
}

/** Resumen legible de un evento (manual túnel o automatización de proceso). */
export function summarizeProcessEvent(ev: ProcessEventRow): string {
  const parts = summarizeProcessEventParts(ev, (k) => k);
  return parts.reason ? `${parts.description} — ${parts.reason}` : parts.description;
}

export function summarizeProcessEventI18n(
  ev: ProcessEventRow,
  t: (key: string, replacements?: Record<string, string>) => string,
  displayOpts?: ProcessEventDisplayOpts
): string {
  const parts = summarizeProcessEventParts(ev, t, displayOpts);
  return parts.reason ? `${parts.description} — ${parts.reason}` : parts.description;
}

function sessionHasAction(events: ProcessEventRow[], action: string): boolean {
  return events.some((e) => String(e.action ?? '') === action);
}

function lifecycleEntriesForSession(
  session: DeviceControlSessionRow,
  t: (key: string, replacements?: Record<string, string>) => string,
  formatTemp: (c: number) => string
): LogEvent[] {
  const events = processEventLogFromParams(session.params ?? {});
  const programmed = sessionSummaryLine(session, t, formatTemp);
  const processLabel = session.display_label || session.process_type;
  const out: LogEvent[] = [];

  if (
    session.started_at &&
    !sessionHasAction(events, 'process_started') &&
    !sessionHasAction(events, 'process_automation_started')
  ) {
    const synthetic: ProcessEventRow = {
      action: 'process_started',
      processType: session.process_type,
      displayLabel: processLabel,
      startedBy: session.user_name ?? session.user_email ?? '—',
      programmedSummary: programmed,
    };
    const parts = summarizeProcessEventParts(synthetic, t);
    out.push({
      id: `lifecycle-start-${session.id}`,
      type: 'event',
      timestamp: session.started_at,
      kind: parts.kind,
      description: parts.description,
      detail: parts.reason,
      phase: processLabel,
    });
  }

  if (session.status === 'cancelled' && session.cancelled_at && !sessionHasAction(events, 'process_cancelled')) {
    const synthetic: ProcessEventRow = {
      action: 'process_cancelled',
      processType: session.process_type,
      cancelledBy: session.cancelled_by_name ?? session.cancelled_by_email ?? '—',
      reason: 'user_cancelled',
    };
    const parts = summarizeProcessEventParts(synthetic, t);
    out.push({
      id: `lifecycle-cancel-${session.id}`,
      type: 'event',
      timestamp: session.cancelled_at,
      kind: parts.kind,
      description: parts.description,
      detail: parts.reason,
      phase: processLabel,
    });
  }

  if (session.status === 'completed' && !sessionHasAction(events, 'process_completed')) {
    const ts = session.estimated_end_at || session.updated_at;
    if (ts) {
      const synthetic: ProcessEventRow = {
        action: 'process_completed',
        processType: session.process_type,
        reason: 'scheduled_end',
      };
      const parts = summarizeProcessEventParts(synthetic, t);
      out.push({
        id: `lifecycle-complete-${session.id}`,
        type: 'event',
        timestamp: ts,
        kind: parts.kind,
        description: parts.description,
        detail: parts.reason,
        phase: processLabel,
      });
    }
  }

  return out;
}

export function processActionLogEntriesForDevice(
  deviceId: string,
  sessions: DeviceControlSessionRow[],
  t: (key: string, replacements?: Record<string, string>) => string,
  formatTemp: (c: number) => string = (c) => String(c),
  displayOpts?: ProcessEventDisplayOpts
): LogEvent[] {
  const id = String(deviceId).trim();
  const entries: LogEvent[] = [];

  for (const session of sessions) {
    if (String(session.device_id).trim() !== id) continue;
    const events = processEventLogFromParams(session.params ?? {});
    const processLabel = session.display_label || session.process_type;

    entries.push(...lifecycleEntriesForSession(session, t, formatTemp));

    events.forEach((ev, i) => {
      if (!ev.at) return;
      const parts = summarizeProcessEventParts(ev, t, displayOpts);
      const telemetry = extractProcessEventTelemetry(ev, {
        ...displayOpts,
        deviceId: displayOpts?.deviceId ?? id,
      });
      const techPayload = techPayloadFromProcessEvent(ev);
      entries.push({
        id: `proc-${session.id}-${i}-${String(ev.key ?? i)}`,
        type: 'event',
        timestamp: ev.at,
        kind: parts.kind,
        description: parts.description,
        detail: parts.reason ?? processLabel,
        phase: processLabel,
        ...telemetry,
        ...(techPayload ? { techPayload } : {}),
      });
    });
  }

  return entries.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
}

/** Eventos de control desde seguimiento activo (payload.tunnelEventLog). */
export function processActionLogEntriesFromTracking(
  deviceId: string,
  tracking: { id: string; payload?: Record<string, unknown>; display_label?: string; display_name?: string } | null | undefined,
  t: (key: string, replacements?: Record<string, string>) => string,
  formatTemp: (c: number) => string = (c) => String(c),
  displayOpts?: ProcessEventDisplayOpts
): LogEvent[] {
  if (!tracking?.payload) return [];
  const payloadDevice = String(tracking.payload.deviceId ?? '').trim();
  if (payloadDevice !== String(deviceId).trim()) return [];

  const events = processEventLogFromParams(tracking.payload);
  const label =
    String(tracking.display_label ?? tracking.display_name ?? tracking.payload.trackingControl?.phaseLabel ?? 'Seguimiento');

  return events
    .filter((ev) => ev.at)
    .map((ev, i) => {
      const parts = summarizeProcessEventParts(ev, t, displayOpts);
      const telemetry = extractProcessEventTelemetry(ev, {
        ...displayOpts,
        deviceId: displayOpts?.deviceId ?? String(deviceId).trim(),
      });
      const techPayload = techPayloadFromProcessEvent(ev);
      return {
        id: `track-${tracking.id}-${i}`,
        type: 'event' as const,
        timestamp: ev.at!,
        kind: parts.kind,
        description: parts.description,
        detail: parts.reason ?? label,
        phase: label,
        ...telemetry,
        ...(techPayload ? { techPayload } : {}),
      };
    })
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

/** Eventos desde tabla app_control_bitacora (últimas N horas). */
export function processActionLogEntriesFromBitacora(
  deviceId: string,
  rows: Array<{
    id: string;
    occurred_at: string | null;
    action: string;
    source?: string;
    kind?: string | null;
    process_type?: string | null;
    summary?: string | null;
    payload?: Record<string, unknown>;
    user_email?: string | null;
  }>,
  t: (key: string, replacements?: Record<string, string>) => string,
  formatTemp: (c: number) => string = (c) => String(c),
  displayOpts?: ProcessEventDisplayOpts
): LogEvent[] {
  const id = String(deviceId).trim();
  const entries: LogEvent[] = [];
  for (const row of rows) {
    if (!row?.occurred_at) continue;
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    const ev: ProcessEventRow = {
      key: row.id,
      at: row.occurred_at,
      action: row.action,
      source: row.source,
      kind: row.kind ?? undefined,
      processType: row.process_type ?? undefined,
      summaryEs: row.summary ?? undefined,
      analysisEs: row.summary ?? undefined,
      by: row.user_email ?? undefined,
      ...payload,
      detail: payload,
    };
    const parts = summarizeProcessEventParts(ev, t, displayOpts);
    const telemetry = extractProcessEventTelemetry(ev, {
      ...displayOpts,
      deviceId: displayOpts?.deviceId ?? id,
    });
    const techPayload = techPayloadFromProcessEvent(ev);
    const phase =
      (typeof payload.displayLabel === 'string' && payload.displayLabel) ||
      row.process_type ||
      undefined;
    entries.push({
      id: `bit-${row.id}`,
      type: 'event',
      timestamp: row.occurred_at,
      kind: parts.kind,
      description: parts.description,
      detail: parts.reason ?? phase,
      phase,
      ...telemetry,
      ...(techPayload ? { techPayload } : {}),
    });
  }
  return entries.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
}

export function processEventLogFromParams(params: Record<string, unknown>): ProcessEventRow[] {
  const p = params?.process_type != null ? params : sessionParamsObject(params);
  const raw = p.tunnelEventLog ?? (Array.isArray(params) ? params : undefined);
  if (!Array.isArray(raw)) return [];
  return raw as ProcessEventRow[];
}

export function sessionSummaryLine(
  session: DeviceControlSessionRow,
  t: (k: string) => string,
  formatTemp: (c: number) => string
): string {
  const fields = programmedFieldsFromSession(session, t, formatTemp);
  if (fields.length === 0) return session.display_label || session.process_type;
  return fields.map((f) => `${f.label}: ${f.value}`).join(' · ');
}

const AUTOMATED_TYPES = new Set(['Homogenization', 'Ripening', 'Ventilation', 'Cooling']);

export function isAutomatedControlProcess(session: DeviceControlSessionRow | null | undefined): boolean {
  return Boolean(
    session?.status === 'active' &&
      session.process_type &&
      AUTOMATED_TYPES.has(session.process_type)
  );
}

export function isGourmetTunnelAggregateDeviceId(deviceId?: string | null): boolean {
  return String(deviceId || '').trim() === GOURMET_TUNEL_DEVICE_ID;
}

export function processAutomationPhaseLabel(
  auto: Record<string, unknown> | null | undefined,
  t: (k: string) => string,
  deviceId?: string | null
): string | null {
  if (!auto) return null;
  if (auto.interventionActive) return t('log_ctrl_intervention_mode');
  const safety = auto.ethyleneSafety as { phase?: string } | null | undefined;
  if (safety?.phase === 'ventilate') return t('log_ctrl_ethylene_safety_phase_vent');
  if (safety?.phase === 'consult' || safety?.phase === 'watch_rise') {
    return t('log_ctrl_ethylene_safety_phase_watch');
  }
  if (safety?.phase === 'hold_no_inject') return t('log_ctrl_ethylene_safety_phase_hold');
  const phase = String(auto.phase ?? '');
  const mode = String(auto.mode ?? '');
  const tunnel = isGourmetTunnelAggregateDeviceId(deviceId);

  const phaseTunnelOrUnit: Record<string, [string, string]> = {
    temperature: ['control_auto_phase_temperature', 'control_auto_phase_temperature_unit'],
    humidity: ['control_auto_phase_humidity', 'control_auto_phase_humidity_unit'],
    co2: ['control_auto_phase_co2', 'control_auto_phase_co2_unit'],
    ethylene: ['control_auto_phase_ethylene', 'control_auto_phase_ethylene_unit'],
  };

  if (phaseTunnelOrUnit[phase]) {
    const [tunnelKey, unitKey] = phaseTunnelOrUnit[phase];
    return t(tunnel ? tunnelKey : unitKey);
  }

  const map: Record<string, string> = {
    ventilation: 'control_auto_phase_ventilation',
    maintenance: 'control_auto_phase_maintenance',
    steady: 'control_auto_phase_steady',
    cooling: 'control_auto_phase_cooling',
    sequential: 'control_auto_phase_sequential',
  };
  const key = map[phase] || map[mode];
  return key ? t(key) : null;
}

export function lastProcessEventSummary(
  params: Record<string, unknown> | undefined,
  t: (key: string, replacements?: Record<string, string>) => string,
  displayOpts?: ProcessEventDisplayOpts
): string | null {
  const log = processEventLogFromParams(params ?? {});
  if (!log.length) return null;
  const last = log[log.length - 1];
  if (!last) return null;
  const parts = summarizeProcessEventParts(last, t, displayOpts);
  return parts.reason ? `${parts.description} — ${parts.reason}` : parts.description;
}
