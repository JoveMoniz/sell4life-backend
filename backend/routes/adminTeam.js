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

import express from 'express';
import mongoose from 'mongoose';

import User from '../models/user.js';
import Vendor from '../models/vendor.js';
import AdminAudit from '../models/adminAudit.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { ADMIN_LEVELS, LEVEL_LABELS, effectiveAdminLevel, isOwnerUser } from '../utils/adminLevels.js';
import { escapeRegex } from '../utils/searchRegex.js';

const router = express.Router();
router.use(authMiddleware);
router.use(adminMiddleware);

const memberView = (u, lastActionAt, store) => ({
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
});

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
      .select('name username email role adminLevel adminAddedBy adminAddedAt createdAt')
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

    const order = { full: 0, finance: 1, operations: 2, support: 3 };
    const members = users
      .map((u) => memberView(u, lastBy[String(u._id)], storeBy[String(u._id)]))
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
        if (u.role === 'admin' || isOwnerUser(u)) reason = 'Already on the team';
        else if (u.role === 'vendor' || sellerIds.has(String(u._id))) reason = 'Seller account: sellers can\'t be staff';
        else if (u.banned) reason = 'Banned';
        else if (u.active === false) reason = 'Inactive account';
        else if (!u.emailVerified) reason = 'Email not verified';
        return { id: u._id, name: u.name || '', username: u.username || '', email: u.email || '', canAdd: !reason, reason };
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
    const { userId, level } = req.body || {};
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

    // Only the team fields — a full save would re-validate unrelated old data.
    const set = { role: 'admin', adminLevel: level, adminAddedBy: req.user._id, adminAddedAt: new Date() };
    await User.updateOne({ _id: user._id, role: { $ne: 'admin' } }, { $set: set });
    Object.assign(user, set);
    req.auditDetail = `Added ${user.email} to the team as ${LEVEL_LABELS[level]}`;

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

export default router;
