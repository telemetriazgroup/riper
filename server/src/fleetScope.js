/**
 * Alcance de flota por cuenta (admin / operador / visualizador).
 * Superadmin ve todo; el resto solo equipos de su empresa / pin de demo.
 *
 * Los seguimientos se filtran por dispositivo de la flota (registry /
 * identificador), no solo por quién los creó: un proceso iniciado por
 * superadmin en un equipo de la empresa debe verse por operadores/admins
 * de esa flota.
 */
import { pool } from './db.js';
import {
  isPinnedFleetDemoEmail,
  isPinnedFleetDeviceId,
  filterRowsByPinnedFleetDeviceIds,
  isScopedRecipeDemoUser,
  scopedRecipeSql,
} from './demoFleetFilter.js';

/**
 * @typedef {{ type: 'all' }
 *   | { type: 'pinned'; email: string }
 *   | { type: 'ident'; identificador: string; company: string | null; userId: string }
 *   | { type: 'company'; company: string; userId: string }
 *   | { type: 'self'; userId: string }
 * } FleetScope
 */

export function isSuperadminRole(req) {
  return req.user?.role === 'superadmin';
}

async function loadUserFleetRow(userId) {
  const id = String(userId || '').trim();
  if (!id) return null;
  try {
    const { rows } = await pool.query(
      `SELECT id, email, company, identificador, role
         FROM app_users
        WHERE id = $1::uuid AND deleted_at IS NULL`,
      [id]
    );
    return rows[0] || null;
  } catch (e) {
    console.warn('[fleetScope] load user', e.message);
    return null;
  }
}

/** Resuelve el alcance de flota del usuario autenticado. */
export async function resolveFleetScope(req) {
  if (isSuperadminRole(req)) return { type: 'all' };

  const email = String(req.user?.email || '').trim().toLowerCase();
  if (isPinnedFleetDemoEmail(email)) {
    return { type: 'pinned', email };
  }

  const row = await loadUserFleetRow(req.user?.id);
  const ident = row?.identificador != null ? String(row.identificador).trim() : '';
  const company = row?.company != null ? String(row.company).trim() : '';
  const userId = String(req.user?.id || '');

  if (ident) {
    return {
      type: 'ident',
      identificador: ident,
      company: company || null,
      userId,
    };
  }
  if (company && company.toLowerCase() !== 'sin empresa') {
    return { type: 'company', company, userId };
  }
  return { type: 'self', userId };
}

/**
 * Coincidencia legacy por patrón en el IMEI (p. ej. MEX1001 ↔ identificador 1001).
 * No cubre MAC/RS485 (d4ad20…); para esos usar registry.
 */
export function deviceIdInFleetScope(deviceId, scope) {
  const id = String(deviceId || '').trim();
  if (!id) return false;
  if (!scope || scope.type === 'all') return true;
  if (scope.type === 'pinned') return isPinnedFleetDeviceId(scope.email, id);
  if (scope.type === 'ident') {
    const ident = String(scope.identificador || '').trim();
    if (!ident) return false;
    const upper = id.toUpperCase();
    const i = ident.toUpperCase();
    return upper.endsWith(i) || upper.includes(i) || i.includes(upper);
  }
  // company / self: sin lista de IMEI fija → se valida vía filas (creador / registry)
  return true;
}

/** Identificadores de empresa asociados al alcance. */
async function identificadoresForScope(scope) {
  if (!scope) return [];
  if (scope.type === 'ident') {
    const i = String(scope.identificador || '').trim();
    return i ? [i] : [];
  }
  if (scope.type === 'company') {
    try {
      const { rows } = await pool.query(
        `SELECT DISTINCT trim(identificador) AS ident
           FROM app_users
          WHERE deleted_at IS NULL
            AND lower(trim(coalesce(company, ''))) = lower($1)
            AND trim(coalesce(identificador, '')) <> ''`,
        [scope.company]
      );
      return rows.map((r) => String(r.ident || '').trim()).filter(Boolean);
    } catch (e) {
      console.warn('[fleetScope] idents for company', e.message);
      return [];
    }
  }
  return [];
}

