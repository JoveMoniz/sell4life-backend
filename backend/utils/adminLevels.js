/* ======================================================
   ADMIN TRUST LEVELS
   Each level includes everything below it:

     support     — see orders, users, sellers, messages; resend emails
     operations  — + cancel items, handle returns, approve / reject /
                   suspend sellers, manage listings, ban users, analytics
     finance     — + refunds, goodwill refunds, payouts, financial pages,
                   expenses, chargebacks, HMRC
     full        — everything: platform settings, fees, data fixes,
                   backfills, and managing the team

   The site owner (OWNER_USER_ID) is always "full". An admin account made
   before levels existed (no adminLevel saved) counts as "full", so nobody
   loses access on the day this ships.

   SECURE BY DEFAULT: any admin endpoint that is not listed in RULES below
   needs "full". A new admin route therefore starts locked to full admins
   until it is deliberately given a lower level here.
====================================================== */

export const ADMIN_LEVELS = ['support', 'operations', 'finance', 'full'];

export const LEVEL_LABELS = {
  support: 'Support',
  operations: 'Operations',
  finance: 'Finance',
  full: 'Full admin',
};

export function levelRank(level) {
  return ADMIN_LEVELS.indexOf(level);
}

export function isOwnerUser(user) {
  const ownerId = process.env.OWNER_USER_ID;
  return Boolean(ownerId) && Boolean(user) && String(user._id) === String(ownerId);
}

/** The level an admin actually has, or null for a non-admin. */
export function effectiveAdminLevel(user) {
  if (!user) return null;
  if (isOwnerUser(user)) return 'full';
  if (String(user.role).toLowerCase() !== 'admin') return null;
  return ADMIN_LEVELS.includes(user.adminLevel) ? user.adminLevel : 'full';
}

export function hasLevel(user, required) {
  const lvl = effectiveAdminLevel(user);
  return lvl != null && levelRank(lvl) >= levelRank(required);
}

/* ------------------------------------------------------
   RULES — [methods, path pattern (after /api), level]
   First match wins. Paths are matched without the query
   string and without a trailing slash.
------------------------------------------------------ */
const ID = '[^/]+';
const r = (methods, pattern, level) => ({ methods, re: new RegExp(`^${pattern}$`), level });

