import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Radio, RefreshCw, Save, Search } from 'lucide-react';
import { Button } from './ui/Button';
import { Card, CardContent, CardHeader, CardTitle } from './ui/Card';
import { useSettings } from '@/app/contexts/SettingsContext';
import {
  fetchDeviceControlChannels,
  upsertDeviceControlChannel,
  type ControlChannel,
  type DeviceControlChannelRow,
  type TipoDatoEquivalence,
} from '@/app/lib/deviceControlChannelApi';
import { toast } from 'sonner';

type Draft = {
  channel: ControlChannel;
  api_base: string;
  bus_dir: string;
};

function draftFromRow(row: DeviceControlChannelRow): Draft {
  return {
    channel: row.channel === 'rs485_madurador' ? 'rs485_madurador' : 'standard',
    api_base: row.api_base || '',
    bus_dir: row.bus_dir || '',
  };
}

export function DeviceControlChannelPage() {
  const { t, formatDateTime } = useSettings();
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<DeviceControlChannelRow[]>([]);
  const [equivalences, setEquivalences] = useState<TipoDatoEquivalence[]>([]);
  const [defaultApiBase, setDefaultApiBase] = useState('http://161.132.53.51:19702');
  const [channelLabels, setChannelLabels] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState<'all' | ControlChannel>('all');
  const [manualImei, setManualImei] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchDeviceControlChannels();
      setRows(res.data ?? []);
      setEquivalences(res.equivalences ?? []);
      if (res.default_rs485_api_base) setDefaultApiBase(res.default_rs485_api_base);
      setChannelLabels(res.channel_labels || {});
      const next: Record<string, Draft> = {};
      for (const row of res.data ?? []) {
        next[row.device_id] = draftFromRow(row);
      }
      setDrafts(next);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('error'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (channelFilter !== 'all' && r.channel !== channelFilter) return false;
      if (!q) return true;
      return (
        r.device_id.toLowerCase().includes(q) ||
        String(r.display_name || '')
          .toLowerCase()
          .includes(q) ||
        String(r.empresa_identificador || '').includes(q) ||
        String(r.bus_dir || '')
          .toLowerCase()
          .includes(q)
      );
    });
  }, [rows, filter, channelFilter]);

  const updateDraft = (deviceId: string, patch: Partial<Draft>) => {
    setDrafts((prev) => ({
      ...prev,
      [deviceId]: { ...(prev[deviceId] || { channel: 'standard', api_base: '', bus_dir: '' }), ...patch },
    }));
  };

  const saveRow = async (deviceId: string) => {
    const draft = drafts[deviceId];
    if (!draft) return;
    setSavingId(deviceId);
    try {
      const saved = await upsertDeviceControlChannel(deviceId, {
        channel: draft.channel,
        api_base: draft.channel === 'rs485_madurador' ? draft.api_base.trim() || null : null,
        bus_dir: draft.channel === 'rs485_madurador' ? draft.bus_dir.trim() || null : null,
      });
      setRows((prev) => {
        const exists = prev.some((r) => r.device_id === deviceId);
        if (exists) {
          return prev.map((r) =>
            r.device_id === deviceId
              ? {
                  ...r,
                  channel: saved.channel,
                  api_base: saved.api_base,
                  bus_dir: saved.bus_dir,
                  effective_api_base: saved.effective_api_base || defaultApiBase,
                  updated_at: saved.updated_at,
                  configured: saved.channel === 'rs485_madurador' || Boolean(saved.api_base || saved.bus_dir),
                }
              : r
          );
        }
        return [
          ...prev,
          {
            device_id: deviceId,
            display_name: null,
            empresa_identificador: null,
            last_seen_at: null,
            last_online_at: null,
            fleet_keys: [],
            channel: saved.channel,
            api_base: saved.api_base,
            bus_dir: saved.bus_dir,
            effective_api_base: saved.effective_api_base || defaultApiBase,
            updated_at: saved.updated_at,
            updated_by: saved.updated_by,
            configured: true,
          },
        ].sort((a, b) => a.device_id.localeCompare(b.device_id));
      });
      setDrafts((prev) => ({
        ...prev,
        [deviceId]: {
          channel: saved.channel,
          api_base: saved.api_base || '',
          bus_dir: saved.bus_dir || '',
        },
      }));
      toast.success(t('control_channel_saved'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('error'));
    } finally {
      setSavingId(null);
    }
  };

  const addManual = async () => {
    const id = manualImei.trim();
    if (!id) {
      toast.error(t('control_channel_device_required'));
      return;
    }
    if (!rows.some((r) => r.device_id === id)) {
      setRows((prev) =>
        [
          ...prev,
          {
            device_id: id,
            display_name: null,
            empresa_identificador: null,
            last_seen_at: null,
            last_online_at: null,
            fleet_keys: [],
            channel: 'rs485_madurador' as ControlChannel,
            api_base: null,
            bus_dir: null,
            effective_api_base: defaultApiBase,
            updated_at: null,
            updated_by: null,
            configured: false,
          },
        ].sort((a, b) => a.device_id.localeCompare(b.device_id))
      );
    }
    setDrafts((prev) => ({
      ...prev,
      [id]: {
        channel: 'rs485_madurador',
        api_base: prev[id]?.api_base || '',
        bus_dir: prev[id]?.bus_dir || '',
      },
    }));
    setManualImei('');
    setFilter(id);
    // Persistir de inmediato para que el API ya enrute comandos.
    setSavingId(id);
    try {
      const saved = await upsertDeviceControlChannel(id, {
        channel: 'rs485_madurador',
        api_base: null,
        bus_dir: null,
      });
      setRows((prev) => {
        const exists = prev.some((r) => r.device_id === id);
        const mapped = {
          device_id: id,
          display_name: null as string | null,
          empresa_identificador: null as string | null,
          last_seen_at: null as string | null,
          last_online_at: null as string | null,
          fleet_keys: [] as string[],
          channel: saved.channel,
          api_base: saved.api_base,
          bus_dir: saved.bus_dir,
          effective_api_base: saved.effective_api_base || defaultApiBase,
          updated_at: saved.updated_at,
          updated_by: saved.updated_by,
          configured: true,
        };
        if (exists) {
          return prev.map((r) => (r.device_id === id ? { ...r, ...mapped } : r));
        }
        return [...prev, mapped].sort((a, b) => a.device_id.localeCompare(b.device_id));
      });
      setDrafts((prev) => ({
        ...prev,
        [id]: {
          channel: saved.channel,
          api_base: saved.api_base || '',
          bus_dir: saved.bus_dir || '',
        },
      }));
      toast.success(t('control_channel_saved'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('error'));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
          <Radio className="h-6 w-6 text-blue-600" />
          {t('control_channel_title')}
        </h1>
        <p className="text-sm text-slate-600 mt-1">{t('control_channel_subtitle')}</p>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base">{t('control_channel_devices')}</CardTitle>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
              <input
                className="w-full rounded-md border border-slate-200 pl-8 pr-3 py-2 text-sm"
                placeholder={t('control_channel_search')}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <select
              className="rounded-md border border-slate-200 px-3 py-2 text-sm"
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value as 'all' | ControlChannel)}
            >
              <option value="all">{t('control_channel_filter_all')}</option>
              <option value="standard">{channelLabels.standard || t('control_channel_standard')}</option>
              <option value="rs485_madurador">
                {channelLabels.rs485_madurador || t('control_channel_rs485')}
              </option>
            </select>
          </div>

          <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-end">
            <label className="flex-1 text-sm">
              <span className="text-slate-600">{t('control_channel_add_imei')}</span>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono"
                value={manualImei}
                onChange={(e) => setManualImei(e.target.value)}
                placeholder="d4ad20dfdb0c"
              />
            </label>
            <Button type="button" onClick={() => void addManual()}>
              {t('control_channel_add')}
            </Button>
          </div>

          <p className="text-xs text-slate-500">
            {t('control_channel_default_api')}: <span className="font-mono">{defaultApiBase}</span>
          </p>

          {loading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="h-6 w-6 animate-spin text-slate-400" />
            </div>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">{t('control_channel_empty')}</p>
          ) : (
            <div className="max-h-[28rem] overflow-y-auto border border-slate-100 rounded-lg divide-y divide-slate-100">
              {filtered.map((row) => {
                const draft = drafts[row.device_id] || draftFromRow(row);
                const busy = savingId === row.device_id;
                return (
                  <div key={row.device_id} className="p-3 sm:p-4 space-y-3 bg-white">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="font-mono text-sm font-semibold text-slate-900">{row.device_id}</div>
                        <div className="text-xs text-slate-500">
                          {[row.display_name, row.empresa_identificador ? `emp ${row.empresa_identificador}` : null]
                            .filter(Boolean)
                            .join(' · ') || t('control_channel_no_meta')}
                          {row.last_seen_at
                            ? ` · ${t('control_channel_last_seen')}: ${formatDateTime(row.last_seen_at)}`
                            : ''}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy}
                        onClick={() => void saveRow(row.device_id)}
                      >
                        {busy ? (
                          <Loader2 className="h-4 w-4 animate-spin mr-1" />
                        ) : (
                          <Save className="h-4 w-4 mr-1" />
                        )}
                        {t('save')}
                      </Button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="text-xs text-slate-600">
                        {t('control_channel_mode')}
                        <select
                          className="mt-1 w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm"
                          value={draft.channel}
                          onChange={(e) => {
                            const channel = e.target.value as ControlChannel;
                            updateDraft(row.device_id, { channel });
                            // Guardar al cambiar modo para no dejar solo el draft local.
                            void (async () => {
                              setSavingId(row.device_id);
                              try {
                                const saved = await upsertDeviceControlChannel(row.device_id, {
                                  channel,
                                  api_base:
                                    channel === 'rs485_madurador'
                                      ? (drafts[row.device_id]?.api_base || '').trim() || null
                                      : null,
                                  bus_dir:
                                    channel === 'rs485_madurador'
                                      ? (drafts[row.device_id]?.bus_dir || '').trim() || null
                                      : null,
                                });
                                setRows((prev) =>
                                  prev.map((r) =>
                                    r.device_id === row.device_id
                                      ? {
                                          ...r,
                                          channel: saved.channel,
                                          api_base: saved.api_base,
                                          bus_dir: saved.bus_dir,
                                          effective_api_base:
                                            saved.effective_api_base || defaultApiBase,
                                          updated_at: saved.updated_at,
                                          configured:
                                            saved.channel === 'rs485_madurador' ||
                                            Boolean(saved.api_base || saved.bus_dir),
                                        }
                                      : r
                                  )
                                );
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.device_id]: {
                                    channel: saved.channel,
                                    api_base: saved.api_base || '',
                                    bus_dir: saved.bus_dir || '',
                                  },
                                }));
                                toast.success(t('control_channel_saved'));
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : t('error'));
                              } finally {
                                setSavingId(null);
                              }
                            })();
                          }}
                        >
                          <option value="standard">
                            {channelLabels.standard || t('control_channel_standard')}
                          </option>
                          <option value="rs485_madurador">
                            {channelLabels.rs485_madurador || t('control_channel_rs485')}
                          </option>
                        </select>
                      </label>
                      <label className="text-xs text-slate-600">
                        {t('control_channel_bus_dir')}
                        <input
                          className="mt-1 w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm font-mono disabled:bg-slate-50"
                          value={draft.bus_dir}
                          disabled={draft.channel !== 'rs485_madurador'}
                          placeholder="ASEPTIC003"
                          onChange={(e) => updateDraft(row.device_id, { bus_dir: e.target.value })}
                        />
                      </label>
                      <label className="text-xs text-slate-600">
                        {t('control_channel_api_base')}
                        <input
                          className="mt-1 w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm font-mono disabled:bg-slate-50"
                          value={draft.api_base}
                          disabled={draft.channel !== 'rs485_madurador'}
                          placeholder={defaultApiBase}
                          onChange={(e) => updateDraft(row.device_id, { api_base: e.target.value })}
                        />
                      </label>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('control_channel_equiv_title')}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-slate-600 mb-3">{t('control_channel_equiv_hint')}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500 border-b">
                  <th className="py-2 pr-3">tipo</th>
                  <th className="py-2 pr-3">{t('control_channel_equiv_name')}</th>
                  <th className="py-2 pr-3">{t('control_channel_standard')}</th>
                  <th className="py-2 pr-3">{t('control_channel_rs485')}</th>
                  <th className="py-2">{t('control_channel_equiv_notes')}</th>
                </tr>
              </thead>
              <tbody>
                {equivalences.map((eq) => (
                  <tr key={eq.tipo} className="border-b border-slate-100 align-top">
                    <td className="py-2 pr-3 font-mono font-medium">{eq.tipo}</td>
                    <td className="py-2 pr-3">{eq.name}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{eq.standard}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{eq.rs485}</td>
                    <td className="py-2 text-slate-600 text-xs">{eq.notes || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
