/**
 * Alcance de flota por cuenta (admin / operador / visualizador).
 * Superadmin ve todo; el resto solo equipos de su empresa / pin de demo.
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

/** ¿El IMEI/deviceId pertenece al alcance? */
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
  // company / self: sin lista de IMEI fija → se valida vía filas (creador / join)
  return true;
}

/**
 * Middleware / helper: 403 si el device no está en flota.
 * Para company/self sin patrón IMEI, no bloquea aquí (filtrado en listados).
 */
export async function assertDeviceInFleetScope(req, res, deviceId) {
  const scope = await resolveFleetScope(req);
  if (scope.type === 'all') return scope;
  if (scope.type === 'pinned' || scope.type === 'ident') {
    if (!deviceIdInFleetScope(deviceId, scope)) {
      res.status(403).json({ error: 'forbidden', message: 'device not in fleet scope' });
      return null;
    }
  }
  return scope;
}

/** Filtra filas por deviceId según alcance. */
export function filterRowsByFleetScope(rows, pickDeviceId, scope) {
  if (!Array.isArray(rows) || !scope || scope.type === 'all') return rows;
  if (scope.type === 'pinned') {
    return filterRowsByPinnedFleetDeviceIds(scope.email, rows, pickDeviceId);
  }
  if (scope.type === 'ident') {
    return rows.filter((r) => deviceIdInFleetScope(pickDeviceId(r), scope));
  }
  if (scope.type === 'company' || scope.type === 'self') {
    // Sin IMEI tipado: dejar pasar; el listado usa filtro SQL por usuarios.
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

/**
 * Filtra sesiones/procesos: device en flota O (si company/self) creados por peers.
 */
export async function filterControlOrProcessRows(rows, pickDeviceId, pickUserId, scope) {
  if (!Array.isArray(rows) || !scope || scope.type === 'all') return rows;
  if (scope.type === 'pinned' || scope.type === 'ident') {
    return filterRowsByFleetScope(rows, pickDeviceId, scope);
  }
  const peers = await peerUserIdsForScope(scope);
  if (!peers || !peers.length) return [];
  const set = new Set(peers.map(String));
  return rows.filter((r) => set.has(String(pickUserId(r) || '')));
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
