import { RIPENER_API_URL } from '@/app/config';
import { authHeaders, clearAuth } from '@/app/lib/auth';

function base() {
  return `${RIPENER_API_URL.replace(/\/$/, '')}/api/v1/device-control-channel`;
}

async function handle<T>(res: Response): Promise<T> {
  if (res.status === 401) clearAuth();
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
  }
  if (!res.ok) {
    const o = body as { message?: string; error?: string } | null;
    throw new Error(o?.message || o?.error || res.statusText || `HTTP ${res.status}`);
  }
  return body as T;
}

export type ControlChannel = 'standard' | 'rs485_madurador';

export type DeviceControlChannelRow = {
  device_id: string;
  display_name: string | null;
  empresa_identificador: string | null;
  last_seen_at: string | null;
  last_online_at: string | null;
  fleet_keys: string[];
  channel: ControlChannel;
  api_base: string | null;
  bus_dir: string | null;
  effective_api_base: string;
  updated_at: string | null;
  updated_by: string | null;
  configured: boolean;
};

export type TipoDatoEquivalence = {
  tipo: number;
  name: string;
  standard: string;
  rs485: string;
  notes?: string;
};

export type DeviceControlChannelListResponse = {
  data: DeviceControlChannelRow[];
  default_rs485_api_base: string;
  equivalences: TipoDatoEquivalence[];
  channel_labels: Record<string, string>;
};

export async function fetchDeviceControlChannels(): Promise<DeviceControlChannelListResponse> {
  const res = await fetch(base(), { headers: authHeaders() });
  return handle<DeviceControlChannelListResponse>(res);
}

export type DeviceControlChannelLookup = {
  device_id: string;
  channel: ControlChannel;
  api_base: string | null;
  bus_dir: string | null;
  effective_api_base: string;
  updated_at: string | null;
  updated_by: string | null;
};

export async function fetchDeviceControlChannel(
  deviceId: string
): Promise<DeviceControlChannelLookup> {
  const res = await fetch(`${base()}/${encodeURIComponent(deviceId)}`, {
    headers: authHeaders(),
  });
  const json = await handle<{ data: DeviceControlChannelLookup }>(res);
  if (!json.data) throw new Error('sin respuesta');
  return json.data;
}

export async function upsertDeviceControlChannel(
  deviceId: string,
  body: { channel: ControlChannel; api_base?: string | null; bus_dir?: string | null }
): Promise<DeviceControlChannelRow> {
  const res = await fetch(`${base()}/${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const json = await handle<{ data: DeviceControlChannelRow }>(res);
  if (!json.data) throw new Error('sin respuesta');
  return json.data;
}

export async function deleteDeviceControlChannel(deviceId: string): Promise<void> {
  const res = await fetch(`${base()}/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  await handle<{ ok: boolean }>(res);
}