/** IMEIs registrados bajo uno o más identificadores de empresa. */
async function registryDeviceIdsForIdents(idents) {
  const list = [
    ...new Set((idents || []).map((x) => String(x || '').trim()).filter(Boolean)),
  ];
  if (!list.length) return new Set();
  try {
    const { rows } = await pool.query(
      `SELECT device_id FROM app_device_registry
        WHERE trim(coalesce(empresa_identificador, '')) = ANY($1::text[])`,
      [list]
    );
    return new Set(rows.map((r) => String(r.device_id).trim()).filter(Boolean));
  } catch (e) {
    console.warn('[fleetScope] registry devices', e.message);
    return new Set();
  }
}

async function registryEmpresaIdentForDevice(deviceId) {
  const id = String(deviceId || '').trim();
  if (!id) return null;
  try {
    const { rows } = await pool.query(
      `SELECT empresa_identificador FROM app_device_registry WHERE device_id = $1`,
      [id]
    );
    const v = rows[0]?.empresa_identificador;
    return v != null && String(v).trim() ? String(v).trim() : null;
  } catch (e) {
    console.warn('[fleetScope] registry empresa', e.message);
    return null;
  }
}

/**
 * ¿El device pertenece al alcance?
 * - ident: patrón IMEI legacy O app_device_registry.empresa_identificador
 * - company: registry.empresa_identificador de algún usuario de la empresa
 * - self / sin registry: no bloquea (listados filtran por peers + device)
 */
export async function deviceBelongsToFleetScope(deviceId, scope) {
  const id = String(deviceId || '').trim();
  if (!id) return false;
  if (!scope || scope.type === 'all') return true;
  if (scope.type === 'pinned') return isPinnedFleetDeviceId(scope.email, id);
  if (scope.type === 'self') return true;

  if (scope.type === 'ident') {
    if (deviceIdInFleetScope(id, scope)) return true;
    const empresa = await registryEmpresaIdentForDevice(id);
    return empresa != null && empresa === String(scope.identificador || '').trim();
  }

  if (scope.type === 'company') {
    const empresa = await registryEmpresaIdentForDevice(id);
    if (!empresa) return true; // aún no hay fila/empresa → no bloquear create/active
    const idents = await identificadoresForScope(scope);
    if (!idents.length) return true;
    return idents.includes(empresa);
  }

  return true;
}

/**
 * Middleware / helper: 403 si el device no está en flota.
 */
export async function assertDeviceInFleetScope(req, res, deviceId) {
  const scope = await resolveFleetScope(req);
  if (scope.type === 'all') return scope;
  if (scope.type === 'pinned' || scope.type === 'ident' || scope.type === 'company') {
    const ok = await deviceBelongsToFleetScope(deviceId, scope);
    if (!ok) {
      res.status(403).json({ error: 'forbidden', message: 'device not in fleet scope' });
      return null;
    }
  }
  return scope;
}

/** Filtra filas por deviceId según alcance (sync; pinned/ident legacy). */
export function filterRowsByFleetScope(rows, pickDeviceId, scope) {
  if (!Array.isArray(rows) || !scope || scope.type === 'all') return rows;
  if (scope.type === 'pinned') {
    return filterRowsByPinnedFleetDeviceIds(scope.email, rows, pickDeviceId);
  }
  if (scope.type === 'ident') {
    return rows.filter((r) => deviceIdInFleetScope(pickDeviceId(r), scope));
  }
  if (scope.type === 'company' || scope.type === 'self') {
    return rows;
  }
  return rows;
}

/**
 * IDs de usuarios del mismo alcance (misma empresa / identificador).
 * Superadmin → null (sin filtro). Self → solo él.
 */
