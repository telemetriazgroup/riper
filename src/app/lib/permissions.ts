import { getStoredUser } from '@/app/lib/auth';
import { isGourmetSession } from '@/app/lib/gourmet';
import { isBraedtControlSuspended } from '@/app/lib/fleetDemo';

/** Reglas de rol: Visualizador sólo lectura; Operador puede crear seguimientos (no editar recetas); Admin/superadmin escritura completa. */

export function getAppRole(): string | undefined {
  return getStoredUser()?.role;
}

/** Superusuario: rol superadmin o flag is_superuser en la cuenta. */
export function isSuperUser(): boolean {
  const u = getStoredUser();
  return u?.role === 'superadmin' || Boolean(u?.is_superuser);
}

export function canExportControlLogic(): boolean {
  return isSuperUser();
}

export function isViewer(): boolean {
  return getAppRole() === 'viewer';
}

/** Crear seguimiento de maduración: operador, admin y superadmin. */
export function canCreateRipeningProcess(): boolean {
  if (isBraedtControlSuspended()) return false;
  const r = getAppRole();
  return r === 'operator' || r === 'admin' || r === 'superadmin';
}

export function canCancelRipeningTracking(): boolean {
  const r = getAppRole();
  return r === 'operator' || r === 'admin' || r === 'superadmin';
}

export function canPauseRipeningTracking(): boolean {
  return canCancelRipeningTracking();
}

export function canReactivateRipeningTracking(): boolean {
  return getAppRole() === 'superadmin';
}

export function canRegisterRipeningSampling(): boolean {
  return canCancelRipeningTracking();
}

export function canEditRecipesAndCatalog(): boolean {
  const r = getAppRole();
  return r === 'admin' || r === 'superadmin';
}

/** CRUD catálogo de empresas (mismo criterio que recetas/productos). */
export function canManageCompanies(): boolean {
  return canEditRecipesAndCatalog();
}

/** Gestión de usuarios: solo superadmin y administrador. */
export function canManageUsers(): boolean {
  const r = getAppRole();
  return r === 'admin' || r === 'superadmin';
}

/** Ver las 5 máquinas del túnel (solo superadmin / admin fuera de cuenta Gourmet). */
export function canViewGourmetTunnelUnitDevices(): boolean {
  if (isGourmetSession()) return false;
  const r = getAppRole();
  return r === 'admin' || r === 'superadmin';
}

/** Panel Homogenización / manual: Visualizador no ejecuta ni inicia procesos del panel.
 * BRAEDT: control suspendido mientras se validan los equipos (superadmin no afectado). */
export function canOperateDeviceControl(): boolean {
  if (isViewer()) return false;
  if (isBraedtControlSuspended()) return false;
  return true;
}

/** Archivar/eliminar fila soft seguimiento (API DELETE) sólo admins. */
export function canHardDeleteRipeningRow(): boolean {
  return canEditRecipesAndCatalog();
}

/** Eliminar historial tabla sesiones control sólo admins. */
export function canDeleteDeviceControlRecord(): boolean {
  return canEditRecipesAndCatalog();
}

/** Config global automatización (ventilación 220 en maduración, etc.). */
export function canManageControlAutomation(): boolean {
  return canEditRecipesAndCatalog();
}

/** Multiplicador de inyección etileno por IMEI (solo superadmin). */
export function canManageDeviceEthyleneConfig(): boolean {
  return getAppRole() === 'superadmin';
}

/** Canal de control por dispositivo: estándar vs RS485 API 9918 (solo superadmin). */
export function canManageDeviceControlChannel(): boolean {
  return getAppRole() === 'superadmin';
}
