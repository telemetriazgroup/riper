import React, { useState, useEffect, useMemo } from 'react';
import { Button, buttonVariants } from './ui/Button';
import { Card, CardContent } from './ui/Card';
import { Switch } from '@/app/components/ui/switch';
import { Label } from '@/app/components/ui/label';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/app/components/ui/alert-dialog";
import { cn } from '@/app/lib/utils';
import { Thermometer, Wind, Zap, Play, Snowflake, Fan, Timer, WifiOff, Loader2, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { sendControlCommand } from '@/app/lib/api';
import { applyTunnelManualCommands } from '@/app/lib/tunnelCommandsApi';
import { isGourmetSession, isGourmetTunnelCommandDevice } from '@/app/lib/gourmet';
import { isAutomatedControlDevice, isBraedtControlSuspended } from '@/app/lib/fleetDemo';
import { canOperateDeviceControl } from '@/app/lib/permissions';
import { useDeviceControlChannel } from '@/app/hooks/useDeviceControlChannel';
import {
  deviceSupportsEthylene,
  deviceSupportsCo2,
  deviceUsesMeatRipeningControl,
} from '@/app/lib/meatRipenerDevice';
import {
  cacheGourmetProgrammedEthylene,
  resolveGourmetProgrammedEthylenePpm,
} from '@/app/lib/gourmetEthyleneDisplay';
import { useControlSessionsList } from '@/app/hooks/useControlSessionsList';
import { Device } from '@/app/data';
import { useSettings } from '@/app/contexts/SettingsContext';
import { differenceInMinutes } from 'date-fns';
import { ControlProcessStartFlow } from '@/app/components/ControlProcessStartFlow';
import { StopPlanScheduleModal } from '@/app/components/StopPlanScheduleModal';
import type { StartControlProcessBody } from '@/app/lib/deviceControlProcessApi';
import { startControlProcess } from '@/app/lib/deviceControlProcessApi';
import { useDeviceControlSession } from '@/app/hooks/useDeviceControlSession';
import { revalidateControlSessionsList } from '@/app/hooks/useControlSessionsList';
import { revalidateFleetActiveControlSessions } from '@/app/hooks/useFleetActiveControlMap';
import { useRipeningActiveForDevice } from '@/app/hooks/useRipeningActiveForDevice';
import { isManualProcesoLabel, controlPanelTabFromProcessType } from '@/app/lib/madurador';
import { isActivePanelProcess } from '@/app/lib/controlProcessDisplay';
import { isFleetDegraded } from '@/app/lib/fleetListMeta';
import { ActiveProcessProgrammedPanel } from '@/app/components/ActiveProcessProgrammedPanel';
import {
  MANUAL_TARGET_TEMP_EXTENDED_MIN_C,
  MANUAL_TARGET_TEMP_EXTENDED_MAX_C,
  COOLING_TARGET_TEMP_MIN_C,
  COOLING_TARGET_TEMP_MAX_C,
  RIPENING_TARGET_TEMP_MIN_C,
  RIPENING_TARGET_TEMP_MAX_C,
  clampManualTargetTempC,
  deviceNeedsExtendedTempRange,
  formatManualTempRangeDual,
  isManualTempBelowSensorSafeC,
  manualTargetTempBoundsC,
} from '@/app/lib/manualControlTemp';
import { formatUiDecimal, formatUiPercent, UI_MAX_DECIMALS } from '@/app/lib/formatUiNumber';

/** Objetivos manual en % / ppm (telemetría). Temperatura: ver manualControlTemp.ts */
const MANUAL_RH_MIN = 80;
const MANUAL_RH_MAX = 99;
const MANUAL_ETH_MIN = 0;
const MANUAL_ETH_MAX = 250;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

interface ControlPanelProps {
  mode: string;
  onChangeMode: (mode: string) => void;
  deviceId?: string;
  device?: Device;
}

type ControlStartDraft = Omit<StartControlProcessBody, 'deviceId' | 'startedAt'>;

export const ControlPanel: React.FC<ControlPanelProps> = ({ mode, onChangeMode, deviceId, device }) => {
  const { t, tempUnit } = useSettings();
  const [flowOpen, setFlowOpen] = useState(false);
  const [flowDraft, setFlowDraft] = useState<ControlStartDraft | null>(null);
  const { activeTracking, isLoading: trackingLoading } = useRipeningActiveForDevice(deviceId);
  const { session: activeControlSession } = useDeviceControlSession(deviceId);

  const activePanelProcess = isActivePanelProcess(activeControlSession) ? activeControlSession : null;
  const lockedMode = activePanelProcess
    ? controlPanelTabFromProcessType(activePanelProcess.process_type)
    : null;

  React.useEffect(() => {
    if (lockedMode && mode !== lockedMode) {
      onChangeMode(lockedMode);
    }
  }, [lockedMode, mode, onChangeMode]);

  /** Seguimiento activo o pausado en este equipo bloquea procesos automatizados del panel. */
  const hasTrackingOnDevice = useMemo(() => {
    if (trackingLoading) return false;
    return Boolean(activeTracking?.process && activeTracking.summary);
  }, [activeTracking, trackingLoading]);

  const trackingStatus = activeTracking?.process?.status;
  const trackingPaused = trackingStatus === 'paused';

  /** Manual permitido cuando el seguimiento está pausado. */
  const followBlocksManual = hasTrackingOnDevice && !trackingPaused;
  const followBlocksAutomatedPanel = hasTrackingOnDevice;

  const openStartFlow = (partial: ControlStartDraft) => {
    if (!deviceId) return;
    if (!canOperateDeviceControl()) {
      toast.error(
        isBraedtControlSuspended() ? t('braedt_control_suspended') : t('viewer_cannot_control_panel')
      );
      return;
    }
    if (activePanelProcess) {
      toast.error(t('control_process_tab_locked'));
      return;
    }
    if (followBlocksAutomatedPanel) {
      toast.error(t('control_follow_blocked_toast'));
      return;
    }
    setFlowDraft(partial);
    setFlowOpen(true);
  };

  const modes = [
    { id: 'manual', label: t('manual_mode'), icon: Zap },
    { id: 'homogenization', label: t('homogenization'), icon: Thermometer },
    { id: 'ripening', label: t('ripening'), icon: Play },
    { id: 'ventilation', label: t('ventilation'), icon: Fan },
    { id: 'cooling', label: t('cooling'), icon: Snowflake },
  ];

  // Global disable logic for processes
  const lastSeenDate = device?.last_seen ? new Date(device.last_seen) : new Date();
  const minsSinceLastSeen = differenceInMinutes(new Date(), lastSeenDate);
  const isOffline = minsSinceLastSeen > 720;
  const isStandby = minsSinceLastSeen > 30 && !isOffline;
  const isPoweredOff = device?.telemetry.power_state === 0;
  
  // Processes require device to be ONLINE and POWERED ON; also block when fleet is degraded (no live API).
  const fleetDegraded = isFleetDegraded();
  const areProcessesDisabled = isOffline || isStandby || isPoweredOff || fleetDegraded;
  const processModesBlockedByFollow = followBlocksAutomatedPanel;
  const processModesDisabled =
    areProcessesDisabled || processModesBlockedByFollow || !canOperateDeviceControl();

  return (
    <Card className="h-full">
      {isBraedtControlSuspended() ? (
        <div className="px-4 py-2 border-b border-amber-200 bg-amber-50 text-xs text-amber-950 flex items-center gap-2">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t('braedt_control_suspended')}
        </div>
      ) : null}
      {fleetDegraded || isStandby ? (
        <div className="px-4 py-2 border-b border-amber-200 bg-amber-50 text-xs text-amber-950 flex items-center gap-2">
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {t('control_limited_offline')}
        </div>
      ) : null}
      <div className="border-b border-border">
        <div className="flex overflow-x-auto no-scrollbar">
          {modes.map((m) => {
            const tabLocked = lockedMode != null && m.id !== lockedMode;
            return (
            <button
              key={m.id}
              type="button"
              onClick={() => {
                if (tabLocked) {
                  toast.error(t('control_process_tab_locked'));
                  return;
                }
                onChangeMode(m.id);
              }}
              disabled={tabLocked}
              className={cn(
                "flex items-center gap-2 px-4 py-3 text-sm font-medium whitespace-nowrap transition-colors border-b-2",
                mode === m.id
                  ? "border-blue-600 text-blue-600 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-950/40"
                  : "border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/50",
                tabLocked && "opacity-40 cursor-not-allowed hover:bg-transparent"
              )}
            >
              <m.icon className="h-4 w-4" />
              {m.label}
            </button>
          );
          })}
        </div>
      </div>
      <CardContent className="p-6">
        {trackingPaused && (
          <div
            className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:bg-amber-950/30 dark:border-amber-700 dark:text-amber-100"
            role="status"
          >
            {t('control_follow_paused_hint')}
          </div>
        )}
        {activePanelProcess && lockedMode === mode ? (
          <ActiveProcessProgrammedPanel session={activePanelProcess} />
        ) : (
          <>
        {mode === 'manual' && (
          <ManualControl
            deviceId={deviceId}
            device={device}
            followBlocksPanelProcesses={followBlocksManual}
            readOnly={!canOperateDeviceControl()}
          />
        )}
        {mode === 'homogenization' && (
          <HomogenizationControl
            deviceId={deviceId}
            disabled={processModesDisabled}
            onBeginStart={openStartFlow}
            tempUnitKey={tempUnit}
          />
        )}
        {mode === 'ripening' && (
          <RipeningControl
            deviceId={deviceId}
            disabled={processModesDisabled}
            onBeginStart={openStartFlow}
            tempUnitKey={tempUnit}
          />
        )}
        {mode === 'ventilation' && (
          <VentilationControl deviceId={deviceId} disabled={processModesDisabled} onBeginStart={openStartFlow} />
        )}
        {mode === 'cooling' && (
          <CoolingControl deviceId={deviceId} disabled={processModesDisabled} onBeginStart={openStartFlow} tempUnitKey={tempUnit} />
        )}
          </>
        )}
      </CardContent>
      <ControlProcessStartFlow
        open={flowOpen}
        onOpenChange={(o) => {
          setFlowOpen(o);
          if (!o) setFlowDraft(null);
        }}
        deviceId={deviceId}
        draft={flowDraft}
        onCompleted={() => {}}
      />
    </Card>
  );
};

