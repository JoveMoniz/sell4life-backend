/* ======================================================
   ADMIN ACTIVITY — exact detail for a log entry
   Works out, from the request path, WHAT was acted on (order number
   and item, seller, user, listing, payout) and copies a few safe
   fields from the request (level, status, reason, amount…), so the
   Team page can say e.g. "Suspended a seller · Bigstore · reason: …".
   A route can also set req.auditDetail to a ready-made sentence
   (the Team routes do, to record "from X to Y").
   Never throws: a failed lookup just leaves the detail out.
====================================================== */

import mongoose from 'mongoose';

const isId = (s) => mongoose.Types.ObjectId.isValid(s) && String(s).length === 24;
const model = (name) => mongoose.models[name];

// Request fields worth recording — short, non-personal, explain the action.
const SAFE_FIELDS = ['level', 'status', 'reason', 'amount', 'quantity', 'qty', 'refundType', 'type', 'note', 'reference', 'refurbishedBadge'];

function pickFields(body) {
  if (!body || typeof body !== 'object') return undefined;
  const out = {};
  for (const k of SAFE_FIELDS) {
    const v = body[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object') continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

async function describeTarget(path) {
  let m;
  // Orders: /admin/orders/:id[/items/:itemId]
  if ((m = path.match(/^\/admin\/orders\/([^/]+)(?:\/items\/([^/]+))?/)) && isId(m[1])) {
    const o = await model('Order')?.findById(m[1]).select('shortId items._id items.name').lean();
    if (!o) return null;
    let t = `Order ${o.shortId || m[1]}`;
    if (m[2]) {
      const it = (o.items || []).find((i) => String(i._id) === m[2]);
      if (it?.name) t += ` · ${String(it.name).slice(0, 80)}`;
    }
    return t;
  }
  // Payouts: /admin/vendors/payouts/:id
  if ((m = path.match(/^\/admin\/vendors\/payouts\/([^/]+)/)) && isId(m[1])) {
    const p = await model('Payout')?.findById(m[1]).select('amount vendorId').populate('vendorId', 'storeName').lean();
    if (!p) return null;
    return `Payout £${Number(p.amount || 0).toFixed(2)} · ${p.vendorId?.storeName || 'seller'}`;
  }
  // Sellers: /admin/vendors/:id/...
  if ((m = path.match(/^\/admin\/vendors\/([^/]+)/)) && isId(m[1])) {
    const v = await model('Vendor')?.findById(m[1]).select('storeName').lean();
    return v ? `Seller ${v.storeName}` : null;
  }
  // Users and team members: /admin/users/:id, /admin/team/:id
  if ((m = path.match(/^\/admin\/(?:users|team)\/([^/]+)/)) && isId(m[1])) {
    const u = await model('User')?.findById(m[1]).select('email').lean();
    return u ? `User ${u.email}` : null;
  }
  // Listings: /products/:id/..., /admin/vendors/products/:id/...
  if ((m = path.match(/^\/(?:admin\/vendors\/)?products\/([^/]+)/)) && isId(m[1])) {
    const p = await model('Product')?.findById(m[1]).select('name').lean();
    return p ? `Listing ${String(p.name).slice(0, 80)}` : null;
  }
  return null;
}

export async function buildAuditDetail(req, path) {
  const out = {};
  try {
    const target = await describeTarget(path);
    if (target) out.target = target;
  } catch { /* leave it out */ }
  const fields = pickFields(req.body);
  if (fields) out.fields = fields;
  if (req.auditDetail) out.detail = String(req.auditDetail).slice(0, 300);
  return out;
}
