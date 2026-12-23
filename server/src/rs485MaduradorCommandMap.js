/**
 * Equivalencias tipo/dato (API estándar Túnel/TermoKing) → órdenes API perfil 9918
 * (POST /api/madurador/command). Ver control_madurador.md.
 */

export const CONTROL_CHANNEL_STANDARD = 'standard';
export const CONTROL_CHANNEL_RS485 = 'rs485_madurador';

export const CHANNEL_LABELS = {
  [CONTROL_CHANNEL_STANDARD]: 'Estándar (Túnel / TermoKing)',
  [CONTROL_CHANNEL_RS485]: 'RS485 Madurador (API 9918)',
};

/**
 * Catálogo de equivalencias para UI / documentación.
 * @type {Array<{ tipo: number, name: string, standard: string, rs485: string, notes?: string }>}
 */
export const TIPO_DATO_EQUIVALENCES = [
  {
    tipo: 0,
    name: 'ethylene_poll',
    standard: 'GET …?tipo=0&dato=1',
    rs485: 'GET_DATA',
    notes: 'Solicita PGet / lectura de sensores.',
  },
  {
    tipo: 1,
    name: 'temperature_setpoint',
    standard: 'tipo=1 dato=°C (1 decimal)',
    rs485: 'Trama_Write(0, value, 100)',
    notes: 'Setpoint temperatura reefer.',
  },
  {
    tipo: 2,
    name: 'humidity_setpoint',
    standard: 'tipo=2 dato=%',
    rs485: 'SET_HUM_SP + TW humedad reefer',
    notes: 'Madurador SP + TW(8,1) TW(4,hum,100).',
  },
  {
    tipo: 3,
    name: 'co2_limit',
    standard: 'tipo=3 dato=% (1 decimal)',
    rs485: 'TW(9,2,1) + TW(3,co2,100)',
    notes: 'AFAM+ obligatorio antes del SP CO₂.',
  },
  {
    tipo: 5,
    name: 'ethylene_dose',
    standard: 'tipo=5 dato=ppm',
    rs485: 'RELE(1, t)',
    notes: 'Relé 1 = inyección etileno; t ≈ dosis en segundos (misma magnitud que el dato).',
  },
  {
    tipo: 6,
    name: 'ventilation',
    standard: 'tipo=6 dato=AVL',
    rs485: 'VENTILACION o TW AFAM + cmh',
    notes: 'Si dato≈220 → VENTILACION; si no, TW(9,1) TW(5,dato).',
  },
  {
    tipo: 8,
    name: 'defrost',
    standard: 'tipo=8 dato=1',
    rs485: '(sin equivalente directo)',
    notes: 'No hay comando defrost en la API 9918; se omite con aviso.',
  },
  {
    tipo: 10,
    name: 'stop_suspend',
    standard: 'tipo=10 dato=segundos',
    rs485: 'STOP_PLANT / RIPENER_PAUSE',
    notes: 'dato≥7200 → STOP_PLANT; si no → RIPENER_PAUSE.',
  },
  {
    tipo: 11,
    name: 'controlling_mode',
    standard: 'tipo=11 dato=modo',
    rs485: 'RUN_PLANT (dato=4)',
    notes: 'Modo potencia Cooling (4) → RUN_PLANT; otros modos sin mapa.',
  },
];

/**
 * Arma el body JSON (cmd / commands) para POST /api/madurador/command.
 * @returns {{ payload: object, label: string, unsupported?: boolean } | null}
 */
export function mapTipoDatoToRs485(tipo, dato) {
  const t = Number(tipo);
  const n = Number(dato);
  if (!Number.isFinite(t)) return null;

  if (t === 0) {
    return { payload: { cmd: 'GET_DATA' }, label: 'GET_DATA (poll)' };
  }

  if (t === 1) {
    if (!Number.isFinite(n)) return null;
    const value = Number(n.toFixed(1));
    return {
      payload: {
        cmd: 'Trama_Write',
        writes: [{ idx: 0, value, div: 100 }],
      },
      label: `Trama_Write temp ${value} °C`,
    };
  }

  if (t === 2) {
    if (!Number.isFinite(n)) return null;
    const hum = Math.round(Math.min(100, Math.max(0, n)));
    return {
      payload: {
        commands: [
          { cmd: 'SET_HUM_SP', value: hum },
          {
            cmd: 'TW',
            writes: [
              { idx: 8, value: 1, div: 1 },
              { idx: 4, value: hum, div: 100 },
            ],
          },
        ],
      },
      label: `SET_HUM_SP ${hum}% + TW humedad`,
    };
  }

  if (t === 3) {
    if (!Number.isFinite(n)) return null;
    const co2 = Number(n.toFixed(1));
    return {
      payload: {
        cmd: 'TW',
        writes: [
          { idx: 9, value: 2, div: 1 },
          { idx: 3, value: co2, div: 100 },
        ],
      },
      label: `TW CO₂ ${co2}% (AFAM+)`,
    };
  }

  if (t === 5) {
    if (!Number.isFinite(n) || n <= 0) return null;
    const seconds = Math.max(1, Math.min(65535, Math.round(n)));
    return {
      payload: { cmd: 'RELE', n: 1, t: seconds },
      label: `RELE(1,${seconds}) inyección etileno`,
    };
  }

  if (t === 6) {
    if (!Number.isFinite(n)) return null;
    const avl = Math.round(n);
    if (avl >= 200 && avl <= 240) {
      return { payload: { cmd: 'VENTILACION' }, label: 'VENTILACION (AFAM 220)' };
    }
    return {
      payload: {
        cmd: 'TW',
        writes: [
          { idx: 9, value: 1, div: 1 },
          { idx: 5, value: avl, div: 1 },
        ],
      },
      label: `TW AFAM ${avl} cmh`,
    };
  }

  if (t === 8) {
    return {
      payload: null,
      label: 'defrost sin equivalente RS485',
      unsupported: true,
    };
  }

  if (t === 10) {
    if (!Number.isFinite(n)) return null;
    if (n >= 7200) {
      return { payload: { cmd: 'STOP_PLANT' }, label: 'STOP_PLANT' };
    }
    return { payload: { cmd: 'RIPENER_PAUSE' }, label: 'RIPENER_PAUSE' };
  }

  if (t === 11) {
    if (!Number.isFinite(n)) return null;
    if (Math.round(n) === 4) {
      return { payload: { cmd: 'RUN_PLANT' }, label: 'RUN_PLANT (modo potencia)' };
    }
    return {
      payload: null,
      label: `controlling_mode ${n} sin mapa RS485`,
      unsupported: true,
    };
  }

  return {
    payload: null,
    label: `tipo ${t} sin mapa RS485`,
    unsupported: true,
  };
}