const ControlGroup = ({ title, children }: { title: string, children: React.ReactNode }) => (
  <div className="mb-6 p-4 border border-border rounded-lg bg-muted/30">
    <h4 className="text-sm font-semibold text-foreground mb-4 uppercase tracking-wider">{title}</h4>
    {children}
  </div>
);

type RangeControlProps = {
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  onChange: (v: number) => void;
  step?: number;
  originalValue?: number;
  disabled?: boolean;
  /** Decimales para mostrar y editar (0 = enteros). */
  decimals?: number;
};

const RangeControl = ({
  label,
  value,
  unit,
  min,
  max,
  onChange,
  step = 1,
  originalValue,
  disabled = false,
  decimals = 2,
}: RangeControlProps) => {
  const isChanged = originalValue !== undefined && Math.abs(value - originalValue) > 1e-9;
  const displayDecimals = Math.min(decimals, UI_MAX_DECIMALS);

  const commitNumber = (raw: string) => {
    const n = parseFloat(raw.replace(',', '.'));
    if (!Number.isFinite(n)) return;
    let v = clamp(n, min, max);
    if (decimals <= 0) v = Math.round(v);
    else v = Number(v.toFixed(displayDecimals));
    onChange(v);
  };

  const displayVal =
    decimals <= 0 ? String(Math.round(value)) : formatUiDecimal(value, displayDecimals);

  return (
    <div
      className={cn(
        'mb-4 p-3 rounded-lg transition-colors border',
        isChanged ? 'bg-blue-50 dark:bg-blue-950/40 border-blue-200 dark:border-blue-800' : 'border-transparent',
        disabled && 'opacity-50 pointer-events-none'
      )}
    >
      <div className="flex justify-between mb-2 gap-2 flex-wrap items-start">
        <Label className={cn('text-sm font-medium', isChanged ? 'text-blue-700 dark:text-blue-300' : 'text-muted-foreground')}>{label}</Label>
        <div className="flex flex-col items-end gap-1">
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              disabled={disabled}
              min={min}
              max={max}
              step={step}
              value={displayVal}
              onChange={(e) => commitNumber(e.target.value)}
              className={cn(
                'w-[5rem] rounded-md border border-border bg-background px-2 py-1 text-sm font-mono text-right shadow-sm text-foreground',
                isChanged ? 'border-blue-300 dark:border-blue-700 text-blue-800 dark:text-blue-200' : ''
              )}
              aria-label={label}
            />
            <span className={cn('text-sm font-bold whitespace-nowrap', isChanged ? 'text-blue-700 dark:text-blue-300' : 'text-foreground')}>
              {unit}
            </span>
          </div>
          {isChanged && originalValue !== undefined && (
            <span className="text-xs text-blue-500 dark:text-blue-400 line-through decoration-blue-400/50">
              {decimals <= 0
                ? Math.round(originalValue)
                : formatUiDecimal(originalValue, displayDecimals)}{' '}
              {unit}
            </span>
          )}
        </div>
      </div>
      <div className="relative flex items-center w-full h-5">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (!Number.isFinite(v)) return;
            const c = clamp(v, min, max);
            onChange(decimals <= 0 ? Math.round(c) : Number(c.toFixed(displayDecimals)));
          }}
          disabled={disabled}
          className={cn(
            'w-full h-2 rounded-lg appearance-none cursor-pointer transition-colors',
            isChanged ? 'bg-blue-200 dark:bg-blue-900/60 accent-blue-600' : 'bg-muted accent-muted-foreground'
          )}
        />
      </div>
    </div>
  );
};

