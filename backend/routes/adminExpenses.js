import express from 'express';
import mongoose from 'mongoose';
import PlatformExpense from '../models/platformExpense.js';
import Order from '../models/order.js';
import Vendor from '../models/vendor.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { startOfWeek } from '../utils/vendorOrderMetrics.js';

const router = express.Router();
router.use(authMiddleware);
router.use(adminMiddleware);

const TYPES = ['goodwill_refund', 'stripe_refund_fee_loss', 'dispute_fee', 'other'];

function periodStart(period) {
  const now = new Date();
  switch (period) {
    case 'today':   return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    case 'week':     return startOfWeek(now);
    case 'month':    return new Date(now.getFullYear(), now.getMonth(), 1);
    case 'quarter':  return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
    case 'year':     return new Date(now.getFullYear(), 0, 1);
    default:         return null; // all time
  }
}

/* ======================================================
   GET /api/admin/expenses  — list + totals
   Query: period (today|week|month|quarter|year|undefined=all time), type
====================================================== */
router.get('/', async (req, res) => {
  try {
    const { period, type } = req.query;
    const start = periodStart(period);

    const match = {};
    if (start) match.occurredAt = { $gte: start };
    if (type && TYPES.includes(type)) match.type = type;

    const [entries, totalsByType] = await Promise.all([
      PlatformExpense.find(match)
        .sort({ occurredAt: -1 })
        .limit(200)
        .populate('orderId', 'shortId')
        .populate('vendorId', 'storeName')
        .populate('recordedBy', 'email')
        .lean(),
      PlatformExpense.aggregate([
        { $match: match },
        { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
    ]);

    const totals = { goodwill_refund: 0, stripe_refund_fee_loss: 0, dispute_fee: 0, other: 0 };
    const counts  = { goodwill_refund: 0, stripe_refund_fee_loss: 0, dispute_fee: 0, other: 0 };
    for (const row of totalsByType) {
      totals[row._id] = Math.round(row.total * 100) / 100;
      counts[row._id] = row.count;
    }
    const grandTotal = Math.round(Object.values(totals).reduce((s, v) => s + v, 0) * 100) / 100;

    res.json({
      entries: entries.map(e => ({
        _id: e._id,
        type: e.type,
        amount: e.amount,
        occurredAt: e.occurredAt,
        note: e.note,
        orderId: e.orderId?._id || null,
        orderShortId: e.orderId?.shortId || null,
        vendorId: e.vendorId?._id || null,
        vendorName: e.vendorId?.storeName || null,
        recordedByEmail: e.recordedBy?.email || null,
      })),
      totals,
      counts,
      grandTotal,
    });
  } catch (err) {
    console.error('GET /admin/expenses error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   POST /api/admin/expenses  — manually log an ad-hoc cost
   Body: { amount, note, orderId?, vendorId? }  — always type 'other';
   the three system-tracked types are only ever written automatically
   at the moment the real cost happens, never by hand.
====================================================== */
router.post('/', async (req, res) => {
  try {
    const { amount, note, orderId, vendorId } = req.body;
    const numAmount = Number(amount);
    if (!(numAmount > 0)) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }
    if (!note || !String(note).trim()) {
      return res.status(400).json({ error: 'A note describing the cost is required' });
    }
    if (orderId && !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: 'Invalid orderId' });
    }
    if (vendorId && !mongoose.Types.ObjectId.isValid(vendorId)) {
      return res.status(400).json({ error: 'Invalid vendorId' });
    }

    const entry = await PlatformExpense.create({
      type: 'other',
      amount: numAmount,
      note: String(note).trim(),
      orderId: orderId || undefined,
      vendorId: vendorId || undefined,
      recordedBy: req.user._id,
      occurredAt: new Date(),
    });

    res.json({ entry });
  } catch (err) {
    console.error('POST /admin/expenses error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
