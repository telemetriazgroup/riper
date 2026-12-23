import { RIPENER_API_URL } from '@/app/config';
import { clearMaduradorListCache } from '@/app/lib/maduradorCache';
import { invalidateDeviceNameCache } from '@/app/lib/deviceNamesCache';

const TOKEN_KEY = 'riper_auth_token';
const USER_KEY = 'riper_auth_user';
/** Token del superadmin mientras virtualiza otra cuenta. */
const ORIGIN_TOKEN_KEY = 'riper_auth_origin_token';

export interface AuthImpersonation {
  active: boolean;
  by: {
    id: string;
    email?: string | null;
    name?: string | null;
    role?: string | null;
  };
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: string;
  company: string;
  is_superuser: boolean;
  has_photo?: boolean;
  active?: boolean;
  /** Identificador empresa (API Madurador); opcional */
  identificador?: string | null;
  /** Preferencias de interfaz guardadas en perfil */
  ui_preferences?: {
    language?: 'es' | 'en';
    theme?: 'light' | 'dark';
    temp_unit?: 'C' | 'F';
    display_timezone?: string;
    date_format?: 'dmy' | 'mdy';
  };
  /** Presente cuando el superadmin virtualiza esta cuenta. */
  impersonation?: AuthImpersonation | null;
}

function apiRoot() {
  return RIPENER_API_URL.replace(/\/$/, '');
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export function getStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AuthUser;
  } catch {
    return null;
  }
}

export function setStoredUser(user: AuthUser | null) {
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
  } catch {
    /* ignore */
  }
}

function setOriginToken(token: string | null) {
  try {
    if (token) localStorage.setItem(ORIGIN_TOKEN_KEY, token);
    else localStorage.removeItem(ORIGIN_TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

function getOriginToken(): string | null {
  try {
    return localStorage.getItem(ORIGIN_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function clearAuth() {
  setToken(null);
  setStoredUser(null);
  setOriginToken(null);
  clearMaduradorListCache();
  invalidateDeviceNameCache();
}

export function isVirtualizingAccount(user?: AuthUser | null): boolean {
  const u = user ?? getStoredUser();
  return Boolean(u?.impersonation?.active && u.impersonation.by?.id);
}

export async function loginRequest(email: string, password: string): Promise<{ token: string; user: AuthUser }> {
  const res = await fetch(`${apiRoot()}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  let body: { token?: string; user?: AuthUser; message?: string; error?: string } = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  if (!res.ok) {
    throw new Error(body.message || body.error || res.statusText);
  }
  if (!body.token || !body.user) {
    throw new Error('invalid response');
  }
  clearMaduradorListCache();
  setToken(body.token);
  setStoredUser(body.user);
  return { token: body.token, user: body.user };
}

export async function fetchMe(): Promise<AuthUser> {
  const token = getToken();
  if (!token) throw new Error('no token');
  const res = await fetch(`${apiRoot()}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await res.text();
  let body: { data?: AuthUser; message?: string } = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = {};
    }
  }
  if (!res.ok) {
    clearAuth();
    throw new Error(body.message || res.statusText);
  }
  const user = body.data;
  if (!user) throw new Error('invalid me response');
  setStoredUser(user);
  if (!user.impersonation?.active) setOriginToken(null);
  return user;
}

async function parseAuthTokenResponse(res: Response): Promise<{ token: string; user: AuthUser }> {
  const text = await res.text();
  let body: { token?: string; user?: AuthUser; message?: string; error?: string } = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  if (!res.ok) {
    throw new Error(body.message || body.error || res.statusText);
  }
  if (!body.token || !body.user) {
    throw new Error('invalid response');
  }
  return { token: body.token, user: body.user };
}

/** Superadmin: entrar a la cuenta de otro usuario (soporte). */
export async function startAccountVirtualization(userId: string): Promise<AuthUser> {
  const current = getToken();
  if (!current) throw new Error('no token');
  const res = await fetch(`${apiRoot()}/api/v1/auth/impersonate`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ userId }),
  });
  const { token, user } = await parseAuthTokenResponse(res);
  setOriginToken(current);
  clearMaduradorListCache();
  invalidateDeviceNameCache();
  setToken(token);
  setStoredUser(user);
  return user;
}

/** Salir de la cuenta virtualizada y volver al superadmin. */
export async function stopAccountVirtualization(): Promise<AuthUser> {
  const res = await fetch(`${apiRoot()}/api/v1/auth/stop-impersonate`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: '{}',
  });
  const { token, user } = await parseAuthTokenResponse(res);
  setOriginToken(null);
  clearMaduradorListCache();
  invalidateDeviceNameCache();
  setToken(token);
  setStoredUser(user);
  return user;
}

/**
 * Usar siempre este helper para el fetch; no haga `{ ...authHeaders(), 'Content-Type': ... }`:
 * al expandir un `Headers` a objeto se pierde `Authorization` en el navegador.
 */
export function authHeaders(extra?: HeadersInit): HeadersInit {
  const h = new Headers(extra);
  const t = getToken();
  if (t) h.set('Authorization', `Bearer ${t}`);
  if (!h.has('Accept')) h.set('Accept', 'application/json');
  return h;
}
