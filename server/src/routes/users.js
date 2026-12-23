import express from 'express';
import path from 'path';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { pool } from '../db.js';
import { requireAdmin } from '../authMiddleware.js';
import { normalizeUiPreferences, mergeUiPreferences, rawUiPreferences } from '../userUiPreferences.js';
import { isUltraorganicsFleetEmail } from '../ultraorganicsFleet.js';
import { peerUserIdsForScope, resolveFleetScope } from '../fleetScope.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_ROOT = path.join(__dirname, '..', '..', process.env.UPLOAD_DIR || 'uploads');
const AVATAR_DIR = path.join(UPLOAD_ROOT, 'avatars');

export function ensureUploadDirs() {
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
}

const ROLES = new Set(['superadmin', 'admin', 'operator', 'viewer']);

function isAdmin(req) {
  const r = req.user?.role;
  return r === 'superadmin' || r === 'admin';
}

function adminOrSelf(req, res, next) {
  const { id } = req.params;
  if (req.user?.id === id) return next();
  if (isAdmin(req)) return next();
  return res.status(403).json({ error: 'forbidden', message: 'forbidden' });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isThermoKingFleetEmail(email) {
  return normalizeEmail(email) === normalizeEmail(process.env.THERMOKING_EMAIL || 'thermoking@riper.local');
}

function isGreenyardFleetEmail(email) {
  return normalizeEmail(email) === normalizeEmail(process.env.GREENYARD_EMAIL || 'greenyard@riper.local');
}

function isGourmetTradingFleetEmail(email) {
  return normalizeEmail(email) === normalizeEmail(process.env.GOURMET_TRADING_EMAIL || 'gourmettrading@ztrack.app');
}

/** Demo flotas restringidas: sin alta/baja/edición de usuarios ajenos. */
function isBraedtFleetEmail(email) {
  return normalizeEmail(email) === normalizeEmail(process.env.BRAEDT_EMAIL || 'braedt@riper.local');
}

function isDemoFleetRestricted(reqUserEmail) {
  return (
    isUltraorganicsFleetEmail(reqUserEmail) ||
    isThermoKingFleetEmail(reqUserEmail) ||
    isGreenyardFleetEmail(reqUserEmail) ||
    isGourmetTradingFleetEmail(reqUserEmail) ||
    isBraedtFleetEmail(reqUserEmail)
  );
}

function normalizeCompany(c) {
  const s = String(c ?? '').trim();
  return s.length ? s : 'sin empresa';
}

function rowToPublic(row) {
  const iden = row.identificador != null ? String(row.identificador).trim() : '';
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    company: row.company ?? 'sin empresa',
    active: row.active,
    is_superuser: row.is_superuser,
    has_photo: Boolean(row.photo_path),
    identificador: iden.length ? iden : null,
    ui_preferences: rawUiPreferences(row),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const usersRouter = express.Router();

/** Listado de usuarios: solo superadmin y admin (no operador/visualizador). */
usersRouter.get('/', requireAdmin, async (req, res) => {
  try {
    if (isDemoFleetRestricted(req.user?.email) && req.user?.role !== 'superadmin') {
      return res.status(403).json({ error: 'forbidden', message: 'user management not allowed for this account' });
    }
    const { rows } = await pool.query(
      `SELECT id, name, email, role, company, active, is_superuser, photo_path, identificador, ui_preferences, created_at, updated_at
       FROM app_users
       WHERE deleted_at IS NULL
       ORDER BY created_at DESC`
    );
    let data = rows;
    if (req.user?.role !== 'superadmin') {
      const scope = await resolveFleetScope(req);
      const peers = await peerUserIdsForScope(scope);
      if (peers && peers.length) {
        const set = new Set(peers.map(String));
        data = rows.filter((r) => set.has(String(r.id)));
      } else {
        data = rows.filter((r) => String(r.id) === String(req.user.id));
      }
      // Admin de empresa no ve cuentas superadmin ajenas.
      data = data.filter((r) => r.role !== 'superadmin' && !r.is_superuser);
    }
    res.json({ data: data.map(rowToPublic) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

function emailLocalPart(email) {
  const e = normalizeEmail(email);
  const at = e.indexOf('@');
  return at > 0 ? e.slice(0, at) : e;
}

function emailDomain(email) {
  const e = normalizeEmail(email);
  const at = e.indexOf('@');
  return at > 0 ? e.slice(at + 1) : 'riper.local';
}

/**
 * 3 usuarios base para compartir cuenta del admin: operador, visualizador, calidad.
 * Misma empresa / identificador. No duplica si el email ya existe.
 */
async function seedDefaultTeamUsers({ adminEmail, company, identificador, password }) {
  const local = emailLocalPart(adminEmail);
  const domain = emailDomain(adminEmail);
  const pw = String(password || 'Cambiar123').trim();
  const hash = await bcrypt.hash(pw.length >= 6 ? pw : 'Cambiar123', 10);
  const comp = normalizeCompany(company);
  const iden = identificador != null && String(identificador).trim() !== '' ? String(identificador).trim() : null;
  const templates = [
    { suffix: 'operador', name: 'Operador', role: 'operator' },
    { suffix: 'visualizador', name: 'Visualizador', role: 'viewer' },
    { suffix: 'calidad', name: 'Calidad', role: 'viewer' },
  ];
  const created = [];
  const skipped = [];
  for (const tpl of templates) {
    const em = normalizeEmail(`${local}.${tpl.suffix}@${domain}`);
    try {
      const { rows } = await pool.query(
        `INSERT INTO app_users (name, email, role, password_hash, company, active, is_superuser, identificador)
         VALUES ($1, $2, $3, $4, $5, TRUE, FALSE, $6)
         RETURNING id, name, email, role, company, active, is_superuser, photo_path, identificador, ui_preferences, created_at, updated_at`,
        [`${tpl.name} (${comp})`, em, tpl.role, hash, comp, iden]
      );
      created.push({ ...rowToPublic(rows[0]), temporary_password: pw.length >= 6 ? pw : 'Cambiar123' });
    } catch (e) {
      if (e.code === '23505') {
        skipped.push({ email: em, reason: 'exists' });
        continue;
      }
      throw e;
    }
  }
  return { created, skipped, default_password: pw.length >= 6 ? pw : 'Cambiar123' };
}

usersRouter.post('/', requireAdmin, async (req, res) => {
  if (isDemoFleetRestricted(req.user?.email)) {
    return res.status(403).json({ error: 'forbidden', message: 'user management not allowed for this account' });
  }
  let { name, email, role, active = true, password, company, identificador, seedTeam } = req.body || {};
  const n = String(name || '').trim();
  const em = normalizeEmail(email);
  const pw = String(password || '');
  if (!n || !em || !pw) {
    return res.status(400).json({ error: 'validation', message: 'name, email and password required' });
  }
  if (pw.length < 6) {
    return res.status(400).json({ error: 'validation', message: 'password must be at least 6 characters' });
  }
  if (!ROLES.has(role)) {
    return res.status(400).json({ error: 'validation', message: 'invalid role' });
  }
  if (role === 'superadmin' && req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'forbidden', message: 'only superadmin can create superadmin' });
  }
  // Solo admin/superadmin pueden crear roles con privilegios; operador/viewer no llegan aquí.
  if (req.user.role === 'admin' && role === 'superadmin') {
    return res.status(403).json({ error: 'forbidden', message: 'only superadmin can create superadmin' });
  }
  let comp = normalizeCompany(company);
  let iden =
    identificador != null && String(identificador).trim() !== '' ? String(identificador).trim() : null;
  // Admin de empresa: fuerza misma empresa / identificador (no puede crear usuarios de otra flota).
  if (req.user.role !== 'superadmin') {
    const scope = await resolveFleetScope(req);
    const me = await pool.query(
      `SELECT company, identificador FROM app_users WHERE id = $1::uuid AND deleted_at IS NULL`,
      [req.user.id]
    );
    const my = me.rows[0];
    if (my?.identificador) iden = String(my.identificador).trim();
    if (my?.company) comp = normalizeCompany(my.company);
    if (scope.type === 'company' && scope.company) comp = normalizeCompany(scope.company);
  }
  try {
    const hash = await bcrypt.hash(pw, 10);
    const { rows } = await pool.query(
      `INSERT INTO app_users (name, email, role, password_hash, company, active, is_superuser, identificador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, name, email, role, company, active, is_superuser, photo_path, identificador, ui_preferences, created_at, updated_at`,
      [n, em, role, hash, comp, Boolean(active), role === 'superadmin', iden]
    );
    const created = rowToPublic(rows[0]);
    let team = null;
    /** Al crear un admin: opcionalmente (default sí) genera 3 usuarios para compartir la flota. */
    const wantSeed =
      role === 'admin' &&
      (seedTeam === true || seedTeam === 'true' || seedTeam === 1 || seedTeam == null);
    if (wantSeed && req.user.role === 'superadmin') {
      try {
        team = await seedDefaultTeamUsers({
          adminEmail: em,
          company: comp,
          identificador: iden,
          password: pw,
        });
      } catch (e) {
        console.warn('[users] seed team after admin create', e.message);
      }
    }
    res.status(201).json({ data: created, ...(team ? { team } : {}) });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: 'duplicate_email', message: 'email already exists' });
    }
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

/**
 * Admin (o superadmin virtualizando): crear los 3 usuarios base de su empresa si faltan.
 * POST /api/v1/users/seed-team  { password?: string }
 */
usersRouter.post('/seed-team', requireAdmin, async (req, res) => {
  if (isDemoFleetRestricted(req.user?.email) && req.user?.role !== 'superadmin') {
    return res.status(403).json({ error: 'forbidden', message: 'user management not allowed for this account' });
  }
  try {
    const meQ = await pool.query(
      `SELECT id, email, company, identificador, role FROM app_users WHERE id = $1::uuid AND deleted_at IS NULL`,
      [req.user.id]
    );
    const me = meQ.rows[0];
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    if (me.role !== 'admin' && me.role !== 'superadmin') {
      return res.status(403).json({ error: 'forbidden', message: 'admin required' });
    }
    const pw = String(req.body?.password || 'Cambiar123').trim();
    const team = await seedDefaultTeamUsers({
      adminEmail: me.email,
      company: me.company,
      identificador: me.identificador,
      password: pw,
    });
    res.status(201).json({ data: team });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

usersRouter.patch('/:id', async (req, res) => {
  const { id } = req.params;
  const self = req.user.id === id;
  if (!self && isDemoFleetRestricted(req.user?.email)) {
    return res.status(403).json({ error: 'forbidden', message: 'forbidden' });
  }
  if (!self && !isAdmin(req)) {
    return res.status(403).json({ error: 'forbidden', message: 'forbidden' });
  }

  let { name, email, role, active, password, company, identificador, ui_preferences } = req.body || {};
  if (self && !isAdmin(req)) {
    email = undefined;
    role = undefined;
    active = undefined;
  }

  const fields = [];
  const vals = [];
  let i = 1;

  const { rows: existingRows } = await pool.query(
    `SELECT id, is_superuser, role, ui_preferences FROM app_users WHERE id = $1::uuid AND deleted_at IS NULL`,
    [id]
  );
  if (!existingRows.length) {
    return res.status(404).json({ error: 'not_found', message: 'user not found' });
  }
  const existing = existingRows[0];
  if (existing.is_superuser && req.user.role !== 'superadmin') {
    if (!self) {
      return res.status(403).json({ error: 'forbidden', message: 'only superadmin can edit superuser' });
    }
    email = undefined;
    role = undefined;
    active = undefined;
  }

  /** Superadmin puede restablecer contraseña de cualquier cuenta (incl. otras cuentas superadmin). */
  if (
    password !== undefined &&
    String(password).length > 0 &&
    !self &&
    existing.is_superuser &&
    req.user.role !== 'superadmin'
  ) {
    return res.status(403).json({ error: 'forbidden', message: 'only superadmin can reset superuser password' });
  }

  if (name !== undefined) {
    const n = String(name).trim();
    if (!n) return res.status(400).json({ error: 'validation', message: 'name empty' });
    fields.push(`name = $${i++}`);
    vals.push(n);
  }
  if (email !== undefined) {
    const em = normalizeEmail(email);
    if (!em) return res.status(400).json({ error: 'validation', message: 'email empty' });
    fields.push(`email = $${i++}`);
    vals.push(em);
  }
  if (role !== undefined) {
    if (!ROLES.has(role)) {
      return res.status(400).json({ error: 'validation', message: 'invalid role' });
    }
    if (role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ error: 'forbidden', message: 'only superadmin can assign superadmin' });
    }
    fields.push(`role = $${i++}`);
    vals.push(role);
    fields.push(`is_superuser = $${i++}`);
    vals.push(role === 'superadmin');
  }
  if (active !== undefined) {
    fields.push(`active = $${i++}`);
    vals.push(Boolean(active));
  }
  if (company !== undefined) {
    fields.push(`company = $${i++}`);
    vals.push(normalizeCompany(company));
  }
  if (identificador !== undefined) {
    if (!isAdmin(req)) {
      return res.status(403).json({ error: 'forbidden', message: 'only admin can set identificador' });
    }
    const iden =
      identificador === null || String(identificador).trim() === '' ? null : String(identificador).trim();
    fields.push(`identificador = $${i++}`);
    vals.push(iden);
  }
  if (ui_preferences !== undefined) {
    if (!self && !isAdmin(req)) {
      return res.status(403).json({ error: 'forbidden', message: 'forbidden' });
    }
    const merged = mergeUiPreferences(existing.ui_preferences, ui_preferences);
    fields.push(`ui_preferences = $${i++}::jsonb`);
    vals.push(JSON.stringify(merged));
  }
  if (password !== undefined && String(password).length > 0) {
    const pw = String(password);
    if (pw.length < 6) {
      return res.status(400).json({ error: 'validation', message: 'password must be at least 6 characters' });
    }
    const hash = await bcrypt.hash(pw, 10);
    fields.push(`password_hash = $${i++}`);
    vals.push(hash);
  }

  if (fields.length === 0) {
    return res.status(400).json({ error: 'validation', message: 'no fields to update' });
  }

  fields.push(`updated_at = now()`);
  vals.push(id);

  const sql = `
    UPDATE app_users SET ${fields.join(', ')}
    WHERE id = $${i}::uuid AND deleted_at IS NULL
    RETURNING id, name, email, role, company, active, is_superuser, photo_path, identificador, ui_preferences, created_at, updated_at
  `;

  try {
    const { rows } = await pool.query(sql, vals);
    if (!rows.length) {
      return res.status(404).json({ error: 'not_found', message: 'user not found' });
    }
    res.json({ data: rowToPublic(rows[0]) });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: 'duplicate_email', message: 'email already exists' });
    }
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

usersRouter.delete('/:id', requireAdmin, async (req, res) => {
  if (isDemoFleetRestricted(req.user?.email)) {
    return res.status(403).json({ error: 'forbidden', message: 'user management not allowed for this account' });
  }
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT is_superuser, photo_path FROM app_users WHERE id = $1::uuid AND deleted_at IS NULL`,
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'not_found', message: 'user not found' });
    }
    if (rows[0].is_superuser) {
      return res.status(403).json({ error: 'forbidden', message: 'cannot delete superuser' });
    }
    const photoPath = rows[0].photo_path;
    const { rowCount } = await pool.query(
      `UPDATE app_users
       SET deleted_at = now(), active = false, updated_at = now()
       WHERE id = $1::uuid AND deleted_at IS NULL`,
      [id]
    );
    if (!rowCount) {
      return res.status(404).json({ error: 'not_found', message: 'user not found' });
    }
    if (photoPath) {
      const fp = path.join(UPLOAD_ROOT, photoPath);
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch (_) {}
    }
    res.status(204).send();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, AVATAR_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || '.jpg';
      cb(null, `${req.params.id}${ext}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(jpeg|jpg|png|gif|webp)$/i.test(file.mimetype)) {
      return cb(new Error('only image files'));
    }
    cb(null, true);
  },
});

usersRouter.post('/:id/avatar', adminOrSelf, upload.single('photo'), async (req, res) => {
  const { id } = req.params;
  if (!req.file) {
    return res.status(400).json({ error: 'validation', message: 'file required' });
  }
  const finalName = path.basename(req.file.path);
  const rel = `avatars/${finalName}`;
  try {
    const oldFiles = fs.readdirSync(AVATAR_DIR).filter((f) => f.startsWith(id) && f !== finalName);
    for (const f of oldFiles) {
      try {
        fs.unlinkSync(path.join(AVATAR_DIR, f));
      } catch (_) {}
    }
    await pool.query(
      `UPDATE app_users SET photo_path = $1, updated_at = now() WHERE id = $2::uuid AND deleted_at IS NULL`,
      [rel, id]
    );
    res.json({ data: { photo_path: rel, has_photo: true } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

usersRouter.get('/:id/avatar', async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT photo_path FROM app_users WHERE id = $1::uuid AND deleted_at IS NULL`,
      [id]
    );
    if (!rows.length || !rows[0].photo_path) {
      return res.status(404).end();
    }
    const full = path.join(UPLOAD_ROOT, rows[0].photo_path);
    if (!fs.existsSync(full)) {
      return res.status(404).end();
    }
    res.sendFile(path.resolve(full));
  } catch (e) {
    console.error(e);
    res.status(500).end();
  }
});
