// ======================================================
// IDENTITY MATCHING — staff vs sellers
//
// Staff can't be sellers. One account can't be both (checked by role),
// but the same PERSON could use a second account. These helpers spot the
// likely cases:
//
//   email   — same mailbox, including aliases (jo.ve+shop@gmail.com is
//             jove@gmail.com). Strong: used to BLOCK.
//   identity — same legal first + last name AND date of birth. Used to
//             WARN (two people can share both).
//   phone   — same number (last 10 digits). Used to WARN.
//
// Legal name / date of birth / phone are stored encrypted (taxInfoCrypto).
// To compare without decrypting everything, each record also stores an
// "identity key": an HMAC of the normalised name + date of birth, keyed
// with a secret derived from HMRC_ENCRYPTION_KEY. Equal people give equal
// keys; the key alone reveals nothing.
// ======================================================

import { createHmac } from 'crypto';
import { encrypt, decrypt } from './taxInfoCrypto.js';

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ---------------- email ---------------- */

/** Canonical mailbox: lower case, "+tag" dropped, Gmail dots dropped. */
export function emailKey(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  local = local.split('+')[0];
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/** Regex matching every stored email that is the same mailbox as `email`. */
export function emailAliasRegex(email) {
  const key = emailKey(email);
  const at = key.lastIndexOf('@');
  if (at < 1) return new RegExp(`^${escapeRx(key)}$`, 'i');
  const local = key.slice(0, at);
  const domain = key.slice(at + 1);
  const tag = '(\\+[^@]*)?';
  if (domain === 'gmail.com') {
    const body = local.split('').map(escapeRx).join('\\.*');
    return new RegExp(`^\\.*${body}\\.*${tag}@(gmail|googlemail)\\.com$`, 'i');
  }
  return new RegExp(`^${escapeRx(local)}${tag}@${escapeRx(domain)}$`, 'i');
}

/* ---------------- name + date of birth ---------------- */

/** "José  van der Berg" → { first: 'jose', last: 'berg' } */
export function nameParts(name) {
  const tokens = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')
    .replace(/['-]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return null;
  return { first: tokens[0], last: tokens[tokens.length - 1] };
}

/** Same first + last name, any middle names: "Jovelino Moniz" ~ "Jovelino Vaz Moniz". */
export function sameName(a, b) {
  const x = nameParts(a), y = nameParts(b);
  return !!(x && y && x.first === y.first && x.last === y.last && x.first !== x.last);
}

/** Loose regex to pre-filter stored names by first + last word (checked again with sameName). */
export function nameRegex(name) {
  const p = nameParts(name);
  if (!p || p.first === p.last) return null;
  return new RegExp(`^\\s*${escapeRx(p.first)}\\b[\\s\\S]*\\b${escapeRx(p.last)}\\s*$`, 'i');
}

/**
 * Validates a YYYY-MM-DD date of birth. Returns { ok, value } or { ok:false, error }.
 * minAge defaults to 18.
 */
export function parseDateOfBirth(input, { minAge = 18 } = {}) {
  const s = String(input || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { ok: false, error: 'Enter a valid date of birth.' };
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return { ok: false, error: 'Enter a valid date of birth.' };
  }
  const now = new Date();
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() < mo - 1 || (now.getUTCMonth() === mo - 1 && now.getUTCDate() < d)) age -= 1;
  if (age < minAge) return { ok: false, error: `You must be at least ${minAge} years old.` };
  if (age > 110) return { ok: false, error: 'Enter a valid date of birth.' };
  return { ok: true, value: s };
}

/** Legal name must have at least a first and a last name. */
export function validateLegalName(input) {
  const s = String(input || '').trim().replace(/\s+/g, ' ');
  if (s.length < 3 || s.length > 120) return { ok: false, error: 'Enter your full legal name.' };
  const words = s.split(' ').filter((w) => /\p{L}/u.test(w));
  if (!nameParts(s) || words.length < 2) {
    return { ok: false, error: 'Enter your full legal name (first and last name).' };
  }
  return { ok: true, value: s };
}

function matchSecret() {
  const hex = process.env.HMRC_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) throw new Error('HMRC_ENCRYPTION_KEY must be set to a 64-char hex string (32 bytes)');
  return createHmac('sha256', Buffer.from(hex, 'hex')).update('s4l-identity-match-v1').digest();
}

/** HMAC of first|last|dob — same person, same key. null if not computable. */
export function identityKey(legalName, dateOfBirth) {
  const parts = nameParts(legalName);
  const dob = String(dateOfBirth || '').trim();
  if (!parts || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  return createHmac('sha256', matchSecret()).update(`${parts.first}|${parts.last}|${dob}`).digest('hex');
}

/* ---------------- phone ---------------- */

/** Last 10 digits, UK +44 folded to 0. '' if too short to compare. */
export function phoneDigits(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('0044')) d = d.slice(2);
  if (d.startsWith('44') && d.length === 12) d = '0' + d.slice(2);
  return d.length >= 9 ? d.slice(-10) : '';
}

export function validatePhone(input) {
  const s = String(input || '').trim();
  if (!/^[+\d][\d\s().-]{6,24}$/.test(s) || !phoneDigits(s)) return { ok: false, error: 'Enter a valid phone number.' };
  return { ok: true, value: s };
}

/** Regex matching a stored phone with the same last digits, any formatting. */
export function phoneRegex(phone) {
  const d = phoneDigits(phone);
  if (!d) return null;
  const tail = d.slice(-9); // ignore a leading 0 / country code difference
  return new RegExp(`${tail.split('').join('[^0-9]*')}[^0-9]*$`);
}

/* ---------------- stored profiles ---------------- */

/** Encrypted staff profile + match keys, ready for $set on User.staffProfile. */
export function buildStaffProfile({ legalName, dateOfBirth, phone }, byUserId) {
  return {
    legalName: encrypt(legalName),
    dateOfBirth: encrypt(dateOfBirth),
    phone: encrypt(phone),
    identityKey: identityKey(legalName, dateOfBirth),
    completedAt: new Date(),
    updatedBy: byUserId || null,
  };
}

/** Encrypted seller identity + match key, for Vendor.identity. */
export function buildSellerIdentity({ legalName, dateOfBirth }, source = 'signup') {
  return {
    legalName: encrypt(legalName),
    dateOfBirth: encrypt(dateOfBirth),
    identityKey: identityKey(legalName, dateOfBirth),
    providedAt: new Date(),
    source,
  };
}

export function safeDecrypt(v) {
  if (!v) return '';
  try { return decrypt(v); } catch { return ''; }
}

/* ---------------- staff list ---------------- */

/** Admins + the owner, with the hidden staff profile fields loaded. */
export async function loadStaffForMatching(User) {
  const ownerId = process.env.OWNER_USER_ID;
  const or = [{ role: 'admin' }];
  if (ownerId && /^[a-f0-9]{24}$/i.test(ownerId)) or.push({ _id: ownerId });
  return User.find({ $or: or })
    .select('name email role +staffProfile.identityKey +staffProfile.phone +staffProfile.legalName')
    .lean();
}

/**
 * For each staff member, the seller stores that look like the same person.
 * Returns Map(staffId → [{ storeId, storeName, status, reasons: [...] }]).
 * A store the staff ACCOUNT itself owns is not included (flagged separately).
 */
export async function sellerMatchesForStaff(staff, { User, Vendor }) {
  const out = new Map();
  if (!staff.length) return out;
  const add = (staffId, v, reason) => {
    const k = String(staffId);
    if (!out.has(k)) out.set(k, []);
    const list = out.get(k);
    let m = list.find((x) => String(x.storeId) === String(v._id));
    if (!m) { m = { storeId: v._id, storeName: v.storeName || '', status: v.status || '', userId: v.userId, reasons: [] }; list.push(m); }
    if (!m.reasons.includes(reason)) m.reasons.push(reason);
  };

  const sellerUserIds = await Vendor.distinct('userId');

  for (const s of staff) {
    // same mailbox (alias)
    if (s.email) {
      const users = await User.find({ _id: { $in: sellerUserIds, $ne: s._id }, email: emailAliasRegex(s.email) }).select('_id').lean();
      if (users.length) {
        const vs = await Vendor.find({ userId: { $in: users.map((u) => u._id) } }).select('storeName status userId').lean();
        vs.forEach((v) => add(s._id, v, 'same email inbox'));
      }
    }
    // same phone
    const phone = safeDecrypt(s.staffProfile?.phone);
    const rx = phone ? phoneRegex(phone) : null;
    if (rx) {
      const users = await User.find({ _id: { $in: sellerUserIds, $ne: s._id }, $or: [{ phone: rx }, { 'addresses.phone': rx }] }).select('_id').lean();
      if (users.length) {
        const vs = await Vendor.find({ userId: { $in: users.map((u) => u._id) } }).select('storeName status userId').lean();
        vs.forEach((v) => add(s._id, v, 'same phone number'));
      }
    }
  }

  // same name (legal name vs a seller account's name) — warn only
  for (const s of staff) {
    const legal = safeDecrypt(s.staffProfile?.legalName);
    const rx = legal ? nameRegex(legal) : null;
    if (!rx) continue;
    const users = (await User.find({ _id: { $in: sellerUserIds, $ne: s._id }, name: rx }).select('_id name').lean())
      .filter((u) => sameName(u.name, legal));
    if (users.length) {
      const vs = await Vendor.find({ userId: { $in: users.map((u) => u._id) } }).select('storeName status userId').lean();
      vs.forEach((v) => add(s._id, v, 'same name'));
    }
  }

  // same legal name + date of birth
  const keys = staff.map((s) => s.staffProfile?.identityKey).filter(Boolean);
  if (keys.length) {
    const vs = await Vendor.find({ 'identity.identityKey': { $in: keys } })
      .select('storeName status userId +identity.identityKey')
      .lean();
    for (const v of vs) {
      staff.filter((s) => s.staffProfile?.identityKey === v.identity?.identityKey && String(s._id) !== String(v.userId))
        .forEach((s) => add(s._id, v, 'same legal name and date of birth'));
    }
  }

  // Name + date of birth already says "same name".
  for (const list of out.values()) for (const m of list) {
    if (m.reasons.includes('same legal name and date of birth')) m.reasons = m.reasons.filter((r) => r !== 'same name');
  }

  // Name the account each matching store belongs to.
  const ids = [...out.values()].flat().map((m) => m.userId).filter(Boolean);
  if (ids.length) {
    const emails = Object.fromEntries((await User.find({ _id: { $in: ids } }).select('email').lean()).map((u) => [String(u._id), u.email]));
    for (const list of out.values()) for (const m of list) { m.accountEmail = emails[String(m.userId)] || ''; delete m.userId; }
  }
  return out;
}

/**
 * For a page of vendors (with userId populated: email phone addresses.phone,
 * and identity.identityKey selected), the staff members each looks like.
 * Returns Map(vendorId → [{ staffEmail, reasons }]).
 */
/** Order-independent key for a reasons list, used to remember reviews. */
export const reasonsKey = (reasons) => [...(reasons || [])].sort().join('|');

export function staffMatchesForVendors(vendors, staff) {
  const out = new Map();
  const staffInfo = staff.map((s) => ({
    id: String(s._id),
    email: s.email,
    emailKey: emailKey(s.email),
    identityKey: s.staffProfile?.identityKey || null,
    phone: phoneDigits(safeDecrypt(s.staffProfile?.phone)).slice(-9),
    legalName: safeDecrypt(s.staffProfile?.legalName),
  }));
  for (const v of vendors) {
    const u = v.userId && typeof v.userId === 'object' ? v.userId : null;
    const uid = u?._id ? String(u._id) : String(v.userId || '');
    const vPhones = [u?.phone, ...((u?.addresses || []).map((a) => a?.phone))]
      .map((p) => phoneDigits(p).slice(-9)).filter(Boolean);
    const found = [];
    for (const s of staffInfo) {
      if (s.id === uid) continue; // the account itself is staff: flagged by role
      const reasons = [];
      if (u?.email && s.emailKey === emailKey(u.email)) reasons.push('same email inbox');
      if (s.identityKey && v.identity?.identityKey === s.identityKey) reasons.push('same legal name and date of birth');
      if (s.phone && vPhones.includes(s.phone)) reasons.push('same phone number');
      if (s.legalName && u?.name && sameName(u.name, s.legalName) && !reasons.includes('same legal name and date of birth')) reasons.push('same name');
      if (reasons.length) found.push({ staffId: s.id, staffEmail: s.email, reasons });
    }
    if (found.length) out.set(String(v._id), found);
  }
  return out;
}
