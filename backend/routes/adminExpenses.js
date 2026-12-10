import express from 'express';
import mongoose from 'mongoose';
import PlatformExpense from '../models/platformExpense.js';
import Order from '../models/order.js';
import Vendor from '../models/vendor.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { startOfWeek } from '../utils/vendorOrderMetrics.js';
import { recordStripeFeeLossOnce, recordGoodwillExpense, recordDisputeFeeOnce } from '../utils/platformExpense.js';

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

/* ======================================================
   POST /api/admin/expenses/backfill  — one-off historical sweep
   Walks every order that predates this ledger and writes the same three
   auto-tracked entry types the live code paths write going forward —
   reuses the exact same helpers (and their dedup guards), so running this
   more than once, or alongside live traffic, never double-counts. Safe to
   re-run any time (e.g. after an older order's data gets corrected).
====================================================== */
router.post('/backfill', async (req, res) => {
  try {
    let stripeFeeChecked = 0;
    let goodwillChecked = 0;
    let disputeChecked = 0;
    const before = await PlatformExpense.countDocuments({});

    // 1. Stripe fee lost on any order that was ever refunded/cancelled in
    // any way — same signal set used throughout vendorBalance.js/adminVendors.js.
    const refundedOrders = await Order.find({
      $or: [
        { paymentStatus: { $in: ['refunded', 'partially_refunded', 'refund_scheduled', 'refund_processing'] } },
        { 'items.status': 'Cancelled' },
        { 'items.refundedQuantity': { $gt: 0 } },
        { 'items.refundedAmount': { $gt: 0 } },
        { 'items.returnQuantity': { $gt: 0 } },
      ],
    }).select('total stripeFeeAmount refundedAt updatedAt createdAt items.refundedAt items.refundedAmount items.refundedQuantity items.status items.price items.quantity');

    for (const order of refundedOrders) {
      // Prefer the order's own refund timestamp; fall back to the latest
      // item-level refund, then to whenever the order doc was last touched —
      // anything beats "today", which is what every entry got before this.
      const itemRefundDates = (order.items || [])
        .map(i => i.refundedAt)
        .filter(Boolean)
        .map(d => new Date(d).getTime());
      const occurredAt = order.refundedAt
        || (itemRefundDates.length ? new Date(Math.max(...itemRefundDates)) : null)
        || order.updatedAt
        || order.createdAt;

      await recordStripeFeeLossOnce(order, occurredAt);
      stripeFeeChecked++;
    }

    // 2. Every platform-paid goodwill refund already processed historically.
    const goodwillOrders = await Order.find({
      'items.goodwillRefund': true,
      'items.goodwillPaidBy': 'platform',
      'items.refundedAmount': { $gt: 0 },
    }).select('items createdAt');

    for (const order of goodwillOrders) {
      for (const item of order.items) {
        if (item.goodwillRefund && item.goodwillPaidBy === 'platform' && Number(item.refundedAmount) > 0) {
          await recordGoodwillExpense({
            orderId: order._id,
            vendorId: item.vendorId,
            itemId: item._id,
            amount: Number(item.refundedAmount),
            note: `Goodwill refund for "${item.name}" (backfilled)`,
            occurredAt: item.refundedAt || order.createdAt,
          });
          goodwillChecked++;
        }
      }
    }

    // 3. Every dispute Stripe has ever opened on this account.
    const disputeOrders = await Order.find({ 'disputes.0': { $exists: true } }).select('disputes createdAt');
    for (const order of disputeOrders) {
      for (const dispute of order.disputes) {
        await recordDisputeFeeOnce({
          orderId: order._id,
          stripeDisputeId: dispute.stripeDisputeId,
          amount: dispute.stripeFee ?? 15,
          occurredAt: dispute.createdAt || order.createdAt,
        });
        disputeChecked++;
      }
    }

    const after = await PlatformExpense.countDocuments({});

    res.json({
      created: after - before,
      checked: { stripeFeeChecked, goodwillChecked, disputeChecked },
    });
  } catch (err) {
    console.error('POST /admin/expenses/backfill error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
