// ======================================================
// STAFF INVITATIONS — public side
//
// The emailed link opens /account/staff-invite.html#token=…  The token
// travels in the URL fragment (never sent to servers or in Referer) and
// is posted here in the request body, never in a URL.
//
//   POST /api/staff-invite/lookup  { token }  → who / which level
//   POST /api/staff-invite/accept  { token, name, password, legalName,
//                                    dateOfBirth, phone } → staff account
//
// The new account is a staff account from the start: role admin at the
// invited level, email already verified (they proved it by opening the
// link), with staff details saved. It is never a customer or seller
// account. Rate-limited in server.js.
// ======================================================

import crypto from 'crypto';
import express from 'express';
import bcrypt from 'bcrypt';

import User from '../models/user.js';
import Vendor from '../models/vendor.js';
import AdminInvite from '../models/adminInvite.js';
import AdminAudit from '../models/adminAudit.js';
import { generateBaseUsername, createUniqueUsername } from '../utils/authTokens.js';
import { LEVEL_LABELS } from '../utils/adminLevels.js';
import {
  emailAliasRegex, validateLegalName, parseDateOfBirth, validatePhone, buildStaffProfile,
} from '../utils/identityMatch.js';

const router = express.Router();

const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Finds the invitation for a token; replies with the reason if it can't be used. */
async function findOpenInvite(token, res) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) {
    res.status(400).json({ error: 'This invitation link is not valid.', code: 'INVALID' });
    return null;
  }
  const invite = await AdminInvite.findOne({ tokenHash: hashToken(token) }).populate('invitedBy', 'name email');
  if (!invite) {
    res.status(404).json({ error: 'This invitation link is not valid. It may have been replaced by a newer one.', code: 'INVALID' });
    return null;
  }
  if (invite.acceptedAt) {
    res.status(410).json({ error: 'This invitation has already been used. Sign in with your staff account.', code: 'USED' });
    return null;
  }
  if (invite.revokedAt) {
    res.status(410).json({ error: 'This invitation was cancelled. Ask the person who invited you for a new one.', code: 'REVOKED' });
    return null;
  }
  if (invite.expiresAt <= new Date()) {
    res.status(410).json({ error: 'This invitation has expired. Ask the person who invited you to send it again.', code: 'EXPIRED' });
    return null;
  }
  return invite;
}

router.post('/lookup', async (req, res) => {
  try {
    const invite = await findOpenInvite(req.body?.token, res);
    if (!invite) return;
    res.json({
      email: invite.email,
      level: invite.level,
      levelLabel: LEVEL_LABELS[invite.level],
      invitedBy: invite.invitedBy?.name || invite.invitedBy?.email || '',
      expiresAt: invite.expiresAt,
    });
  } catch (err) {
    console.error('Staff invite lookup error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/accept', async (req, res) => {
  let claimed = null;
  try {
    const b = req.body || {};
    const invite = await findOpenInvite(b.token, res);
    if (!invite) return;

    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Enter the name to show on your account.' });
    const password = String(b.password || '');
    if (password.length < 10) return res.status(400).json({ error: 'Choose a password of at least 10 characters.' });
    if (password.length > 200) return res.status(400).json({ error: 'That password is too long.' });
    if (password.toLowerCase().includes(invite.email.split('@')[0]) && invite.email.split('@')[0].length >= 4) {
      return res.status(400).json({ error: 'Your password can\'t contain your email address.' });
    }
    const n = validateLegalName(b.legalName);
    if (!n.ok) return res.status(400).json({ error: n.error });
    const d = parseDateOfBirth(b.dateOfBirth, { minAge: 16 });
    if (!d.ok) return res.status(400).json({ error: d.error });
    const p = validatePhone(b.phone);
    if (!p.ok) return res.status(400).json({ error: p.error });

    // Re-check: things may have changed since the invitation was sent.
    if (await User.exists({ email: invite.email })) {
      return res.status(409).json({ error: 'This email already has a Sell4Life account. Ask the person who invited you to use a different email.', code: 'EMAIL_TAKEN' });
    }
    const aliasUsers = await User.find({ email: emailAliasRegex(invite.email) }).select('_id').lean();
    if (aliasUsers.length && await Vendor.exists({ userId: { $in: aliasUsers.map((u) => u._id) } })) {
      return res.status(400).json({ error: 'This email belongs to a seller. Sellers can\'t be staff.', code: 'SELLER' });
    }

    // Claim the invitation first so the same link can't create two accounts.
    claimed = await AdminInvite.findOneAndUpdate(
      { _id: invite._id, acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
      { $set: { acceptedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!claimed) return res.status(410).json({ error: 'This invitation has already been used.', code: 'USED' });

    const username = await createUniqueUsername(generateBaseUsername(name));
    const user = await User.create({
      name,
      username,
      email: invite.email,
      password: await bcrypt.hash(password, 10),
      role: 'admin',
      adminLevel: invite.level,
      adminAddedBy: invite.invitedBy?._id || invite.invitedBy,
      adminAddedAt: new Date(),
      emailVerified: true,
      staffProfile: buildStaffProfile({ legalName: n.value, dateOfBirth: d.value, phone: p.value }, null),
    });
    await AdminInvite.updateOne({ _id: invite._id }, { $set: { acceptedUser: user._id } });

    AdminAudit.create({
      user: user._id,
      email: user.email,
      level: invite.level,
      method: 'POST',
      path: '/staff-invite/accept',
      status: 200,
      target: `User ${user.email}`,
      detail: `Joined the team as ${LEVEL_LABELS[invite.level]} (invited by ${invite.invitedBy?.email || 'unknown'})`,
    }).catch((e) => console.error('Staff invite audit error:', e.message));

    res.json({ success: true, email: user.email });
  } catch (err) {
    console.error('Staff invite accept error:', err);
    // Give the link back if the account wasn't created.
    if (claimed) {
      const made = await User.exists({ email: claimed.email }).catch(() => true);
      if (!made) await AdminInvite.updateOne({ _id: claimed._id }, { $set: { acceptedAt: null } }).catch(() => {});
    }
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
