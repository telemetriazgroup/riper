import express from 'express';
import { requireSuperAdmin } from '../authMiddleware.js';
import { writeAudit } from '../auditLog.js';
import {
  CONTROL_CHANNEL_STANDARD,
  defaultRs485ApiBase,
  deleteDeviceControlChannel,
  getDeviceControlChannel,
  listDevicesWithControlChannels,
  upsertDeviceControlChannel,
} from '../deviceControlChannel.js';
import { TIPO_DATO_EQUIVALENCES, CHANNEL_LABELS } from '../rs485MaduradorCommandMap.js';

export const deviceControlChannelRouter = express.Router();

/** Lista dispositivos + canal (solo superadmin). */
deviceControlChannelRouter.get('/', requireSuperAdmin, async (_req, res) => {
  try {
    const result = await listDevicesWithControlChannels();
    res.json({
      ...result,
      channel_labels: CHANNEL_LABELS,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

deviceControlChannelRouter.get('/equivalences', requireSuperAdmin, (_req, res) => {
  res.json({ data: TIPO_DATO_EQUIVALENCES, channel_labels: CHANNEL_LABELS });
});

/** Lectura de canal de un IMEI (cualquier usuario autenticado). */
deviceControlChannelRouter.get('/:deviceId', async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) {
    return res.status(400).json({ error: 'bad_request', message: 'deviceId required' });
  }
  try {
    const row = await getDeviceControlChannel(deviceId);
    const data = row || {
      device_id: deviceId,
      channel: CONTROL_CHANNEL_STANDARD,
      api_base: null,
      bus_dir: null,
      effective_api_base: defaultRs485ApiBase(),
      updated_at: null,
      updated_by: null,
    };
    res.json({ data, channel_labels: CHANNEL_LABELS });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

/**
 * PUT /:deviceId
 * Body: { channel: 'standard'|'rs485_madurador', api_base?, bus_dir? }
 */
deviceControlChannelRouter.put('/:deviceId', requireSuperAdmin, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) {
    return res.status(400).json({ error: 'bad_request', message: 'deviceId required' });
  }
  const channel = req.body?.channel;
  if (channel == null || String(channel).trim() === '') {
    return res.status(400).json({ error: 'bad_request', message: 'channel required' });
  }
  try {
    const data = await upsertDeviceControlChannel(
      deviceId,
      {
        channel,
        api_base: req.body?.api_base ?? req.body?.apiBase ?? null,
        bus_dir: req.body?.bus_dir ?? req.body?.busDir ?? null,
      },
      req.user?.id ?? null
    );
    await writeAudit(req, {
      action: 'device_control_channel.update',
      entityType: 'device_control_channel',
      entityId: deviceId,
      meta: {
        channel: data.channel,
        api_base: data.api_base,
        bus_dir: data.bus_dir,
      },
    });
    res.json({ data });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

deviceControlChannelRouter.delete('/:deviceId', requireSuperAdmin, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) {
    return res.status(400).json({ error: 'bad_request', message: 'deviceId required' });
  }
  try {
    await deleteDeviceControlChannel(deviceId);
    await writeAudit(req, {
      action: 'device_control_channel.delete',
      entityType: 'device_control_channel',
      entityId: deviceId,
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});
