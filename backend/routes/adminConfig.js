import express from 'express';
import { getPlatformConfig } from '../models/platformConfig.js';
import PlatformConfig from '../models/platformConfig.js';
import Vendor from '../models/vendor.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { getFoundingSellerStatus } from '../utils/vendorBalance.js';
import User from '../models/user.js';
import EmailLog from '../models/emailLog.js';
import EmailTemplate, { getEmailTemplate } from '../models/emailTemplate.js';
import { renderMarketingEmail } from '../utils/email.js';

const router = express.Router();
router.use(authMiddleware);
router.use(adminMiddleware);

const TIERS = ['casual', 'refurbished', 'professional', 'enterprise'];

/* ======================================================
   GET /api/admin/config/fees  — read current fee config
====================================================== */
router.get('/fees', async (req, res) => {
  try {
    const cfg = await getPlatformConfig();
    const vendorCountByTier = {};
    for (const tier of TIERS) {
      vendorCountByTier[tier] = await Vendor.countDocuments({ type: tier });
    }
    res.json({ config: cfg, vendorCountByTier });
  } catch (err) {
    console.error('Config GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/fees  — update platform fee config
   Body: { commissionDefault, commissionByTier, reserveRateStandard,
           reserveRateTrusted, reserveTrustedMonths }
====================================================== */
router.put('/fees', async (req, res) => {
  try {
    const {
      commissionDefault,
      commissionByTier = {},
      reserveRateStandard,
      reserveRateTrusted,
      reserveTrustedMonths,
    } = req.body;

    const current = await getPlatformConfig();
    const now = new Date();
    const update = {};

    if (commissionDefault != null) {
      const v = Number(commissionDefault);
      if (isNaN(v) || v < 0 || v > 1) return res.status(400).json({ error: 'Invalid commissionDefault' });
      update.commissionDefault = v;
      if (v !== Number(current.commissionDefault)) update.commissionDefaultSetAt = now;
    }

    for (const tier of TIERS) {
      if (commissionByTier[tier] !== undefined) {
        const raw = commissionByTier[tier];
        let v;
        if (raw === null || raw === '') {
          v = null;
        } else {
          v = Number(raw);
          if (isNaN(v) || v < 0 || v > 1) return res.status(400).json({ error: `Invalid rate for ${tier}` });
        }
        update[`commissionByTier.${tier}`] = v;
        const currentTierRate = current.commissionByTier?.[tier] ?? null;
        if (v !== currentTierRate) update[`commissionByTierSetAt.${tier}`] = now;
      }
    }

    if (reserveRateStandard != null) {
      const v = Number(reserveRateStandard);
      if (isNaN(v) || v < 0 || v > 1) return res.status(400).json({ error: 'Invalid reserveRateStandard' });
      update.reserveRateStandard = v;
      if (v !== Number(current.reserveRateStandard)) update.reserveRateStandardSetAt = now;
    }
    if (reserveRateTrusted != null) {
      const v = Number(reserveRateTrusted);
      if (isNaN(v) || v < 0 || v > 1) return res.status(400).json({ error: 'Invalid reserveRateTrusted' });
      update.reserveRateTrusted = v;
      if (v !== Number(current.reserveRateTrusted)) update.reserveRateTrustedSetAt = now;
    }
    if (reserveTrustedMonths != null) {
      const v = Number(reserveTrustedMonths);
      if (isNaN(v) || v < 0) return res.status(400).json({ error: 'Invalid reserveTrustedMonths' });
      update.reserveTrustedMonths = v;
    }

    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: update },
      { upsert: true, new: true }
    );

    res.json({ ok: true, config: cfg });
  } catch (err) {
    console.error('Config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/vendor/:id/commission
   Body: { commissionOverride }  (null to remove override)
====================================================== */
router.put('/vendor/:id/commission', async (req, res) => {
  try {
    const { id } = req.params;
    const { commissionOverride } = req.body;

    let override = null;
    if (commissionOverride !== null && commissionOverride !== '' && commissionOverride !== undefined) {
      override = Number(commissionOverride);
      if (isNaN(override) || override < 0 || override > 1) {
        return res.status(400).json({ error: 'Invalid commissionOverride (must be 0–1)' });
      }
    }

    const vendor = await Vendor.findByIdAndUpdate(
      id,
      { $set: {
        commissionOverride: override,
        commissionOverrideSetAt: override != null ? new Date() : null,
      }},
      { new: true }
    ).select('storeName storeSlug type commissionOverride commissionOverrideSetAt');

    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    res.json({ ok: true, vendor });
  } catch (err) {
    console.error('Vendor commission PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/vendors  — list all vendors with their rates
====================================================== */
router.get('/vendors', async (req, res) => {
  try {
    const [vendors, cfg] = await Promise.all([
      Vendor.find({}).select('storeName storeSlug type status commissionOverride foundingSeller').lean(),
      getPlatformConfig(),
    ]);

    // Only enrolled Founding Sellers need their real status — cheap in
    // practice since there are at most the sum of all tier caps of them.
    const foundingVendors = vendors.filter(v => v.foundingSeller?.enrolled);
    const statuses = await Promise.all(
      foundingVendors.map(v => getFoundingSellerStatus(v))
    );
    const statusById = {};
    foundingVendors.forEach((v, i) => { statusById[String(v._id)] = statuses[i]; });

    const rows = vendors.map(v => {
      const tierRate = cfg.commissionByTier?.[v.type];
      const normalEffective = v.commissionOverride != null
        ? v.commissionOverride
        : tierRate != null
          ? tierRate
          : cfg.commissionDefault;
      const founding = statusById[String(v._id)] || null;
      // While a Founding Seller's free window is still active, what they're
      // actually being charged right now is their own snapshotted founding
      // rate — showing the normal tier rate here would misrepresent it.
      const effective = founding?.active ? founding.rate : normalEffective;
      return {
        _id:                v._id,
        storeName:          v.storeName,
        storeSlug:          v.storeSlug,
        type:               v.type || 'casual',
        status:             v.status,
        commissionOverride: v.commissionOverride,
        effectiveRate:      effective,
        normalEffectiveRate: normalEffective,
        foundingSeller: founding
          ? {
              enrolled:       true,
              active:         founding.active,
              joinedAt:       v.foundingSeller.joinedAt,
              freeSalesLimit: founding.limit,
              freeSalesUsed:  founding.used,
              freeSalesRemaining: founding.remaining,
              rate:           founding.rate,
            }
          : null,
      };
    });

    res.json({ vendors: rows });
  } catch (err) {
    console.error('Config vendors GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// The stored `claimedByTier` counter is only atomically incremented at
// signup (see routes/vendor.js) — it's accurate for every vendor enrolled
// AFTER the per-tier cap feature shipped, but vendors who became Founding
// Sellers before that (back when there was only a single shared overall
// counter) were never counted into it. Recomputing from real Vendor data
// is the authoritative source of truth; this also self-heals the stored
// counter by writing the real count back, so future reads/signups don't
// need to recompute it again until another such gap appears.
async function recomputeClaimedByTier() {
  const counts = {};
  for (const tier of TIERS) {
    counts[tier] = await Vendor.countDocuments({ type: tier, 'foundingSeller.enrolled': true });
  }
  const update = {};
  for (const tier of TIERS) update[`foundingSeller.claimedByTier.${tier}`] = counts[tier];
  await PlatformConfig.findOneAndUpdate({ _key: 'global' }, { $set: update }, { upsert: true });
  return counts;
}

/* ======================================================
   GET /api/admin/config/founding-seller
====================================================== */
router.get('/founding-seller', async (_req, res) => {
  try {
    const claimedByTier = await recomputeClaimedByTier();
    const cfg = await getPlatformConfig();
    res.json({ foundingSeller: { ...cfg.foundingSeller, claimedByTier } });
  } catch (err) {
    console.error('Founding seller config GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/founding-seller
   Body: { rate, freeSalesByTier: { casual, refurbished, professional, enterprise },
           capByTier: { casual, refurbished, professional, enterprise } }

   The overall seller cap is NOT a separate settable field — it's always
   the sum of the 4 tier caps (computed on read, see GET above and
   /admin/config/vendors' founding-seller summary). This is deliberate:
   keeping one independently-editable "overall" number alongside 4 tier
   numbers invited exactly the kind of drift/discrepancy a single
   computed total can't have. Each tier's cap is a hard, exclusive
   allocation — tiers never compete with each other for a shared pool.

   Note: `claimedByTier` is never settable here — it's an atomic counter
   only ever incremented at vendor signup. `capByTier` and `rate` are
   snapshotted onto each vendor at signup, so changing either here (e.g.
   raising a tier's cap or lowering the discount for a "wave 2") only
   affects new signups from that point on — already-enrolled sellers keep
   whatever they joined under.
====================================================== */
router.put('/founding-seller', async (req, res) => {
  try {
    const { rate, freeSalesByTier = {}, capByTier = {} } = req.body;
    const update = {};

    if (rate != null) {
      const v = Number(rate);
      if (isNaN(v) || v < 0 || v > 1) return res.status(400).json({ error: 'Invalid rate' });
      update['foundingSeller.rate'] = v;
    }

    for (const tier of TIERS) {
      if (freeSalesByTier[tier] !== undefined) {
        const v = Number(freeSalesByTier[tier]);
        if (isNaN(v) || v < 0) return res.status(400).json({ error: `Invalid free-sales limit for ${tier}` });
        update[`foundingSeller.freeSalesByTier.${tier}`] = v;
      }
    }

    // A tier's cap can never be set below how many sellers of that tier are
    // already enrolled. Checked against a fresh count of real enrolled
    // Vendor documents, not the stored claimedByTier counter — that
    // counter only reflects signups since the per-tier feature shipped, so
    // trusting it here would silently let someone shrink a tier below
    // sellers who enrolled before this feature existed.
    const realClaimed = await recomputeClaimedByTier();
    for (const tier of TIERS) {
      if (capByTier[tier] === undefined) continue;
      if (capByTier[tier] === null) {
        update[`foundingSeller.capByTier.${tier}`] = null;
        continue;
      }
      const v = Number(capByTier[tier]);
      if (isNaN(v) || v < 0) return res.status(400).json({ error: `Invalid seller cap for ${tier}` });
      const claimedSoFar = realClaimed[tier] ?? 0;
      if (v < claimedSoFar) {
        return res.status(400).json({
          error: `Cannot set ${tier} cap to ${v} — ${claimedSoFar} ${tier} seller(s) already claimed a Founding Seller spot.`,
        });
      }
      update[`foundingSeller.capByTier.${tier}`] = v;
    }

    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: update },
      { upsert: true, new: true }
    );

    res.json({ ok: true, foundingSeller: cfg.foundingSeller });
  } catch (err) {
    console.error('Founding seller config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/marketing-emails
====================================================== */
router.get('/marketing-emails', async (_req, res) => {
  try {
    const cfg = await getPlatformConfig();
    res.json({ marketingEmails: cfg.marketingEmails });
  } catch (err) {
    console.error('Marketing emails config GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/marketing-emails
   Body: { sellerInviteEnabled, sellerInviteDelayDays, sellerInviteCountry }
   sellerInviteCountry: '' clears the restriction (all countries).
====================================================== */
router.put('/marketing-emails', async (req, res) => {
  try {
    const { sellerInviteEnabled, sellerInviteDelayDays, sellerInviteCountry } = req.body;
    const update = {};

    if (sellerInviteEnabled !== undefined) {
      update['marketingEmails.sellerInviteEnabled'] = !!sellerInviteEnabled;
    }
    if (sellerInviteDelayDays !== undefined) {
      const v = Number(sellerInviteDelayDays);
      if (isNaN(v) || v < 0) return res.status(400).json({ error: 'Invalid sellerInviteDelayDays' });
      update['marketingEmails.sellerInviteDelayDays'] = v;
    }
    if (sellerInviteCountry !== undefined) {
      update['marketingEmails.sellerInviteCountry'] = String(sellerInviteCountry).trim().toUpperCase();
    }

    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: update },
      { upsert: true, new: true }
    );

    res.json({ ok: true, marketingEmails: cfg.marketingEmails });
  } catch (err) {
    console.error('Marketing emails config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/marketing-emails/stats
====================================================== */
router.get('/marketing-emails/stats', async (_req, res) => {
  try {
    const cfg = await getPlatformConfig();
    const { sellerInviteDelayDays, sellerInviteCountry } = cfg.marketingEmails;
    const cutoff = new Date(Date.now() - sellerInviteDelayDays * 24 * 60 * 60 * 1000);
    const countryFilter = sellerInviteCountry ? { country: sellerInviteCountry } : {};

    const [totalUsers, eligibleCountryUsers, invited, pending, totalWelcomeSent, totalInviteSent] = await Promise.all([
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ role: 'user', ...countryFilter }),
      User.countDocuments({ role: 'user', sellerInviteEmailSentAt: { $ne: null }, ...countryFilter }),
      User.countDocuments({ role: 'user', sellerInviteEmailSentAt: null, active: true, banned: { $ne: true }, createdAt: { $lte: cutoff }, ...countryFilter }),
      EmailLog.countDocuments({ type: 'welcome' }),
      EmailLog.countDocuments({ type: 'seller_invite' }),
    ]);

    res.json({ totalUsers, eligibleCountryUsers, invited, pending, totalWelcomeSent, totalInviteSent });
  } catch (err) {
    console.error('Marketing emails stats error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/marketing-emails/log
   Recent sends, newest first. ?limit= (default 100, max 500)
====================================================== */
router.get('/marketing-emails/log', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const logs = await EmailLog.find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('type to userName createdAt')
      .lean();
    res.json({ logs });
  } catch (err) {
    console.error('Marketing emails log error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

const TEMPLATE_KEYS = ['welcome', 'seller_invite'];

/* ======================================================
   GET /api/admin/config/email-templates
   Returns both editable templates.
====================================================== */
router.get('/email-templates', async (_req, res) => {
  try {
    const templates = {};
    for (const key of TEMPLATE_KEYS) {
      templates[key] = await getEmailTemplate(key);
    }
    res.json({ templates });
  } catch (err) {
    console.error('Email templates GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/email-templates/:key
   Body: { subject, heading, body, ctaText, ctaUrl }
====================================================== */
router.put('/email-templates/:key', async (req, res) => {
  try {
    const { key } = req.params;
    if (!TEMPLATE_KEYS.includes(key)) return res.status(400).json({ error: 'Unknown template' });

    const { subject, heading, body, ctaText, ctaUrl } = req.body;
    if (!subject?.trim() || !heading?.trim() || !body?.trim()) {
      return res.status(400).json({ error: 'Subject, heading and body are required' });
    }

    const tpl = await EmailTemplate.findOneAndUpdate(
      { key },
      { $set: { subject: subject.trim(), heading: heading.trim(), body: body.trim(), ctaText: (ctaText || '').trim(), ctaUrl: (ctaUrl || '').trim() } },
      { upsert: true, new: true }
    );

    res.json({ ok: true, template: tpl });
  } catch (err) {
    console.error('Email template PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/email-templates/:key/preview
   Renders the current (unsaved-safe — pass body in query? no, just
   renders the SAVED template) template with a sample name, for admin
   to sanity-check formatting before/after saving.
====================================================== */
router.post('/email-templates/:key/preview', async (req, res) => {
  try {
    const { key } = req.params;
    if (!TEMPLATE_KEYS.includes(key)) return res.status(400).json({ error: 'Unknown template' });
    const { subject, heading, body, ctaText, ctaUrl } = req.body;
    const html = renderMarketingEmail(
      { subject, heading, body, ctaText, ctaUrl },
      { name: 'Sample Name', ctaColor: key === 'welcome' ? '#0b6b6a' : '#f28c28' }
    );
    res.json({ subject, html });
  } catch (err) {
    console.error('Email template preview error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/reviews
====================================================== */
router.get('/reviews', async (_req, res) => {
  try {
    const cfg = await getPlatformConfig();
    res.json({
      reviewsEnabled:  cfg.reviewsEnabled ?? false,
      reviewsMinCount: cfg.reviewsMinCount ?? 3,
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/reviews
   Body: { reviewsEnabled, reviewsMinCount }
====================================================== */
router.put('/reviews', async (req, res) => {
  try {
    const { reviewsEnabled, reviewsMinCount } = req.body;
    const update = {};

    if (reviewsEnabled !== undefined) update.reviewsEnabled = Boolean(reviewsEnabled);

    if (reviewsMinCount !== undefined) {
      const v = Number(reviewsMinCount);
      if (isNaN(v) || v < 1) return res.status(400).json({ error: 'reviewsMinCount must be >= 1' });
      update.reviewsMinCount = v;
    }

    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: update },
      { upsert: true, new: true }
    );

    res.json({ ok: true, reviewsEnabled: cfg.reviewsEnabled, reviewsMinCount: cfg.reviewsMinCount });
  } catch (err) {
    console.error('Reviews config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/eu-selling
====================================================== */
router.get('/eu-selling', async (_req, res) => {
  try {
    const cfg = await getPlatformConfig();
    res.json({ euSellingEnabled: cfg.euSellingEnabled ?? false });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/eu-selling
   Body: { euSellingEnabled }
====================================================== */
router.put('/eu-selling', async (req, res) => {
  try {
    const { euSellingEnabled } = req.body;
    if (euSellingEnabled === undefined) {
      return res.status(400).json({ error: 'euSellingEnabled is required' });
    }
    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: { euSellingEnabled: Boolean(euSellingEnabled) } },
      { upsert: true, new: true }
    );
    res.json({ ok: true, euSellingEnabled: cfg.euSellingEnabled });
  } catch (err) {
    console.error('EU selling config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /api/admin/config/us-selling
====================================================== */
router.get('/us-selling', async (_req, res) => {
  try {
    const cfg = await getPlatformConfig();
    res.json({ usSellingEnabled: cfg.usSellingEnabled ?? false });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PUT /api/admin/config/us-selling
   Body: { usSellingEnabled }
====================================================== */
router.put('/us-selling', async (req, res) => {
  try {
    const { usSellingEnabled } = req.body;
    if (usSellingEnabled === undefined) {
      return res.status(400).json({ error: 'usSellingEnabled is required' });
    }
    const cfg = await PlatformConfig.findOneAndUpdate(
      { _key: 'global' },
      { $set: { usSellingEnabled: Boolean(usSellingEnabled) } },
      { upsert: true, new: true }
    );
    res.json({ ok: true, usSellingEnabled: cfg.usSellingEnabled });
  } catch (err) {
    console.error('US selling config PUT error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   SUBCATEGORY SUGGESTIONS — pending proposals from the AI category
   matcher (aiCategoryMatch.js) for a product it couldn't place in any
   existing subcategory. Never auto-applied; approving here only marks
   the status. Actually adding an approved subcategory to the taxonomy
   is a separate, deliberate multi-file change (backend JSON + both
   frontend environments' dropdown data) — not automated on purpose,
   since a bad add here would fragment the taxonomy everything else
   (filters, search, tag suggestions) depends on.
====================================================== */
router.get('/subcategory-suggestions', async (req, res) => {
  try {
    const SubcategorySuggestion = (await import('../models/subcategorySuggestion.js')).default;
    const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
    const query = { status };
    if (['category', 'subcategory'].includes(req.query.level)) query.level = req.query.level;
    const suggestions = await SubcategorySuggestion.find(query).sort({ updatedAt: -1 }).lean();
    res.json({ suggestions });
  } catch (err) {
    console.error('Subcategory suggestions GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/subcategory-suggestions/:id', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'status must be approved or rejected' });
    }
    const SubcategorySuggestion = (await import('../models/subcategorySuggestion.js')).default;
    const updated = await SubcategorySuggestion.findByIdAndUpdate(
      req.params.id,
      { status, reviewedAt: new Date() },
      { new: true }
    );
    if (!updated) return res.status(404).json({ error: 'Suggestion not found' });
    res.json({ ok: true, suggestion: updated });
  } catch (err) {
    console.error('Subcategory suggestions PATCH error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