const ManualControl = ({
  deviceId,
  device,
  followBlocksPanelProcesses = false,
  readOnly = false,
}: {
  deviceId?: string;
  device?: Device;
  /** Seguimiento Madurador activo (no Manual): bloquea aplicar cambios manuales hasta cancelar seguimiento. */
  followBlocksPanelProcesses?: boolean;
  /** Visualizador: no ajustar ni encender/apagar desde aquí. */
  readOnly?: boolean;
}) => {
  const { t, convertTemp, tempUnit } = useSettings();
  const supportsEthylene = deviceSupportsEthylene(deviceId);
  const { mutate: sessionMutate } = useDeviceControlSession(deviceId);
  const { isRs485 } = useDeviceControlChannel(deviceId);
  const usesTunnelCommandPath =
    isAutomatedControlDevice(deviceId) || isGourmetTunnelCommandDevice(deviceId) || isRs485;
  const { sessions: controlSessions } = useControlSessionsList(false);
  const md = device?.madurador;
  const isMadurador = Boolean(md);
  const gourmetManualEthylene = useMemo(() => {
    if (!supportsEthylene || !isGourmetSession() || !deviceId) return null;
    const programmed = resolveGourmetProgrammedEthylenePpm(deviceId, controlSessions);
    if (programmed != null) return programmed;
    if (device?.telemetry.ethylene_programmed != null) return device.telemetry.ethylene_programmed;
    return null;
  }, [deviceId, controlSessions, device?.telemetry.ethylene_programmed]);
  const manualEthyleneBase = useMemo(() => {
    if (gourmetManualEthylene != null) return gourmetManualEthylene;
    return device?.telemetry.ethylene ?? 0;
  }, [gourmetManualEthylene, device?.telemetry.ethylene]);
  const [extendedTempRange, setExtendedTempRange] = useState(false);
  const tempBounds = useMemo(() => manualTargetTempBoundsC(extendedTempRange), [extendedTempRange]);
  const tempRangeDual = useMemo(
    () => formatManualTempRangeDual(tempBounds.minC, tempBounds.maxC),
    [tempBounds.minC, tempBounds.maxC]
  );
  const extendedRangeDual = useMemo(
    () =>
      formatManualTempRangeDual(
        MANUAL_TARGET_TEMP_EXTENDED_MIN_C,
        MANUAL_TARGET_TEMP_EXTENDED_MAX_C
      ),
    []
  );
  const [temp, setTemp] = useState(() =>
    clampManualTargetTempC(device?.telemetry.set_point ?? 19, false)
  );
  const [humidity, setHumidity] = useState(() =>
    clamp(
      md?.humidity_set_point ?? device?.telemetry.relative_humidity ?? 90,
      MANUAL_RH_MIN,
      MANUAL_RH_MAX
    )
  );
  const [ethylene, setEthylene] = useState(() =>
    clamp(manualEthyleneBase, MANUAL_ETH_MIN, MANUAL_ETH_MAX)
  );
  const [fan, setFan] = useState(md?.ventilation_fan_reference_pct ?? 100);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [powerLoading, setPowerLoading] = useState(false);

  const [isPowerConfirmOpen, setIsPowerConfirmOpen] = useState(false);
  const [cannotPowerOffOpen, setCannotPowerOffOpen] = useState(false);
  const [stopPlanModalOpen, setStopPlanModalOpen] = useState(false);

  /** Solo proceso integral en madurador (no manual) bloquea; STOP PLAN sí puede sustituir el proceso del panel. */
  const maduradorNonManualBlocksPowerSchedule = useMemo(() => {
    const lbl = device?.procesoApi?.trim();
    return Boolean(lbl && !isManualProcesoLabel(lbl));
  }, [device?.procesoApi]);

  useEffect(() => {
    if (device) {
      const sp = device.telemetry.set_point;
      const needsExtended = deviceNeedsExtendedTempRange(sp);
      setExtendedTempRange(needsExtended);
      setTemp(clampManualTargetTempC(sp, needsExtended));
      setHumidity(
        clamp(
          device.madurador?.humidity_set_point ?? device.telemetry.relative_humidity ?? 90,
          MANUAL_RH_MIN,
          MANUAL_RH_MAX
        )
      );
      setEthylene(clamp(manualEthyleneBase, MANUAL_ETH_MIN, MANUAL_ETH_MAX));
      setFan(device.madurador?.ventilation_fan_reference_pct ?? 100);
    }
  }, [device, manualEthyleneBase]);

  const originalTemp = clampManualTargetTempC(
    device?.telemetry.set_point ?? 19,
    deviceNeedsExtendedTempRange(device?.telemetry.set_point)
  );
  const originalHumidity = clamp(
    device?.madurador?.humidity_set_point ?? device?.telemetry.relative_humidity ?? 90,
    MANUAL_RH_MIN,
    MANUAL_RH_MAX
  );
  const originalEthylene = clamp(manualEthyleneBase, MANUAL_ETH_MIN, MANUAL_ETH_MAX);
  const originalFan = device?.madurador?.ventilation_fan_reference_pct ?? 100;
  const isPoweredOn = device?.telemetry.power_state === 1;
  const tempBelowSensorSafe =
    temp !== originalTemp && isManualTempBelowSensorSafeC(temp);

  // Connection Status Logic
  const lastSeenDate = device?.last_seen ? new Date(device.last_seen) : new Date();
  const minsSinceLastSeen = differenceInMinutes(new Date(), lastSeenDate);
  
  let connectionStatus = 'online';
  if (minsSinceLastSeen > 720) connectionStatus = 'offline';
  else if (minsSinceLastSeen > 30) connectionStatus = 'standby';

  const handleExtendedTempRangeToggle = (checked: boolean) => {
    setExtendedTempRange(checked);
    setTemp((prev) => clampManualTargetTempC(prev, checked));
  };

  const changes = [];
  if (temp !== originalTemp) changes.push({ name: t('target_temperature'), from: `${convertTemp(originalTemp)}°${tempUnit}`, to: `${convertTemp(temp)}°${tempUnit}` });
  if (humidity !== originalHumidity) changes.push({ name: t('relative_humidity'), from: `${originalHumidity}%`, to: `${humidity}%` });
  if (supportsEthylene && ethylene !== originalEthylene) changes.push({ name: 'Etileno', from: `${originalEthylene} PPM`, to: `${ethylene} PPM` });
  if (fan !== originalFan) changes.push({ name: t('ventilation_speed'), from: `${originalFan}%`, to: `${fan}%` });

  const hasChanges = changes.length > 0;

  const handleApply = async () => {
    if (!deviceId) return;
    setIsSubmitting(true);
    try {
      const tunnelCommands: {
        set_point?: number;
        humidity_set_point?: number;
        ethylene?: number;
        fan_speed?: number;
      } = {};
      if (temp !== originalTemp) tunnelCommands.set_point = Number(temp.toFixed(1));
      if (humidity !== originalHumidity) tunnelCommands.humidity_set_point = Math.round(humidity);
      if (supportsEthylene && ethylene !== originalEthylene) tunnelCommands.ethylene = Math.round(ethylene);
      if (fan !== originalFan) tunnelCommands.fan_speed = Math.round(fan);

      if (usesTunnelCommandPath) {
        if (Object.keys(tunnelCommands).length === 0) {
          toast.error(t('no_changes_to_apply') || 'Sin cambios');
          setIsConfirmOpen(false);
          return;
        }
        const result = await applyTunnelManualCommands({
          deviceId,
          extendedManualTempRange: extendedTempRange || isManualTempBelowSensorSafeC(temp),
          commands: tunnelCommands,
        });
        const sentKinds = result.jobs.map((j) => j.kind).join(', ');
        console.info('[manual-cmd] comandos enviados upstream', deviceId, tunnelCommands, sentKinds);
        const summary = changes.map((c) => `${c.name}: ${c.from} → ${c.to}`).join(' · ');
        await startControlProcess({
          deviceId,
          processType: 'Manual',
          displayLabel: `${t('manual_mode')}: ${summary}`.slice(0, 500),
          params: {
            set_point: temp,
            humidity_set_point: humidity,
            ethylene,
            fan_speed: fan,
            changes,
            tempUnit,
            extendedManualTempRange: extendedTempRange || isManualTempBelowSensorSafeC(temp),
            source: 'tunnel_api',
            tunnelCommandBatchId: result.batchId,
            tunnelJobs: result.jobs.map((j) => ({
              id: j.id,
              kind: j.kind,
              status: j.status,
              target: j.target_value,
            })),
            tunnelOverallStatus: 'in_progress',
            ...(isGourmetSession() || isGourmetTunnelCommandDevice(deviceId)
              ? { ethylene_injection_programmed: ethylene }
              : {}),
          },
          durationHours: 1 / 3600,
          auditLog: true,
          startedAt: new Date().toISOString(),
        });
        if (isGourmetSession() || isGourmetTunnelCommandDevice(deviceId)) {
          cacheGourmetProgrammedEthylene(deviceId, ethylene);
        }
        void revalidateControlSessionsList();
        void revalidateFleetActiveControlSessions();
        await sessionMutate();
        toast.success(t('tunnel_cmd_sent_ok', 'Cambios enviados. Seguimiento en curso.'));
        setIsConfirmOpen(false);
        return;
      }

      await sendControlCommand(deviceId, 'manual_update', {
        set_point: temp,
        humidity_set_point: humidity,
        ethylene,
        fan_speed: fan,
      });
      const summary = changes.map((c) => `${c.name}: ${c.from} → ${c.to}`).join(' · ');
      await startControlProcess({
        deviceId,
        processType: 'Manual',
        displayLabel: `${t('manual_mode')}: ${summary}`.slice(0, 500),
        params: {
          set_point: temp,
          humidity_set_point: humidity,
          ethylene,
          fan_speed: fan,
          changes,
          tempUnit,
          extendedManualTempRange: extendedTempRange || isManualTempBelowSensorSafeC(temp),
          ...(isGourmetSession() ? { ethylene_injection_programmed: ethylene } : {}),
        },
        durationHours: 1 / 3600,
        auditLog: true,
        startedAt: new Date().toISOString(),
      });
      if (isGourmetSession() && deviceId) {
        cacheGourmetProgrammedEthylene(deviceId, ethylene);
      }
      void revalidateControlSessionsList();
      void revalidateFleetActiveControlSessions();
      await sessionMutate();
      toast.success(t('manual_control_logged') || t('apply_changes') + ' OK');
      setIsConfirmOpen(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Error');
      console.error(e);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePowerToggleRequest = (checked: boolean) => {
    if (checked) {
      setIsPowerConfirmOpen(true);
      return;
    }
    /** “Apagar” en la app programa STOP PLAN (no corte total de energía) y registra proceso en Control de dispositivos. */
    if (maduradorNonManualBlocksPowerSchedule) {
      setCannotPowerOffOpen(true);
      return;
    }
    setStopPlanModalOpen(true);
  };

  const executePowerToggle = async (turningOn: boolean) => {
    if (!deviceId) return;
    setPowerLoading(true);
    try {
      await sendControlCommand(deviceId, 'manual_update', {
        power_state: turningOn ? 1 : 0
      });
      toast.success(turningOn ? t('device_on') : t('device_off'));
      setIsPowerConfirmOpen(false);
    } catch (e) {
      toast.error("Error toggling power");
    } finally {
      setPowerLoading(false);
    }
  };

  const getStatusDisplay = () => {
    if (connectionStatus === 'offline') {
      return { 
        text: t('status_offline'), 
        color: 'text-muted-foreground', 
        bg: 'bg-muted', 
        icon: WifiOff,
        disabled: true
      };
    }
    if (connectionStatus === 'standby') {
      return { 
        text: t('status_standby'), 
        color: 'text-orange-600 dark:text-orange-400', 
        bg: 'bg-orange-100 dark:bg-orange-950/50', 
        icon: Timer,
        disabled: false
      };
    }
    return { 
      text: t('status_active').toUpperCase(), 
      color: 'text-green-600 dark:text-green-400', 
      bg: 'bg-green-100 dark:bg-green-950/50', 
      icon: Zap,
      disabled: false
    };
  };

  const status = getStatusDisplay();
  const controlsDisabled = status.disabled;
  const controlsDisabledPanel = controlsDisabled || followBlocksPanelProcesses || readOnly;
  const conexionLabel = device?.estado_conexion === 'online' ? 'Conexión: En línea' : device?.estado_conexion === 'wait' ? 'Conexión: Espera' : 'Conexión: Desconectado';
  const equipoLabel = isPoweredOn ? 'Equipo: ON' : 'Equipo: OFF';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between mb-4 bg-card p-4 rounded-lg shadow-sm border border-border">
        <div className="flex items-center gap-3">
          <div className={cn("h-10 w-10 rounded-full flex items-center justify-center", status.bg, status.color)}>
            <status.icon className="h-5 w-5" />
          </div>
          <div>
            <div className="font-medium text-foreground">{t('equipo_estado_actual')}</div>
            <div className={cn("text-xs font-bold", status.color)}>
              {conexionLabel} • {equipoLabel}
            </div>
            <p className="text-xs text-muted-foreground mt-1">{t('controls_available_when_on')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-sm font-medium text-muted-foreground">
            {isPoweredOn ? t('turn_off') : t('turn_on')}
          </span>
          <Switch
            disabled={powerLoading || status.disabled || readOnly}
            checked={isPoweredOn}
            onCheckedChange={handlePowerToggleRequest}
            className={cn(
              'w-11 h-6 rounded-full transition-colors',
              isPoweredOn ? 'data-[state=checked]:bg-green-500' : 'bg-muted'
            )}
          />
        </div>
      </div>

      <AlertDialog open={isPowerConfirmOpen} onOpenChange={setIsPowerConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('confirm_power_on')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('confirm_power_on_desc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => executePowerToggle(true)} className="bg-green-600 hover:bg-green-700">
              {t('turn_on') || "Encender"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={cannotPowerOffOpen} onOpenChange={setCannotPowerOffOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('cannot_power_off_pending_title')}</AlertDialogTitle>
            <AlertDialogDescription>{t('cannot_power_off_pending_desc')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction onClick={() => setCannotPowerOffOpen(false)} className="bg-slate-800 hover:bg-slate-900">
              {t('close')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <StopPlanScheduleModal
        open={stopPlanModalOpen}
        onOpenChange={setStopPlanModalOpen}
        deviceId={deviceId}
        onCompleted={async () => {
          await sessionMutate();
          await revalidateControlSessionsList();
          await revalidateFleetActiveControlSessions();
        }}
      />

      <div className={cn("transition-opacity duration-200", controlsDisabledPanel && "opacity-50 pointer-events-none grayscale-[0.5]")}>
        <ControlGroup title={t('climatization')}>
            <RangeControl 
            label={t('target_temperature')}
            value={convertTemp(temp)} 
            unit={`°${tempUnit}`}
            min={convertTemp(tempBounds.minC)} 
            max={convertTemp(tempBounds.maxC)} 
            onChange={(val: number) => {
                const cVal = tempUnit === 'F' ? (val - 32) * 5/9 : val;
                setTemp(clampManualTargetTempC(Number(cVal.toFixed(1)), extendedTempRange));
            }} 
            originalValue={convertTemp(originalTemp)}
            disabled={controlsDisabledPanel}
            step={0.1}
            decimals={1}
            />
            <p className="text-xs text-muted-foreground -mt-2 mb-2">{t('manual_temp_range_hint', tempRangeDual)}</p>
            <label className="flex items-start gap-2 text-xs text-foreground cursor-pointer mb-2">
              <input
                type="checkbox"
                checked={extendedTempRange}
                onChange={(e) => handleExtendedTempRangeToggle(e.target.checked)}
                disabled={controlsDisabledPanel}
                className="mt-0.5 rounded border-border text-blue-600"
              />
              <span>{t('manual_temp_extended_unlock', extendedRangeDual)}</span>
            </label>
            {(extendedTempRange || tempBelowSensorSafe) && (
              <p className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-md px-2 py-1.5 mb-3">
                {t('manual_temp_extended_warning')}
              </p>
            )}
            <RangeControl 
            label={t('relative_humidity')} 
            value={humidity} 
            unit="%" 
            min={MANUAL_RH_MIN} 
            max={MANUAL_RH_MAX} 
            onChange={(v) => setHumidity(Math.round(clamp(v, MANUAL_RH_MIN, MANUAL_RH_MAX)))} 
            originalValue={originalHumidity}
            disabled={controlsDisabledPanel}
            decimals={0}
            step={1}
            />
        </ControlGroup>

        <ControlGroup title={t('gases_ventilation')}>
            {supportsEthylene ? (
            <RangeControl 
            label={t('ethylene_injection')}
            value={ethylene} 
            unit="PPM" 
            min={MANUAL_ETH_MIN} 
            max={MANUAL_ETH_MAX} 
            onChange={(v) => setEthylene(Math.round(clamp(v, MANUAL_ETH_MIN, MANUAL_ETH_MAX)))} 
            originalValue={originalEthylene}
            disabled={controlsDisabledPanel}
            decimals={0}
            step={1}
            />
            ) : null}
            <RangeControl 
            label={t('ventilation_speed')}
            value={fan} 
            unit="%" 
            min={0} 
            max={100} 
            onChange={setFan} 
            originalValue={originalFan}
            disabled={controlsDisabledPanel}
            decimals={0}
            />
        </ControlGroup>

        <div className="flex gap-3 mt-6">
            <AlertDialog open={isConfirmOpen} onOpenChange={setIsConfirmOpen}>
            <AlertDialogTrigger
                className={cn(buttonVariants(), "flex-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-50")}
                disabled={isSubmitting || !hasChanges || controlsDisabledPanel}
            >
                {isSubmitting ? t('applying') : t('apply_changes')}
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                <AlertDialogTitle>{t('confirm_changes')}</AlertDialogTitle>
                <AlertDialogDescription>
                    {t('confirm_changes_desc')}
                </AlertDialogDescription>
                <div className="mt-4 space-y-2">
                    {changes.map((change, i) => (
                    <div key={i} className="flex justify-between items-center bg-muted/50 p-2 rounded border border-border">
                        <span className="font-medium text-foreground">{change.name}</span>
                        <div className="flex items-center gap-2 text-sm">
                        <span className="text-muted-foreground/70 line-through">{change.from}</span>
                        <span className="text-muted-foreground/70">→</span>
                        <span className="font-bold text-blue-600">{change.to}</span>
                        </div>
                    </div>
                    ))}
                </div>
                {tempBelowSensorSafe && (
                  <p className="mt-3 text-xs text-amber-900 dark:text-amber-100 bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 rounded-md px-3 py-2">
                    {t('manual_temp_below_5_responsibility')}
                  </p>
                )}
                </AlertDialogHeader>
                <AlertDialogFooter>
                <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                <AlertDialogAction onClick={handleApply} className="bg-blue-600 hover:bg-blue-700">
                    {tempBelowSensorSafe ? t('manual_temp_confirm_under_responsibility') : t('confirm_changes')}
                </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
            </AlertDialog>
            
            <Button 
            variant="outline" 
            className="flex-1" 
            onClick={() => {
                setTemp(originalTemp);
                setHumidity(originalHumidity);
                setEthylene(originalEthylene);
                setFan(originalFan);
            }}
            disabled={controlsDisabledPanel}
            >
            {t('cancel')}
            </Button>
        </div>
      </div>
    </div>
  );
};

const HomogenizationControl = ({
  deviceId,
  disabled,
  onBeginStart,
  tempUnitKey,
}: {
  deviceId?: string;
  disabled?: boolean;
  onBeginStart: (d: ControlStartDraft) => void;
  tempUnitKey: string;
}) => {
  const { t, convertTemp, tempUnit } = useSettings();
  const forceMeat = deviceUsesMeatRipeningControl(deviceId);
  const [temp, setTemp] = useState(18);
  const [humidity, setHumidity] = useState(95);
  const [duration, setDuration] = useState(6);
  const [meatControl, setMeatControl] = useState(forceMeat);
  const [airExchangeMinutes, setAirExchangeMinutes] = useState(5);
  const [airRenewalHours, setAirRenewalHours] = useState(12);

  useEffect(() => {
    if (forceMeat) setMeatControl(true);
  }, [forceMeat]);

  const handleStart = () => {
    if (!deviceId) return;
    const useMeat = forceMeat || meatControl;
    const label = useMeat ? t('phase_homogenization_meats') : t('homogenization');
    onBeginStart({
      processType: 'Homogenization',
      displayLabel: label,
      params: {
        setPoint: temp,
        humiditySetPoint: humidity,
        durationHours: duration,
        name: label,
        tempUnit: tempUnitKey,
        ...(useMeat
          ? {
              meatControl: true,
              airExchangeMinutes,
              airRenewalHours,
            }
          : {}),
      },
      durationHours: duration,
    });
  };

  return (
    <div className={cn("space-y-6", disabled && "opacity-50 pointer-events-none")}>
      <div className="bg-blue-50 dark:bg-blue-950/40 p-4 rounded-md text-sm text-blue-800 dark:text-blue-200 flex gap-2">
        <Thermometer className="h-5 w-5 shrink-0" />
        <p>
          {t('homogenization_control_desc', {
            tempMin: formatUiDecimal(convertTemp(8)),
            tempMax: formatUiDecimal(convertTemp(18)),
            unit: tempUnit,
          })}
        </p>
      </div>
      
      <ControlGroup title={t('settings')}>
        <RangeControl 
          label={t('final_temperature')} 
          value={convertTemp(temp)} 
          unit={`°${tempUnit}`} 
          min={convertTemp(15)} 
          max={convertTemp(30)} 
          onChange={(val: number) => {
             const cVal = tempUnit === 'F' ? (val - 32) * 5/9 : val;
             setTemp(clamp(Number(cVal.toFixed(1)), 15, 30));
          }} 
          disabled={disabled}
          step={0.1}
          decimals={1}
        />
        <RangeControl 
          label={t('relative_humidity')} 
          value={humidity} 
          unit="%" 
          min={80} 
          max={99} 
          onChange={(v) => setHumidity(Math.round(clamp(v, 80, 99)))} 
          disabled={disabled}
          decimals={0}
          step={1}
        />
        <RangeControl label={t('estimated_duration')} value={duration} unit={t('unit_hours')} min={1} max={24} onChange={setDuration} disabled={disabled} decimals={0} />
        <label className="flex items-start gap-2 text-sm text-foreground cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={forceMeat || meatControl}
            onChange={(e) => {
              if (forceMeat) return;
              setMeatControl(e.target.checked);
            }}
            disabled={disabled || forceMeat}
            className="mt-0.5 rounded border-border text-blue-600"
          />
          <span>{t('homogenization_meat_control')}</span>
        </label>
        {forceMeat || meatControl ? (
          <>
            <RangeControl
              label={t('homogenization_air_exchange')}
              value={airExchangeMinutes}
              unit={t('unit_minutes')}
              min={1}
              max={120}
              onChange={(v) => setAirExchangeMinutes(Math.round(clamp(v, 1, 120)))}
              disabled={disabled}
              decimals={0}
              step={1}
            />
            <RangeControl
              label={t('homogenization_air_renewal')}
              value={airRenewalHours}
              unit={t('unit_hours')}
              min={1}
              max={48}
              onChange={(v) => setAirRenewalHours(Math.round(clamp(v, 1, 48)))}
              disabled={disabled}
              decimals={0}
              step={1}
            />
          </>
        ) : null}
      </ControlGroup>

      <div className="p-4 border border-dashed border-border rounded-lg text-center bg-muted/30">
        <p className="text-sm text-muted-foreground mb-1">{t('preview')}</p>
        <p className="font-medium text-foreground">
          {forceMeat || meatControl
            ? t('homogenization_meat_control_preview', {
                tempFrom: formatUiDecimal(convertTemp(8)),
                tempTo: formatUiDecimal(convertTemp(temp)),
                unit: tempUnit,
                humidity: String(humidity),
                hours: String(duration),
                airExchange: String(airExchangeMinutes),
                airRenewal: String(airRenewalHours),
              })
            : t('homogenization_control_preview', {
                tempFrom: formatUiDecimal(convertTemp(8)),
                tempTo: formatUiDecimal(convertTemp(temp)),
                unit: tempUnit,
                humidity: String(humidity),
                hours: String(duration),
              })}
        </p>
      </div>

      <Button className="w-full bg-blue-600 hover:bg-blue-700" onClick={handleStart} disabled={disabled}>
        {t('start_process')}
      </Button>
    </div>
  );
};

const RipeningControl = ({
  deviceId,
  disabled,
  onBeginStart,
  tempUnitKey,
}: {
  deviceId?: string;
  disabled?: boolean;
  onBeginStart: (d: ControlStartDraft) => void;
  tempUnitKey: string;
}) => {
  const { t, convertTemp, tempUnit } = useSettings();
  const meatMode = deviceUsesMeatRipeningControl(deviceId);
  const [temp, setTemp] = useState(20);
  const [humidity, setHumidity] = useState(95);
  const [ethylene, setEthylene] = useState(100);
  const [co2, setCo2] = useState(3.5);
  const [duration, setDuration] = useState(72);
  const [airExchangeMinutes, setAirExchangeMinutes] = useState(5);
  const [airRenewalHours, setAirRenewalHours] = useState(12);

  const handleStart = () => {
    if (!deviceId) return;
    const label = meatMode ? t('phase_ripening_meats') : t('ripening');
    onBeginStart({
      processType: 'Ripening',
      displayLabel: label,
      params: {
        setPoint: clamp(temp, RIPENING_TARGET_TEMP_MIN_C, RIPENING_TARGET_TEMP_MAX_C),
        humiditySetPoint: humidity,
        durationHours: duration,
        name: label,
        tempUnit: tempUnitKey,
        ...(meatMode
          ? {
              meatControl: true,
              airExchangeMinutes,
              airRenewalHours,
            }
          : {
              ethylene,
              co2,
            }),
      },
      durationHours: duration,
    });
  };

  return (
    <div className={cn("space-y-6", disabled && "opacity-50 pointer-events-none")}>
      <ControlGroup title={t('environmental_conditions')}>
        <RangeControl 
          label={t('target_temperature')} 
          value={convertTemp(temp)} 
          unit={`°${tempUnit}`} 
          min={convertTemp(RIPENING_TARGET_TEMP_MIN_C)} 
          max={convertTemp(RIPENING_TARGET_TEMP_MAX_C)} 
          onChange={(val: number) => {
             const cVal = tempUnit === 'F' ? (val - 32) * 5/9 : val;
             setTemp(
               clamp(
                 Number(cVal.toFixed(1)),
                 RIPENING_TARGET_TEMP_MIN_C,
                 RIPENING_TARGET_TEMP_MAX_C
               )
             );
          }}
          disabled={disabled}
          step={0.1}
          decimals={1}
        />
        <RangeControl label={t('relative_humidity')} value={humidity} unit="%" min={80} max={99} onChange={(v) => setHumidity(Math.round(clamp(v, 80, 99)))} disabled={disabled} decimals={0} step={1} />
      </ControlGroup>

      {meatMode ? (
        <ControlGroup title={t('homogenization_meat_control')}>
          <p className="text-xs text-muted-foreground -mt-2 mb-2">{t('ripening_meats_no_gas_hint')}</p>
          <RangeControl
            label={t('homogenization_air_exchange')}
            value={airExchangeMinutes}
            unit={t('unit_minutes')}
            min={1}
            max={120}
            onChange={(v) => setAirExchangeMinutes(Math.round(clamp(v, 1, 120)))}
            disabled={disabled}
            decimals={0}
            step={1}
          />
          <RangeControl
            label={t('homogenization_air_renewal')}
            value={airRenewalHours}
            unit={t('unit_hours')}
            min={1}
            max={48}
            onChange={(v) => setAirRenewalHours(Math.round(clamp(v, 1, 48)))}
            disabled={disabled}
            decimals={0}
            step={1}
          />
        </ControlGroup>
      ) : (
        <ControlGroup title={t('control_gases')}>
          <RangeControl label={t('ethylene_injection')} value={ethylene} unit="PPM" min={0} max={250} onChange={(v) => setEthylene(Math.round(clamp(v, 0, 250)))} disabled={disabled} decimals={0} step={1} />
          <RangeControl label={t('co2_limit')} value={co2} unit="%" min={1} max={10} step={0.1} onChange={setCo2} disabled={disabled} decimals={1} />
        </ControlGroup>
      )}

      <ControlGroup title={t('duration')}>
        <RangeControl label={t('process_time')} value={duration} unit={t('unit_hours')} min={24} max={120} onChange={setDuration} disabled={disabled} decimals={0} />
      </ControlGroup>

      <Button className="w-full bg-green-600 hover:bg-green-700" onClick={handleStart} disabled={disabled}>
        {t('start_process')}
      </Button>
    </div>
  );
};

const VentilationControl = ({
  deviceId,
  disabled,
  onBeginStart,
}: {
  deviceId?: string;
  disabled?: boolean;
  onBeginStart: (d: ControlStartDraft) => void;
}) => {
  const { t } = useSettings();
  const supportsCo2 = deviceSupportsCo2(deviceId);
  const [co2, setCo2] = useState(0.5);
  const [durationMin, setDurationMin] = useState(60);
  const durationHours = Math.max(durationMin / 60, 1 / 60);

  const handleStart = () => {
    if (!deviceId) return;
    onBeginStart({
      processType: 'Ventilation',
      displayLabel: t('ventilation'),
      params: {
        ...(supportsCo2 ? { targetCo2: co2 } : { targetCo2: 0 }),
        durationMin,
        name: t('ventilation'),
      },
      durationHours,
    });
  };
  return (
  <div className={cn("space-y-6", disabled && "opacity-50 pointer-events-none")}>
    <div className="bg-muted/40 p-4 rounded-md text-sm text-foreground flex gap-2">
      <Fan className="h-5 w-5 shrink-0" />
      <p>{t('ventilation_control_desc')}</p>
    </div>
    <ControlGroup title={t('control_parameters')}>
       {supportsCo2 ? (
         <RangeControl label={t('target_co2')} value={co2} unit="%" min={0} max={5} step={0.1} onChange={setCo2} disabled={disabled} decimals={1} />
       ) : null}
       <RangeControl label={t('max_duration')} value={durationMin} unit="min" min={10} max={180} onChange={setDurationMin} disabled={disabled} decimals={0} />
    </ControlGroup>
    <Button className="w-full" onClick={handleStart} disabled={disabled}>{t('start_process')}</Button>
  </div>
)};

const CoolingControl = ({
  deviceId,
  disabled,
  onBeginStart,
  tempUnitKey,
}: {
  deviceId?: string;
  disabled?: boolean;
  onBeginStart: (d: ControlStartDraft) => void;
  tempUnitKey: string;
}) => {
  const { t, convertTemp, tempUnit } = useSettings();
  const [target, setTarget] = useState(10);
  const [rampHours, setRampHours] = useState(8);

  const handleStart = () => {
    if (!deviceId) return;
    onBeginStart({
      processType: 'Cooling',
      displayLabel: t('cooling'),
      params: {
        setPoint: clamp(target, COOLING_TARGET_TEMP_MIN_C, COOLING_TARGET_TEMP_MAX_C),
        durationHours: rampHours,
        name: t('cooling'),
        tempUnit: tempUnitKey,
      },
      durationHours: rampHours,
    });
  };

  return (
  <div className={cn("space-y-6", disabled && "opacity-50 pointer-events-none")}>
    <div className="bg-blue-50 dark:bg-blue-950/40 p-4 rounded-md text-sm text-blue-800 dark:text-blue-200 flex gap-2">
      <Snowflake className="h-5 w-5 shrink-0" />
      <p>{t('cooling_control_desc')}</p>
    </div>
    <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 p-3 text-sm text-amber-950 dark:text-amber-100 flex gap-2">
      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
      <div className="space-y-2">
        <p className="font-medium">{t('cooling_process_disclaimer_title')}</p>
        {t('cooling_process_disclaimer')
          .split('\n\n')
          .map((para, i) => (
            <p key={i} className="leading-relaxed text-amber-900/90 dark:text-amber-100/90">
              {para}
            </p>
          ))}
      </div>
    </div>
    <ControlGroup title={t('settings')}>
      <RangeControl 
        label={t('final_temperature')} 
        value={convertTemp(target)} 
        unit={`°${tempUnit}`} 
        min={convertTemp(COOLING_TARGET_TEMP_MIN_C)} 
        max={convertTemp(COOLING_TARGET_TEMP_MAX_C)} 
        onChange={(val: number) => {
             const cVal = tempUnit === 'F' ? (val - 32) * 5/9 : val;
             setTarget(
               clamp(
                 Number(cVal.toFixed(1)),
                 COOLING_TARGET_TEMP_MIN_C,
                 COOLING_TARGET_TEMP_MAX_C
               )
             );
          }} 
        disabled={disabled}
        step={0.1}
        decimals={1}
      />
      <RangeControl label={t('cooling_ramp')} value={rampHours} unit={t('unit_hours')} min={2} max={24} onChange={setRampHours} disabled={disabled} decimals={0} />
    </ControlGroup>
    <Button className="w-full bg-blue-600" onClick={handleStart} disabled={disabled}>{t('start_process')}</Button>
  </div>
)};
