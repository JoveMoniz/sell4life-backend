// ======================================================
// ACCOUNT SETTINGS  –  authenticated user self-update
// GET  /api/account/me  — return name + email
// PATCH /api/account/me — update name / email / password
// ======================================================

import express from 'express';
import crypto from 'crypto';
import { COOKIE_OPTS, createToken, sessionRevoked } from '../utils/authTokens.js';
import { mailConfirmEmailChange, mailEmailChangeAlert, mailPasswordChanged } from '../utils/email.js';

const router = express.Router();

const FRONTEND = () => process.env.FRONTEND_URL || 'https://sell4life.com';
const sha256 = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');
const EMAIL_CONFIRM_HOURS = 24;
const UNDO_DAYS = 7;

// Wrong current-password attempts: 5 per 15 minutes per account, so a
// borrowed phone can't be used to guess the password.
const PW_MAX = 5;
const PW_WINDOW = 15 * 60 * 1000;
const pwFails = new Map();
function pwLockedMinutes(id) {
  const r = pwFails.get(id);
  if (!r) return 0;
  if (Date.now() - r.first > PW_WINDOW) { pwFails.delete(id); return 0; }
  return r.n >= PW_MAX ? Math.max(1, Math.ceil((r.first + PW_WINDOW - Date.now()) / 60000)) : 0;
}
function pwFail(id) {
  const r = pwFails.get(id);
  if (!r || Date.now() - r.first > PW_WINDOW) pwFails.set(id, { n: 1, first: Date.now() });
  else r.n += 1;
}
export function _resetPwFails() { pwFails.clear(); }

const pendingView = (u) => (u.pendingEmail?.email && u.pendingEmail.expiresAt > new Date()
  ? { email: u.pendingEmail.email, expiresAt: u.pendingEmail.expiresAt }
  : null);

async function getUser(req, res) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) { res.status(401).json({ error: 'Not authenticated' }); return null; }
  const jwt = (await import('jsonwebtoken')).default;
  let decoded;
  try { decoded = jwt.verify(token, process.env.JWT_SECRET); } catch {
    res.status(401).json({ error: 'Invalid token' }); return null;
  }
  const User = (await import('../models/user.js')).default;
  const user = await User.findById(decoded.id || decoded._id);
  if (!user) { res.status(404).json({ error: 'User not found' }); return null; }
  if (sessionRevoked(decoded, user)) {
    res.status(401).json({ error: 'Session expired. Please sign in again.', code: 'SESSION_REVOKED' }); return null;
  }
  return user;
}

