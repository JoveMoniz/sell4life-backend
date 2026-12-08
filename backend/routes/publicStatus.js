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
    res.json({ cap, claimed, remaining: Math.max(0, cap - claimed) });
  } catch (err) {
    console.error('founding-seller-status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
