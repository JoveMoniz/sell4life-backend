/* ======================================================
   ADMIN TEAM — /api/admin/team
   Add people to the Sell4Life team at a trust level, change their
   level, or remove them. Levels: utils/adminLevels.js.

   Who may do what:
   - Every route here needs "full" (enforced in adminMiddleware).
   - Only the site owner may add, promote to, demote from or remove a
     "full" admin. Full admins manage Support / Operations / Finance.
   - Nobody can change the owner, or change their own access.
   - Seller accounts can't join the team (a seller is never staff).
   Removing someone takes effect on their very next request: the role is
   read from the database each time, not from their login token.
====================================================== */

import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';

import User from '../models/user.js';
import Vendor from '../models/vendor.js';
import AdminAudit from '../models/adminAudit.js';
import AdminInvite from '../models/adminInvite.js';
import StaffMatchReview from '../models/staffMatchReview.js';
import {
  emailAliasRegex, validateLegalName, parseDateOfBirth, validatePhone,
  buildStaffProfile, identityKey, safeDecrypt, sellerMatchesForStaff, phoneRegex, nameRegex, sameName, reasonsKey,
} from '../utils/identityMatch.js';
import { mailStaffInvite, mailEmailVerification } from '../utils/email.js';
import EmailVerification from '../models/emailVerification.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { ADMIN_LEVELS, LEVEL_LABELS, effectiveAdminLevel, isOwnerUser } from '../utils/adminLevels.js';
import { escapeRegex } from '../utils/searchRegex.js';

const router = express.Router();
router.use(authMiddleware);
router.use(adminMiddleware);

const memberView = (u, lastActionAt, store, matches, showDob = false) => ({
  id: u._id,
  name: u.name || '',
  username: u.username || '',
  email: u.email || '',
  level: effectiveAdminLevel(u),
  levelSaved: u.adminLevel || null, // null = made before levels existed
  isOwner: isOwnerUser(u),
  addedAt: u.adminAddedAt || null,
  addedBy: u.adminAddedBy ? { id: u.adminAddedBy._id || u.adminAddedBy, email: u.adminAddedBy.email || '' } : null,
  lastActionAt: lastActionAt || null,
  // Staff can't be sellers. Set when this account also owns a store
  // (left over from before the rule) so the Team page can flag it.
  store: store ? { id: store._id, name: store.storeName || '', status: store.status || '' } : null,
  // Staff details (legal name, date of birth, phone). Shown only on the
  // Team page, which needs Full access. Date of birth goes to the owner only.
  profile: {
    complete: !!u.staffProfile?.completedAt,
    legalName: safeDecrypt(u.staffProfile?.legalName),
    phone: safeDecrypt(u.staffProfile?.phone),
    // Only the owner sees dates of birth (to catch typos that would break matching).
    ...(showDob && { dateOfBirth: safeDecrypt(u.staffProfile?.dateOfBirth) || null }),
    completedAt: u.staffProfile?.completedAt || null,
  },
  // Seller stores under OTHER accounts that look like the same person.
  matches: matches || [],
});

const FRONTEND = () => process.env.FRONTEND_URL || 'https://sell4life.com';
const INVITE_HOURS = 48;
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Validates { legalName, dateOfBirth, phone }. Returns { ok, value } or { ok:false, error }. */
function readStaffDetails(body) {
  const n = validateLegalName(body?.legalName);
  if (!n.ok) return n;
  const d = parseDateOfBirth(body?.dateOfBirth, { minAge: 16 });
  if (!d.ok) return d;
  const p = validatePhone(body?.phone);
  if (!p.ok) return p;
  return { ok: true, value: { legalName: n.value, dateOfBirth: d.value, phone: p.value } };
}

/** Stores with their owner's account email: [{ storeName, status, accountEmail }]. */
async function storesWithOwners(filter) {
  const vs = await Vendor.find(filter).select('storeName status userId').populate('userId', 'email').lean();
  return vs.map((v) => ({ storeName: v.storeName || '', status: v.status || '', accountEmail: v.userId?.email || '' }));
}

/** Seller stores whose account email goes to the same inbox (aliases included). */
async function sellerStoresForEmail(email, exceptUserId) {
  const users = await User.find({ email: emailAliasRegex(email), ...(exceptUserId && { _id: { $ne: exceptUserId } }) }).select('_id').lean();
  if (!users.length) return [];
  return storesWithOwners({ userId: { $in: users.map((u) => u._id) } });
}