const RULES = [
  /* ---------- ORDERS ---------- */
  r(['GET'], '/admin/orders', 'support'),
  r(['GET'], '/admin/orders/autocomplete', 'support'),
  r(['GET'], `/admin/orders/(?!autocomplete$)${ID}`, 'support'),
  r(['POST'], `/admin/orders/${ID}/(resend-delivered-email|resend-confirmation-email|resend-cancellation-email|resend-refund-email)`, 'support'),
  r(['POST'], `/admin/orders/${ID}/items/${ID}/resend-shipped-notification`, 'support'),
  r(['PATCH'], `/admin/orders/${ID}/items/${ID}/(cancel|retry-cj-cancel|abandon-cj-cancel|approve-return|reject-return|mark-returned|return-issue)`, 'operations'),
  r(['GET'], `/admin/orders/${ID}/items/${ID}/serial/photo/${ID}`, 'support'),
  r(['PATCH'], `/admin/orders/${ID}/status`, 'operations'),
  // Stopping a scheduled refund is the safe direction — operations may do it.
  r(['PATCH'], `/admin/orders/${ID}/cancel-refund`, 'operations'),
  r(['PATCH'], `/admin/orders/${ID}/items/${ID}/(return-refund|goodwill-refund)/cancel`, 'operations'),
  r(['POST'], `/admin/orders/${ID}/items/${ID}/fix-image`, 'operations'),
  r(['POST'], `/admin/orders/${ID}/items/${ID}/(refund|goodwill-refund)`, 'finance'),

  /* ---------- USERS ---------- */
  r(['GET'], '/admin/users', 'support'),
  r(['GET'], `/admin/users/${ID}/orders`, 'support'),
  r(['PATCH'], `/admin/users/${ID}/(ban|unban)`, 'operations'),
  r(['POST'], '/admin/users/send-custom-email', 'operations'),

  /* ---------- SELLERS ---------- */
  r(['GET'], '/admin/vendors', 'support'),
  r(['GET'], '/admin/vendors/counts', 'support'),
  r(['GET'], `/admin/vendors/(?!payouts$|financials$|disputes$|hmrc-report$|hmrc-export$|counts$)${ID}/products`, 'support'),
  r(['GET'], `/admin/vendors/${ID}/performance/(timeseries|top-products)`, 'support'),
  r(['PATCH'], `/admin/vendors/${ID}/(approve|reject|suspend|reactivate|refurbished-badge)`, 'operations'),
  r(['POST'], '/admin/vendors/check-cj-shipping', 'operations'),
  r(['GET'], `/admin/vendors/check-cj-shipping/${ID}/diagnostic`, 'operations'),
  r(['POST'], `/admin/vendors/products/${ID}/(regenerate-slug|set-variant-attribute)`, 'operations'),
  r(['GET'], '/admin/vendors/financials', 'finance'),
  r(['GET'], '/admin/vendors/payouts', 'finance'),
  r(['GET'], '/admin/vendors/payouts/summary', 'finance'),
  r(['PATCH'], `/admin/vendors/payouts/(?!summary$|manual$|run-worker$)${ID}`, 'finance'),
  r(['POST'], `/admin/vendors/payouts/${ID}/resend-email`, 'finance'),
  r(['POST'], '/admin/vendors/payouts/(manual|run-worker)', 'finance'),
  r(['GET'], `/admin/vendors/${ID}/transactions`, 'finance'),
  r(['GET'], '/admin/vendors/disputes', 'finance'),
  r(['POST'], `/admin/vendors/disputes/${ID}/respond`, 'finance'),
  r(['GET'], '/admin/vendors/hmrc-(report|export)', 'finance'),

  /* ---------- LISTINGS ---------- */
  r(['PATCH'], `/products/${ID}/(suspend|reinstate)`, 'operations'),

  /* ---------- MESSAGES ---------- */
  r(['GET'], '/messages/admin/all', 'support'),
  r(['GET'], `/messages/admin/${ID}`, 'support'),

  /* ---------- SETTINGS PAGES THAT OTHER PAGES READ ---------- */
  r(['GET'], '/admin/config/(eu-selling|us-selling)', 'support'),
  r(['GET'], '/admin/config/reviews', 'operations'),
  r(['GET'], '/admin/config/subcategory-suggestions', 'operations'),
  r(['PATCH'], `/admin/config/subcategory-suggestions/${ID}`, 'operations'),

  /* ---------- ANALYTICS / EXPENSES ---------- */
  r(['GET'], '/admin/analytics/[a-z-]+', 'operations'),
  r(['GET', 'POST'], '/admin/expenses', 'finance'),

  /* ---------- TEAM (finer owner checks live in the route) ---------- */
  r(['GET', 'POST'], '/admin/team(/[a-z-]+)?', 'full'),
  r(['PATCH', 'DELETE'], `/admin/team/${ID}`, 'full'),
];

export function normalizeApiPath(originalUrl) {
  let p = String(originalUrl || '').split('?')[0];
  if (p.startsWith('/api/')) p = p.slice(4);
  else if (p === '/api') p = '/';
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** Minimum level for this request; anything unlisted needs "full". */
export function requiredLevelFor(method, originalUrl) {
  const m = String(method || 'GET').toUpperCase();
  const methodForMatch = m === 'HEAD' ? 'GET' : m;
  const p = normalizeApiPath(originalUrl);
  for (const rule of RULES) {
    if (rule.methods.includes(methodForMatch) && rule.re.test(p)) return rule.level;
  }
  return 'full';
}
