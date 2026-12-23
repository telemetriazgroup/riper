import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../db.js';
import { JWT_SECRET, authMiddleware, requireRealSuperAdmin } from '../authMiddleware.js';
import { writeAudit } from '../auditLog.js';
import { rawUiPreferences } from '../userUiPreferences.js';

const router = express.Router();

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function userPayload(row, impersonation = null) {
  const iden = row.identificador != null ? String(row.identificador).trim() : '';
  const base = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    company: row.company ?? 'sin empresa',
    is_superuser: row.is_superuser,
    has_photo: Boolean(row.photo_path),
    active: row.active,
    identificador: iden.length ? iden : null,
    ui_preferences: rawUiPreferences(row),
  };
  if (impersonation) {
    base.impersonation = impersonation;
  }
  return base;
}

function signUserToken(u, extraClaims = {}) {
  return jwt.sign(
    {
      sub: u.id,
      email: u.email,
      role: u.role,
      is_superuser: u.is_superuser,
      ...extraClaims,
    },
    JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

async function loadUserById(id) {
  const { rows } = await pool.query(
    `SELECT id, email, name, role, company, is_superuser, active, photo_path, deleted_at, identificador, ui_preferences
     FROM app_users WHERE id = $1::uuid`,
    [id]
  );
  return rows[0] || null;
}

router.post('/login', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!email || !password) {
    return res.status(400).json({ error: 'validation', message: 'email and password required' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, email, name, role, company, is_superuser, password_hash, active, deleted_at, photo_path, identificador, ui_preferences
       FROM app_users WHERE lower(email) = $1 AND deleted_at IS NULL`,
      [email]
    );
    if (!rows.length) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'invalid email or password' });
    }
    const u = rows[0];
    if (!u.active) {
      return res.status(403).json({ error: 'inactive', message: 'user is inactive' });
    }
    if (!u.password_hash) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'password not set' });
    }
    const ok = await bcrypt.compare(password, u.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'invalid email or password' });
    }
    const token = signUserToken(u);
    res.json({
      token,
      user: userPayload(u),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

router.get('/me', authMiddleware, async (req, res) => {
  try {
    const row = await loadUserById(req.user.id);
    if (!row || row.deleted_at) {
      return res.status(401).json({ error: 'unauthorized', message: 'user not found' });
    }
    let impersonation = null;
    if (req.user.impersonator?.id) {
      impersonation = {
        active: true,
        by: {
          id: req.user.impersonator.id,
          email: req.user.impersonator.email || null,
          name: req.user.impersonator.name || null,
          role: req.user.impersonator.role || null,
        },
      };
    }
    res.json({ data: userPayload(row, impersonation) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

/**
 * Superadmin: entrar a la cuenta de otro usuario (soporte / virtualización).
 * El JWT actúa como el usuario objetivo; flota y permisos siguen su email/rol.
 */
router.post('/impersonate', authMiddleware, requireRealSuperAdmin, async (req, res) => {
  try {
    const targetId = String(req.body?.userId || req.body?.user_id || '').trim();
    if (!targetId) {
      return res.status(400).json({ error: 'validation', message: 'userId required' });
    }
    if (targetId === req.user.id) {
      return res.status(400).json({ error: 'validation', message: 'cannot virtualize yourself' });
    }
    const target = await loadUserById(targetId);
    if (!target || target.deleted_at) {
      return res.status(404).json({ error: 'not_found', message: 'user not found' });
    }
    if (!target.active) {
      return res.status(403).json({ error: 'inactive', message: 'user is inactive' });
    }
    if (target.role === 'superadmin' || target.is_superuser) {
      return res.status(403).json({
        error: 'forbidden',
        message: 'cannot virtualize a superadmin account',
      });
    }

    const actor = await loadUserById(req.user.id);
    const token = signUserToken(target, {
      impersonator: {
        id: req.user.id,
        email: req.user.email,
        role: req.user.role,
        name: actor?.name || null,
      },
    });
    const impersonation = {
      active: true,
      by: {
        id: req.user.id,
        email: req.user.email,
        name: actor?.name || null,
        role: req.user.role,
      },
    };

    await writeAudit(req, {
      action: 'account.virtualize_start',
      entityType: 'user',
      entityId: target.id,
      meta: {
        target_email: target.email,
        target_role: target.role,
        target_company: target.company,
      },
    });

    res.json({
      token,
      user: userPayload(target, impersonation),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

/** Salir de virtualización y recuperar sesión de superadmin. */
router.post('/stop-impersonate', authMiddleware, async (req, res) => {
  try {
    const imp = req.user?.impersonator;
    if (!imp?.id) {
      return res.status(400).json({
        error: 'validation',
        message: 'not in virtualized session',
      });
    }
    const actor = await loadUserById(imp.id);
    if (!actor || actor.deleted_at || !actor.active) {
      return res.status(401).json({
        error: 'unauthorized',
        message: 'superadmin session no longer valid',
      });
    }
    if (actor.role !== 'superadmin') {
      return res.status(403).json({ error: 'forbidden', message: 'superadmin required' });
    }

    const token = signUserToken(actor);
    await writeAudit(
      {
        ...req,
        user: {
          id: actor.id,
          email: actor.email,
          role: actor.role,
          impersonator: null,
        },
      },
      {
        action: 'account.virtualize_stop',
        entityType: 'user',
        entityId: req.user.id,
        meta: {
          was_email: req.user.email,
          was_role: req.user.role,
        },
      }
    );

    res.json({
      token,
      user: userPayload(actor),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error', message: String(e.message) });
  }
});

export const authRouter = router;