/** Explains an inbox match exactly: which account, which store, and why. */
function inboxMatchMessage(email, stores) {
  const lines = stores.map((s) => s.accountEmail.toLowerCase() === email.toLowerCase()
    ? `"${s.storeName}" is owned by this same account (${s.accountEmail}).`
    : `${email} goes to the same inbox as ${s.accountEmail}, which owns seller store "${s.storeName}".`);
  const alias = stores.some((s) => s.accountEmail.toLowerCase() !== email.toLowerCase());
  return lines.join('\n') + (alias ? '\nEmail providers ignore anything after a "+" (and Gmail ignores dots), so these are one mailbox.' : '') + '\nSellers can\'t be staff.';
}

/**
 * Warn-level matches for new staff details, per store:
 * [{ storeName, status, accountEmail, reasons: ['same legal name and date of birth', 'same phone number'] }]
 */
async function sellerMatchesForDetails(details, exceptUserId) {
  const out = new Map();
  const add = (list, reason) => list.forEach((s) => {
    const k = s.storeName + '|' + s.accountEmail;
    if (!out.has(k)) out.set(k, { ...s, reasons: [] });
    if (!out.get(k).reasons.includes(reason)) out.get(k).reasons.push(reason);
  });
  const key = identityKey(details.legalName, details.dateOfBirth);
  if (key) add(await storesWithOwners({ 'identity.identityKey': key, ...(exceptUserId && { userId: { $ne: exceptUserId } }) }), 'same legal name and date of birth');
  const nrx = nameRegex(details.legalName);
  if (nrx) {
    const sellerIdsN = await Vendor.distinct('userId');
    const users = (await User.find({ _id: { $in: sellerIdsN, ...(exceptUserId && { $ne: exceptUserId }) }, name: nrx }).select('_id name').lean())
      .filter((u) => sameName(u.name, details.legalName));
    if (users.length) add(await storesWithOwners({ userId: { $in: users.map((u) => u._id) } }), 'same name');
  }
  const rx = phoneRegex(details.phone);
  if (rx) {
    const sellerIds = await Vendor.distinct('userId');
    const users = await User.find({ _id: { $in: sellerIds, ...(exceptUserId && { $ne: exceptUserId }) }, $or: [{ phone: rx }, { 'addresses.phone': rx }] }).select('_id').lean();
    if (users.length) add(await storesWithOwners({ userId: { $in: users.map((u) => u._id) } }), 'same phone number');
  }
  const list = [...out.values()];
  list.forEach((m) => { if (m.reasons.includes('same legal name and date of birth')) m.reasons = m.reasons.filter((r) => r !== 'same name'); });
  return list;
}

const matchLines = (matches) => matches.map((m) => `• Store "${m.storeName}" (account ${m.accountEmail || 'unknown'}): ${m.reasons.join(' and ')}`).join('\n');


/* Only the owner may touch a "full" admin, or make someone "full". */
function ownerOnlyError(req, currentLevel, newLevel) {
  if (req.isOwner) return null;
  if (currentLevel === 'full' || newLevel === 'full') {
    return 'Only the site owner can add, change or remove a Full admin.';
  }
  return null;
}

