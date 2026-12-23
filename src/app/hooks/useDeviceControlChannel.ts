import useSWR from 'swr';
import {
  fetchDeviceControlChannel,
  type ControlChannel,
  type DeviceControlChannelLookup,
} from '@/app/lib/deviceControlChannelApi';

const fetcher = (deviceId: string) => fetchDeviceControlChannel(deviceId);

export function useDeviceControlChannel(deviceId?: string | null) {
  const id = String(deviceId || '').trim();
  const { data, error, isLoading, mutate } = useSWR<DeviceControlChannelLookup>(
    id ? ['device-control-channel', id] : null,
    () => fetcher(id),
    { revalidateOnFocus: false, dedupingInterval: 15_000 }
  );

  const channel: ControlChannel = data?.channel === 'rs485_madurador' ? 'rs485_madurador' : 'standard';
  const isRs485 = channel === 'rs485_madurador';

  return {
    channel,
    isRs485,
    row: data ?? null,
    isLoading,
    error,
    mutate,
  };
}
