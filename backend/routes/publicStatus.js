// ======================================================
// PUBLIC STATUS ENDPOINTS — no auth required
// ======================================================

import express from 'express';
import { getPlatformConfig } from '../models/platformConfig.js';

const router = express.Router();

/* ======================================================
   GET /api/founding-seller-status
   Public "spots remaining" counter for the Founding Seller program —
   shown on the Sell page and at registration.
====================================================== */
router.get('/founding-seller-status', async (req, res) => {
  try {
    const cfg = await getPlatformConfig();
    // "Overall" is just the sum of each tier's own exclusive cap — there is
    // no separate shared pool, so this can never disagree with the 4
    // tier numbers an admin actually set.
    const capByTier = cfg.foundingSeller?.capByTier || {};
    const claimedByTier = cfg.foundingSeller?.claimedByTier || {};
    const cap = Object.values(capByTier).reduce((sum, v) => sum + (v || 0), 0);
    const claimed = Object.values(claimedByTier).reduce((sum, v) => sum + (v || 0), 0);
    const tiers = {};
    for (const t of ['casual', 'refurbished', 'professional', 'enterprise']) {
      const tCap = capByTier[t] || 0;
      const tClaimed = claimedByTier[t] || 0;
      tiers[t] = { cap: tCap, claimed: tClaimed, remaining: Math.max(0, tCap - tClaimed) };
    }
    res.json({ cap, claimed, remaining: Math.max(0, cap - claimed), tiers });
  } catch (err) {
    console.error('founding-seller-status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