export async function peerUserIdsForScope(scope) {
  if (!scope || scope.type === 'all') return null;
  if (scope.type === 'self') return [scope.userId];
  if (scope.type === 'pinned') {
    // Cuentas pin: filtrar por device, no por user list.
    return null;
  }
  if (scope.type === 'ident') {
    const { rows } = await pool.query(
      `SELECT id FROM app_users
        WHERE deleted_at IS NULL
          AND trim(coalesce(identificador, '')) = $1`,
      [scope.identificador]
    );
    return rows.map((r) => r.id);
  }
  if (scope.type === 'company') {
    const { rows } = await pool.query(
      `SELECT id FROM app_users
        WHERE deleted_at IS NULL
          AND lower(trim(coalesce(company, ''))) = lower($1)`,
      [scope.company]
    );
    return rows.map((r) => r.id);
  }
  return [scope.userId];
}

function fleetIdentFromRowPayload(row) {
  const p = row?.payload;
  if (!p || typeof p !== 'object') return '';
  const v = p.fleetIdentificador ?? p.fleet_identificador ?? p.empresaIdentificador;
  return v != null ? String(v).trim() : '';
}

/**
 * Filtra sesiones/procesos:
 * - device en flota (registry o patrón IMEI), o
 * - fleetIdentificador del payload coincide con el alcance, o
 * - creados por peers del mismo alcance (mismo identificador/empresa).
 *
 * Así los seguimientos hechos en un dispositivo de la empresa son visibles
 * para todos los usuarios de esa flota, aunque los haya creado el superadmin.
 */
export async function filterControlOrProcessRows(rows, pickDeviceId, pickUserId, scope) {
  if (!Array.isArray(rows) || !scope || scope.type === 'all') return rows;
  if (scope.type === 'pinned') {
    return filterRowsByFleetScope(rows, pickDeviceId, scope);
  }

  const peers = await peerUserIdsForScope(scope);
  const peerSet = peers ? new Set(peers.map(String)) : null;
  const idents = await identificadoresForScope(scope);
  const identSet = new Set(idents.map((x) => String(x).trim()).filter(Boolean));
  const registryIds = await registryDeviceIdsForIdents(idents);

  return rows.filter((r) => {
    const did = String(pickDeviceId(r) || '').trim();
    const uid = String(pickUserId(r) || '');
    const stamped = fleetIdentFromRowPayload(r);

    if (stamped && identSet.has(stamped)) return true;
    if (did && registryIds.has(did)) return true;
    if (did && scope.type === 'ident' && deviceIdInFleetScope(did, scope)) return true;

    if (peerSet && peerSet.has(uid)) {
      // Peer del mismo alcance: visible (incluye procesos sin deviceId).
      // Si hay deviceId y es scope ident, exigir que el equipo cuadre con la flota
      // cuando ya hay mapping (registry o patrón); si no hay mapping, dejar pasar.
      if (scope.type === 'ident' && did) {
        if (registryIds.size > 0 || deviceIdInFleetScope(did, scope)) {
          return registryIds.has(did) || deviceIdInFleetScope(did, scope);
        }
      }
      return true;
    }

    return false;
  });
}

/** ¿Debe acotarse la biblioteca de recetas? */
export function shouldScopeRecipes(req) {
  if (isSuperadminRole(req)) return false;
  return true;
}

/**
 * SQL WHERE extra para recetas (tras deleted_at).
 * - Demo pin: sistema + propias (existente).
 * - Resto: sistema + creadas por peers (mismo identificador/empresa).
 * Devuelve { sql, params } o null si sin filtro.
 */
export async function recipeScopeClause(req, startParamIndex) {
  if (!shouldScopeRecipes(req)) return null;
  if (isScopedRecipeDemoUser(req)) {
    return {
      sql: `AND ${scopedRecipeSql(startParamIndex)}`,
      params: [req.user.id],
    };
  }
  const scope = await resolveFleetScope(req);
  const peers = await peerUserIdsForScope(scope);
  if (!peers || !peers.length) {
    return {
      sql: `AND (is_system IS TRUE OR created_by_user_id = $${startParamIndex}::uuid)`,
      params: [req.user.id],
    };
  }
  return {
    sql: `AND (is_system IS TRUE OR created_by_user_id = ANY($${startParamIndex}::uuid[]))`,
    params: [peers],
  };
}

export { isScopedRecipeDemoUser, scopedRecipeSql };
