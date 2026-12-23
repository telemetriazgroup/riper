/**
 * Adaptador de comandos/telemetría por flota (Gourmet túnel / Greenyard / UltraOrganics TermoKing)
 * y canal RS485 Madurador (API perfil 9918) configurado por superadmin.
 */
import {
  gourmetTradingEmpresaIdentificador,
  gourmetTradingTunnelUnitImeis,
  gourmetTunnelSensorImei,
  isGourmetTunnelAggregateDeviceId,
  isGourmetTunnelCommandDeviceId,
} from './gourmetFleet.js';
import { greenyardEmpresaIdentificador, isGreenyardDeviceId } from './greenyardFleet.js';
import {
  identificadorForUltraorganicsImei,
  isUltraorganicsDeviceId,
  isUltraorganicsScopedDeviceId,
  ultraorganicsCommandImeis,
  ultraorganicsFanOutUnits,
  ultraorganicsPanelDeviceIdForImei,
  ultraorganicsTelemetryImei,
} from './ultraorganicsFleet.js';
import {
  sendEthyleneDoseCommand,
  sendEthylenePollCommand,
  sendTunnelControlCommand,
} from './tunelControlClient.js';
import { sendEthyleneDoseWithDeviceConfig } from './ethyleneDeviceConfig.js';
import {
  sendTermoKingControlCommand,
  sendTermoKingEthyleneDoseCommand,
  sendTermoKingEthylenePollCommand,
} from './termokingControlClient.js';
import { isRs485MaduradorDeviceIdSync } from './deviceControlChannel.js';
import { CONTROL_CHANNEL_RS485 } from './rs485MaduradorCommandMap.js';

function buildRs485Adapter() {
  return {
    fleet: 'rs485_madurador',
    channel: CONTROL_CHANNEL_RS485,
    /** En RS485 el etileno llega solo; no hace falta poll tipo 0. */
    skipsEthylenePoll: true,
    empresaIdentificador: null,
    fanOutUnits(dev) {
      return [String(dev || '').trim()].filter(Boolean);
    },
    sensorUnit(dev) {
      return String(dev || '').trim();
    },
    sendCommand(unitId, tipo, dato) {
      // tunelControlClient enruta a RS485 si el IMEI está en ese canal.
      return sendTunnelControlCommand(unitId, tipo, dato);
    },
    async sendEthylenePoll(_unitId) {
      return null;
    },
    sendEthyleneDose(unitId, ppm) {
      return sendEthyleneDoseWithDeviceConfig(unitId, ppm, sendEthyleneDoseCommand);
    },
  };
}

export function isAutomatedControlDeviceId(deviceId) {
  const id = String(deviceId || '').trim();
  if (!id) return false;
  if (isRs485MaduradorDeviceIdSync(id)) return true;
  return (
    isGourmetTunnelCommandDeviceId(id) || isGreenyardDeviceId(id) || isUltraorganicsScopedDeviceId(id)
  );
}

/**
 * @param {string} deviceId
 */
export function resolveProcessControlAdapter(deviceId) {
  let id = String(deviceId || '').trim();
  if (!id) return null;
  if (isUltraorganicsScopedDeviceId(id) && !isUltraorganicsDeviceId(id)) {
    id = ultraorganicsPanelDeviceIdForImei(id);
  }

  // Canal RS485 gana sobre flota estándar: el mismo IMEI puede estar en madurador
  // y el superadmin elige enviar por API 9918.
  if (isRs485MaduradorDeviceIdSync(id) || isRs485MaduradorDeviceIdSync(String(deviceId || '').trim())) {
    return buildRs485Adapter();
  }

  if (isGourmetTunnelCommandDeviceId(id)) {
    return {
      fleet: 'gourmet',
      empresaIdentificador: gourmetTradingEmpresaIdentificador(),
      fanOutUnits(dev) {
        const d = String(dev || '').trim();
        if (isGourmetTunnelAggregateDeviceId(d)) return gourmetTradingTunnelUnitImeis();
        return [d];
      },
      sensorUnit(dev) {
        const d = String(dev || '').trim();
        if (isGourmetTunnelAggregateDeviceId(d)) return gourmetTunnelSensorImei();
        return d;
      },
      sendCommand(unitId, tipo, dato) {
        return sendTunnelControlCommand(unitId, tipo, dato);
      },
      sendEthylenePoll(unitId) {
        return sendEthylenePollCommand(unitId);
      },
      sendEthyleneDose(unitId, ppm) {
        return sendEthyleneDoseWithDeviceConfig(unitId, ppm, sendEthyleneDoseCommand);
      },
    };
  }

  if (isGreenyardDeviceId(id)) {
    return {
      fleet: 'greenyard',
      empresaIdentificador: greenyardEmpresaIdentificador(),
      fanOutUnits(dev) {
        return [String(dev || '').trim()];
      },
      sensorUnit(dev) {
        return String(dev || '').trim();
      },
      sendCommand(unitId, tipo, dato) {
        return sendTermoKingControlCommand(unitId, tipo, dato);
      },
      sendEthylenePoll(unitId) {
        return sendTermoKingEthylenePollCommand(unitId);
      },
      sendEthyleneDose(unitId, ppm) {
        return sendEthyleneDoseWithDeviceConfig(unitId, ppm, sendTermoKingEthyleneDoseCommand);
      },
    };
  }

  if (isUltraorganicsDeviceId(id)) {
    return {
      fleet: 'ultraorganics',
      empresaIdentificador: identificadorForUltraorganicsImei(id),
      identificadorForImei(imei) {
        return identificadorForUltraorganicsImei(imei);
      },
      fanOutUnits(dev) {
        return ultraorganicsFanOutUnits(String(dev || '').trim());
      },
      commandImeis(dev, tipo) {
        return ultraorganicsCommandImeis(String(dev || '').trim(), tipo);
      },
      telemetryImei(dev, field) {
        return ultraorganicsTelemetryImei(String(dev || '').trim(), field);
      },
      sensorUnit(dev) {
        return String(dev || '').trim();
      },
      sendCommand(unitId, tipo, dato) {
        return sendTermoKingControlCommand(unitId, tipo, dato);
      },
      sendEthylenePoll(unitId) {
        return sendTermoKingEthylenePollCommand(unitId);
      },
      sendEthyleneDose(unitId, ppm) {
        return sendEthyleneDoseWithDeviceConfig(unitId, ppm, sendTermoKingEthyleneDoseCommand);
      },
    };
  }

  return null;
}

export function adapterSkipsEthylenePoll(adapter) {
  return Boolean(adapter?.skipsEthylenePoll || adapter?.channel === CONTROL_CHANNEL_RS485);
}