/* ------------------------------------------------------
   GET /  — the team, plus what the caller may do
------------------------------------------------------ */
router.get('/', async (req, res) => {
  try {
    const ownerId = process.env.OWNER_USER_ID;
    const or = [{ role: 'admin' }];
    if (ownerId && mongoose.Types.ObjectId.isValid(ownerId)) or.push({ _id: ownerId });
    const users = await User.find({ $or: or })
      .select('name username email role adminLevel adminAddedBy adminAddedAt createdAt staffProfile.completedAt +staffProfile.legalName +staffProfile.phone +staffProfile.identityKey' + (req.isOwner ? ' +staffProfile.dateOfBirth' : ''))
      .populate('adminAddedBy', 'email')
      .lean();

    const last = await AdminAudit.aggregate([
      { $match: { user: { $in: users.map((u) => u._id) } } },
      { $group: { _id: '$user', at: { $max: '$createdAt' } } },
    ]);
    const lastBy = Object.fromEntries(last.map((l) => [String(l._id), l.at]));

    const stores = await Vendor.find({ userId: { $in: users.map((u) => u._id) } })
      .select('userId storeName status')
      .lean();
    const storeBy = Object.fromEntries(stores.map((v) => [String(v.userId), v]));
    let matchBy = new Map();
    try {
      matchBy = await sellerMatchesForStaff(users, { User, Vendor });
      // Matches the owner already checked and accepted.
      const reviews = await StaffMatchReview.find({ staffUser: { $in: users.map((u) => u._id) } }).populate('reviewedBy', 'email').lean();
      for (const [sid, list] of matchBy) {
        for (const m of list) {
          const r = reviews.find((x) => String(x.staffUser) === sid && String(x.store) === String(m.storeId) && x.reasonsKey === reasonsKey(m.reasons));
          if (r) m.reviewed = { at: r.reviewedAt, by: r.reviewedBy?.email || '' };
        }
      }
    } catch (e) {
      console.error('Team match check failed:', e.message);
    }

    const order = { full: 0, finance: 1, operations: 2, support: 3 };
    const members = users
      .map((u) => memberView(u, lastBy[String(u._id)], storeBy[String(u._id)], matchBy.get(String(u._id)), !!req.isOwner))
      .sort((a, b) => (b.isOwner - a.isOwner) || (order[a.level] - order[b.level]) || a.email.localeCompare(b.email));

    res.json({
      members,
      levels: ADMIN_LEVELS.map((k) => ({ key: k, label: LEVEL_LABELS[k] })),
      me: { id: req.user._id, level: req.adminLevel, isOwner: !!req.isOwner },
    });
  } catch (err) {
    console.error('Admin team list error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   GET /search?q=  — find a user to add
------------------------------------------------------ */
router.get('/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ users: [] });
    const rx = new RegExp(escapeRegex(q), 'i');
    const users = await User.find({ $or: [{ email: rx }, { username: rx }, { name: rx }] })
      .select('name username email role adminLevel active banned emailVerified')
      .limit(12)
      .lean();
    const sellerIds = new Set((await Vendor.find({ userId: { $in: users.map((u) => u._id) } }).select('userId').lean()).map((v) => String(v.userId)));

    res.json({
      users: users.map((u) => {
        let reason = '';
        let reasonCode = '';
        if (u.role === 'admin' || isOwnerUser(u)) reason = 'Already on the team';
        else if (u.role === 'vendor' || sellerIds.has(String(u._id))) reason = 'Seller account: sellers can\'t be staff';
        else if (u.banned) reason = 'Banned';
        else if (u.active === false) reason = 'Inactive account';
        else if (!u.emailVerified) { reason = 'Email not verified'; reasonCode = 'UNVERIFIED'; }
        return { id: u._id, name: u.name || '', username: u.username || '', email: u.email || '', canAdd: !reason, reason, reasonCode };
      }),
    });
  } catch (err) {
    console.error('Admin team search error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   GET /activity  — recent admin changes
------------------------------------------------------ */
router.get('/activity', async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const filter = {};
    if (req.query.user && mongoose.Types.ObjectId.isValid(req.query.user)) filter.user = req.query.user;
    const entries = await AdminAudit.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ entries });
  } catch (err) {
    console.error('Admin team activity error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   POST /  { userId, level }  — add to the team
------------------------------------------------------ */
router.post('/', async (req, res) => {
  try {
    const { userId, level, confirmMatch } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(userId)) return res.status(400).json({ error: 'Invalid user' });
    if (!ADMIN_LEVELS.includes(level)) return res.status(400).json({ error: 'Choose a valid level' });

    const ownerErr = ownerOnlyError(req, null, level);
    if (ownerErr) return res.status(403).json({ error: ownerErr });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role === 'admin' || isOwnerUser(user)) return res.status(400).json({ error: 'This person is already on the team' });
    if (user.role === 'vendor' || await Vendor.exists({ userId: user._id })) {
      return res.status(400).json({ error: 'Seller accounts can\'t be staff. They need a separate account.' });
    }
    if (user.banned || user.active === false) return res.status(400).json({ error: 'This account is banned or inactive' });
    if (!user.emailVerified) return res.status(400).json({ error: 'This account has not verified its email yet' });

    const details = readStaffDetails(req.body);
    if (!details.ok) return res.status(400).json({ error: details.error, code: 'STAFF_DETAILS' });

    // Same mailbox as a seller (e.g. a Gmail alias): the same person. Blocked.
    // Same legal name + date of birth, same name, or same phone as a seller:
    // probably the same person, but not certainly, so the admin confirms.
    const byIdentity = await sellerMatchesForDetails(details.value, user._id);
    const byEmail = await sellerStoresForEmail(user.email, user._id);
    if (byEmail.length) {
      // Blocked. Still list the other matches so the admin sees everything.
      const more = byIdentity.length ? `\n\nThe details you entered also match:\n${matchLines(byIdentity)}` : '';
      return res.status(400).json({ error: inboxMatchMessage(user.email, byEmail) + more, code: 'EMAIL_MATCH', matches: byEmail, detailMatches: byIdentity });
    }
    if (byIdentity.length && confirmMatch !== true) {
      return res.status(409).json({
        code: 'IDENTITY_MATCH',
        error: `These details match the owner of another seller account:\n${matchLines(byIdentity)}\nStaff can't be sellers. Add anyway only if you're sure it's a different person.`,
        matches: byIdentity,
        stores: byIdentity.map((v) => v.storeName),
      });
    }

    // Only the team fields — a full save would re-validate unrelated old data.
    const set = { role: 'admin', adminLevel: level, adminAddedBy: req.user._id, adminAddedAt: new Date(), staffProfile: buildStaffProfile(details.value, req.user._id) };
    await User.updateOne({ _id: user._id, role: { $ne: 'admin' } }, { $set: set });
    Object.assign(user, set);
    req.auditDetail = `Added ${user.email} to the team as ${LEVEL_LABELS[level]}${byIdentity.length ? ' (confirmed despite matching a seller)' : ''}`;

    res.json({ success: true, member: memberView(user) });
  } catch (err) {
    console.error('Admin team add error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* Shared checks for changing or removing an existing member */
async function loadMember(req, res) {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ error: 'Invalid user' }); return null; }
  if (String(id) === String(req.user._id)) { res.status(400).json({ error: 'You can\'t change your own access' }); return null; }
  const user = await User.findById(id);
  if (!user || user.role !== 'admin') { res.status(404).json({ error: 'This person is not on the team' }); return null; }
  if (isOwnerUser(user)) { res.status(403).json({ error: 'The site owner can\'t be changed' }); return null; }
  return user;
}

/* ------------------------------------------------------
   PATCH /:id  { level }  — change level
------------------------------------------------------ */
router.patch('/:id', async (req, res) => {
  try {
    const level = req.body?.level;
    if (!ADMIN_LEVELS.includes(level)) return res.status(400).json({ error: 'Choose a valid level' });
    const user = await loadMember(req, res);
    if (!user) return;
    const current = effectiveAdminLevel(user);
    const ownerErr = ownerOnlyError(req, current, level);
    if (ownerErr) return res.status(403).json({ error: ownerErr });

    await User.updateOne({ _id: user._id, role: 'admin' }, { $set: { adminLevel: level } });
    user.adminLevel = level;
    req.auditDetail = current === level
      ? `Confirmed ${user.email} as ${LEVEL_LABELS[level]}`
      : `Changed ${user.email} from ${LEVEL_LABELS[current] || current} to ${LEVEL_LABELS[level]}`;
    res.json({ success: true, member: memberView(user) });
  } catch (err) {
    console.error('Admin team level error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   DELETE /:id  — remove from the team (back to a normal user)
------------------------------------------------------ */
router.delete('/:id', async (req, res) => {
  try {
    const user = await loadMember(req, res);
    if (!user) return;
    const ownerErr = ownerOnlyError(req, effectiveAdminLevel(user), null);
    if (ownerErr) return res.status(403).json({ error: ownerErr });

    const adminCount = await User.countDocuments({ role: 'admin' });
    if (adminCount <= 1) return res.status(400).json({ error: 'You can\'t remove the last admin' });

    const was = effectiveAdminLevel(user);
    await User.updateOne({ _id: user._id, role: 'admin' }, { $set: { role: 'user', adminLevel: null } });
    req.auditDetail = `Removed ${user.email} from the team (was ${LEVEL_LABELS[was] || was})`;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin team remove error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   PATCH /:id/profile  { legalName, dateOfBirth, phone }
   Fill in or correct staff details. Anyone with Team access
   may do their own; only the owner may do a Full admin's.
------------------------------------------------------ */
router.patch('/:id/profile', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid user' });
    const user = await User.findById(id).select('email role adminLevel +staffProfile.dateOfBirth');
    if (!user || (user.role !== 'admin' && !isOwnerUser(user))) return res.status(404).json({ error: 'This person is not on the team' });
    const self = String(id) === String(req.user._id);
    if (!self) {
      if (isOwnerUser(user)) return res.status(403).json({ error: 'Only the owner can change the owner\'s details' });
      const ownerErr = ownerOnlyError(req, effectiveAdminLevel(user), null);
      if (ownerErr) return res.status(403).json({ error: ownerErr });
    }
    // The date of birth is never shown again, so an empty field means
    // "keep the one on file".
    const body = { ...req.body };
    if (!String(body.dateOfBirth || '').trim() && user.staffProfile?.dateOfBirth) {
      body.dateOfBirth = safeDecrypt(user.staffProfile.dateOfBirth);
    }
    const details = readStaffDetails(body);
    if (!details.ok) return res.status(400).json({ error: details.error, code: 'STAFF_DETAILS' });

    await User.updateOne({ _id: user._id }, { $set: { staffProfile: buildStaffProfile(details.value, req.user._id) } });
    req.auditDetail = `Updated staff details for ${user.email}`;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin team profile error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   INVITATIONS
   GET    /invites             — pending (and recently expired)
   POST   /invites             { email, level }
   POST   /invites/:id/resend  — new link, new 48h
   DELETE /invites/:id         — cancel
------------------------------------------------------ */
const inviteView = (i) => ({
  id: i._id,
  email: i.email,
  level: i.level,
  invitedBy: i.invitedBy?.email || '',
  createdAt: i.createdAt,
  expiresAt: i.expiresAt,
  expired: new Date(i.expiresAt) <= new Date(),
  sentCount: i.sentCount || 1,
  lastSentAt: i.lastSentAt || i.createdAt,
});

async function sendInvite(invite, token, inviter) {
  const url = `${FRONTEND()}/account/staff-invite.html#token=${token}`;
  const r = await mailStaffInvite({
    to: invite.email,
    inviterName: inviter?.name || inviter?.email || '',
    levelLabel: LEVEL_LABELS[invite.level],
    inviteUrl: url,
    expiresHours: INVITE_HOURS,
  });
  return !!r?.ok;
}

router.get('/invites', async (req, res) => {
  try {
    const since = new Date(Date.now() - 14 * 86400e3);
    const invites = await AdminInvite.find({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: since } })
      .sort({ createdAt: -1 })
      .limit(50)
      .populate('invitedBy', 'email')
      .lean();
    res.json({ invites: invites.map(inviteView) });
  } catch (err) {
    console.error('Admin team invites list error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/invites', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const level = req.body?.level;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address' });
    if (!ADMIN_LEVELS.includes(level)) return res.status(400).json({ error: 'Choose a valid level' });
    const ownerErr = ownerOnlyError(req, null, level);
    if (ownerErr) return res.status(403).json({ error: ownerErr });

    // Staff accounts are new, separate accounts.
    if (await User.exists({ email })) {
      return res.status(409).json({ error: 'This email already has a Sell4Life account. Use "Add to team" on that account instead, or invite a different email.' });
    }
    const byEmail = await sellerStoresForEmail(email);
    if (byEmail.length) {
      return res.status(400).json({ error: inboxMatchMessage(email, byEmail), code: 'EMAIL_MATCH', matches: byEmail });
    }

    // One live invitation per email: a new one replaces the old.
    await AdminInvite.updateMany({ email, acceptedAt: null, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.user._id } });

    const token = crypto.randomBytes(32).toString('base64url');
    const invite = await AdminInvite.create({
      email,
      level,
      tokenHash: hashToken(token),
      invitedBy: req.user._id,
      expiresAt: new Date(Date.now() + INVITE_HOURS * 3600e3),
    });
    const emailSent = await sendInvite(invite, token, req.user);
    req.auditDetail = `Invited ${email} to the team as ${LEVEL_LABELS[level]}`;
    res.json({ success: true, emailSent, invite: inviteView({ ...invite.toObject(), invitedBy: { email: req.user.email } }) });
  } catch (err) {
    console.error('Admin team invite error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

async function loadInvite(req, res) {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ error: 'Invalid invitation' }); return null; }
  const invite = await AdminInvite.findById(id);
  if (!invite || invite.acceptedAt || invite.revokedAt) { res.status(404).json({ error: 'This invitation is no longer open' }); return null; }
  const ownerErr = ownerOnlyError(req, invite.level, null);
  if (ownerErr) { res.status(403).json({ error: ownerErr }); return null; }
  return invite;
}

router.post('/invites/:id/resend', async (req, res) => {
  try {
    const invite = await loadInvite(req, res);
    if (!invite) return;
    if (await User.exists({ email: invite.email })) {
      return res.status(409).json({ error: 'This email has a Sell4Life account now. Cancel this invitation.' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    invite.tokenHash = hashToken(token);
    invite.expiresAt = new Date(Date.now() + INVITE_HOURS * 3600e3);
    invite.sentCount = (invite.sentCount || 1) + 1;
    invite.lastSentAt = new Date();
    await invite.save();
    const emailSent = await sendInvite(invite, token, req.user);
    req.auditDetail = `Re-sent the team invitation to ${invite.email}`;
    res.json({ success: true, emailSent });
  } catch (err) {
    console.error('Admin team invite resend error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/invites/:id', async (req, res) => {
  try {
    const invite = await loadInvite(req, res);
    if (!invite) return;
    await AdminInvite.updateOne({ _id: invite._id, acceptedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.user._id } });
    req.auditDetail = `Cancelled the team invitation to ${invite.email}`;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin team invite cancel error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   MATCH REVIEWS (owner only)
   POST   /:id/match-reviews           { storeId } — "Reviewed, OK"
   DELETE /:id/match-reviews/:storeId  — show the warning again
------------------------------------------------------ */
router.post('/:id/match-reviews', async (req, res) => {
  try {
    if (!req.isOwner) return res.status(403).json({ error: 'Only the site owner can mark a match as reviewed.' });
    const { id } = req.params;
    const storeId = req.body?.storeId;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(storeId)) return res.status(400).json({ error: 'Invalid request' });
    const staff = await User.findById(id).select('name email role +staffProfile.identityKey +staffProfile.phone +staffProfile.legalName').lean();
    if (!staff || (staff.role !== 'admin' && !isOwnerUser(staff))) return res.status(404).json({ error: 'This person is not on the team' });
    const matches = (await sellerMatchesForStaff([staff], { User, Vendor })).get(String(staff._id)) || [];
    const m = matches.find((x) => String(x.storeId) === String(storeId));
    if (!m) return res.status(404).json({ error: 'There is no match with this store any more.' });
    await StaffMatchReview.updateOne(
      { staffUser: staff._id, store: m.storeId },
      { $set: { reasonsKey: reasonsKey(m.reasons), reviewedBy: req.user._id, reviewedAt: new Date() } },
      { upsert: true }
    );
    req.auditDetail = `Reviewed and accepted: ${staff.email} also matches seller store "${m.storeName}" (${m.reasons.join(' and ')})`;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin team match review error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:id/match-reviews/:storeId', async (req, res) => {
  try {
    if (!req.isOwner) return res.status(403).json({ error: 'Only the site owner can change a reviewed match.' });
    const { id, storeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(storeId)) return res.status(400).json({ error: 'Invalid request' });
    const r = await StaffMatchReview.findOneAndDelete({ staffUser: id, store: storeId }).populate('staffUser', 'email').populate('store', 'storeName').lean();
    if (!r) return res.status(404).json({ error: 'Not reviewed' });
    req.auditDetail = `Undid review: ${r.staffUser?.email || 'staff'} / seller store "${r.store?.storeName || ''}" shows as a warning again`;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin team match unreview error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ------------------------------------------------------
   POST /search/:id/send-verification
   Sends the normal "verify your email" email to an account
   that hasn't verified yet, so it can then be added to the
   team. At most once every 5 minutes per account.
------------------------------------------------------ */
router.post('/search/:id/send-verification', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid user' });
    const user = await User.findById(id).select('name email emailVerified banned active').lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.emailVerified) return res.json({ success: true, alreadyVerified: true });
    if (user.banned || user.active === false) return res.status(400).json({ error: 'This account is banned or inactive' });

    // Tokens last 24h from sending, so one expiring after now + 23h55m was sent in the last 5 minutes.
    const recent = await EmailVerification.findOne({ userId: user._id, expiresAt: { $gt: new Date(Date.now() + 24 * 3600e3 - 5 * 60e3) } }).lean();
    if (recent) return res.status(429).json({ error: 'A verification email was sent in the last 5 minutes. Ask them to check their inbox and spam folder.' });

    await EmailVerification.deleteMany({ userId: user._id });
    const verifyToken = crypto.randomBytes(32).toString('hex');
    await EmailVerification.create({ userId: user._id, token: verifyToken, expiresAt: new Date(Date.now() + 24 * 3600e3) });
    const verifyUrl = `${FRONTEND()}/account/verify-email.html?token=${verifyToken}`;
    const r = await mailEmailVerification({ to: user.email, name: user.name, verifyUrl });
    req.auditDetail = `Sent a verification email to ${user.email}`;
    res.json({ success: true, emailSent: !!r?.ok });
  } catch (err) {
    console.error('Admin team send verification error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