router.get('/unseen-orders', async (req, res) => {
  try {
    const user = await getUser(req, res);
    if (!user) return;
    const since = req.query.since ? new Date(Number(req.query.since)) : new Date(0);
    const Order = (await import('../models/order.js')).default;
    const count = await Order.countDocuments({ user: user._id, updatedAt: { $gt: since } });
    res.json({ count });
  } catch (err) {
    console.error('Unseen orders error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', async (req, res) => {
  try {
    const user = await getUser(req, res);
    if (!user) return;
    res.json({
      name: user.name,
      email: user.email,
      defaultShippingAddress: user.defaultShippingAddress || null,
      passwordSet: user.passwordSet !== false,
      pendingEmail: pendingView(user),
    });
  } catch (err) {
    console.error('Account GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/me', async (req, res) => {
  try {
    const user = await getUser(req, res);
    if (!user) return;

    const bcrypt = (await import('bcryptjs')).default;
    const User = (await import('../models/user.js')).default;

    const { name, email, currentPassword, newPassword } = req.body;
    const changes = {};
    let newEmailRequest = null;

    // Name — no password required
    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) return res.status(400).json({ error: 'Name cannot be empty' });
      changes.name = trimmed;
    }

    // Email or password — require current password
    if (email !== undefined || newPassword !== undefined) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password required to change email or password' });
      }
      const uid = String(user._id);
      const locked = pwLockedMinutes(uid);
      if (locked) {
        return res.status(429).json({ error: `Too many wrong passwords. Try again in ${locked} minute${locked === 1 ? '' : 's'}.` });
      }
      const valid = await bcrypt.compare(String(currentPassword), user.password || '');
      if (!valid) {
        pwFail(uid);
        const left = PW_MAX - (pwFails.get(uid)?.n || 0);
        return res.status(400).json({
          error: left > 0
            ? `Current password is incorrect. ${left} attempt${left === 1 ? '' : 's'} left.`
            : 'Current password is incorrect. Too many wrong passwords, try again in 15 minutes.',
        });
      }
      pwFails.delete(uid);

      if (email !== undefined) {
        const trimmed = String(email).toLowerCase().trim();
        if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
          return res.status(400).json({ error: 'Invalid email address' });
        }
        if (trimmed === user.email) return res.status(400).json({ error: 'That is already your email.' });
        const existing = await User.findOne({ email: trimmed, _id: { $ne: user._id } });
        if (existing) return res.status(400).json({ error: 'Email already in use' });
        // Not changed yet: the new address must click its link first, and
        // the old address is told (with a "this wasn't me" link).
        newEmailRequest = trimmed;
      }

      if (newPassword !== undefined) {
        if (String(newPassword).length < 8) {
          return res.status(400).json({ error: 'New password must be at least 8 characters' });
        }
        if (await bcrypt.compare(String(newPassword), user.password || '')) {
          return res.status(400).json({ error: 'New password must be different from the current one.' });
        }
        changes.password = await bcrypt.hash(newPassword, 10);
        changes.passwordChangedAt = new Date(); // signs out every other device
      }
    }

    if (!Object.keys(changes).length && !newEmailRequest) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    let confirmToken = null;
    let undoToken = null;
    if (newEmailRequest) {
      confirmToken = newToken();
      undoToken = newToken();
      const prevUndo = await User.findById(user._id).select('+emailUndo.tokenHashes').lean();
      const keep = prevUndo?.emailUndo?.expiresAt > new Date() && prevUndo.emailUndo.oldEmail === user.email
        ? (prevUndo.emailUndo.tokenHashes || []).slice(-4) : [];
      user.pendingEmail = {
        email: newEmailRequest,
        tokenHash: sha256(confirmToken),
        expiresAt: new Date(Date.now() + EMAIL_CONFIRM_HOURS * 3600e3),
        requestedAt: new Date(),
      };
      user.emailUndo = {
        oldEmail: user.email,
        tokenHashes: [...keep, sha256(undoToken)],
        expiresAt: new Date(Date.now() + UNDO_DAYS * 86400e3),
      };
    }

    Object.assign(user, changes);
    await user.save();

    const out = { message: 'Account updated', user: { name: user.name, email: user.email } };

    if (newEmailRequest) {
      out.pendingEmail = pendingView(user);
      const fe = FRONTEND();
      Promise.allSettled([
        mailConfirmEmailChange({ to: newEmailRequest, name: user.name, oldEmail: user.email,
          confirmUrl: `${fe}/account/confirm-email.html#confirm=${confirmToken}`, expiresHours: EMAIL_CONFIRM_HOURS }),
        mailEmailChangeAlert({ to: user.email, name: user.name, newEmail: newEmailRequest,
          undoUrl: `${fe}/account/confirm-email.html#undo=${undoToken}`, stage: 'requested' }),
      ]).then((r) => r.forEach((x) => x.status === 'rejected' && console.error('Email change mail failed:', x.reason?.message)));
    }

    if (changes.password) {
      // This device stays signed in with a fresh token; all others are out.
      const token = createToken(user);
      res.cookie('s4l_token', token, COOKIE_OPTS);
      out.token = token;
      mailPasswordChanged({ to: user.email, name: user.name, resetUrl: `${FRONTEND()}/account/forgot-password.html` })
        .catch((e) => console.error('Password changed mail failed:', e?.message));
    }

    res.json(out);
  } catch (err) {
    console.error('Account update error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   EMAIL CHANGE — cancel, confirm (new address), undo (old address)
====================================================== */
router.delete('/me/pending-email', async (req, res) => {
  try {
    const user = await getUser(req, res);
    if (!user) return;
    user.pendingEmail = undefined;
    await user.save();
    res.json({ ok: true });
  } catch (err) {
    console.error('Cancel email change error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/confirm-email', async (req, res) => {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'This link is not valid.' });
    const User = (await import('../models/user.js')).default;
    const user = await User.findOne({ 'pendingEmail.tokenHash': sha256(token), 'pendingEmail.expiresAt': { $gt: new Date() } })
      .select('+emailUndo.tokenHashes');
    if (!user) return res.status(400).json({ error: 'This link has expired or was already used. Ask for a new one in Account Settings.' });
    if (!user.active || user.banned) return res.status(403).json({ error: 'This account is not active.' });

    const newEmail = user.pendingEmail.email;
    const taken = await User.findOne({ email: newEmail, _id: { $ne: user._id } }).select('_id').lean();
    if (taken) {
      user.pendingEmail = undefined;
      await user.save();
      return res.status(400).json({ error: 'That email is now used by another account. Choose a different one.' });
    }

    const oldEmail = user.email;
    const undoToken = newToken();
    user.email = newEmail;
    user.emailVerified = true; // they just proved they own it
    user.pendingEmail = undefined;
    user.emailUndo = {
      oldEmail,
      tokenHashes: [...(user.emailUndo?.oldEmail === oldEmail ? (user.emailUndo.tokenHashes || []).slice(-4) : []), sha256(undoToken)],
      expiresAt: new Date(Date.now() + UNDO_DAYS * 86400e3),
    };
    await user.save();

    mailEmailChangeAlert({ to: oldEmail, name: user.name, newEmail,
      undoUrl: `${FRONTEND()}/account/confirm-email.html#undo=${undoToken}`, stage: 'changed' })
      .catch((e) => console.error('Email changed mail failed:', e?.message));

    res.json({ ok: true, email: newEmail });
  } catch (err) {
    console.error('Confirm email change error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/undo-email-change', async (req, res) => {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'This link is not valid.' });
    const User = (await import('../models/user.js')).default;
    const user = await User.findOne({ 'emailUndo.tokenHashes': sha256(token), 'emailUndo.expiresAt': { $gt: new Date() } });
    if (!user) return res.status(400).json({ error: 'This link has expired or was already used. Use "Forgot password" on the sign-in page to secure your account.' });

    const oldEmail = user.emailUndo.oldEmail;
    if (user.email !== oldEmail) {
      const taken = await User.findOne({ email: oldEmail, _id: { $ne: user._id } }).select('_id').lean();
      if (taken) return res.status(409).json({ error: 'That email now belongs to another account. Please contact Sell4Life support.' });
    }
    user.email = oldEmail;
    user.emailVerified = true; // the link was mailed to this address
    user.pendingEmail = undefined;
    user.emailUndo = undefined;
    user.passwordChangedAt = new Date(); // signs out every device
    await user.save();

    // Let them pick a new password straight away (same as "Forgot password").
    const PasswordReset = (await import('../models/passwordReset.js')).default;
    await PasswordReset.deleteMany({ email: oldEmail });
    const resetToken = newToken();
    await PasswordReset.create({ email: oldEmail, token: resetToken, expiresAt: new Date(Date.now() + 3600e3) });

    console.warn('EMAIL CHANGE UNDONE', String(user._id));
    res.json({ ok: true, email: oldEmail, resetUrl: `/account/reset-password.html?token=${resetToken}` });
  } catch (err) {
    console.error('Undo email change error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   CLAIM A GUEST-CHECKOUT ACCOUNT — set a first password.
   Only works for accounts created by guest checkout (passwordSet:false)
   — a normal account must use PATCH /me with currentPassword instead,
   so this can never be used to hijack a real account's password.
====================================================== */
router.post('/set-password', async (req, res) => {
  try {
    const user = await getUser(req, res);
    if (!user) return;

    if (user.passwordSet !== false) {
      return res.status(400).json({ error: 'This account already has a password. Use account settings to change it.' });
    }

    const { password } = req.body;
    if (!password || String(password).length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const bcrypt = (await import('bcryptjs')).default;
    user.password = await bcrypt.hash(password, 10);
    user.passwordSet = true;
    await user.save();

    res.json({ message: 'Password set — you can now sign in with it any time.' });
  } catch (err) {
    console.error('Set-password error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
