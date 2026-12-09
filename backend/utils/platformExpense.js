import PlatformExpense from '../models/platformExpense.js';
import { STRIPE_PCT, STRIPE_FIXED } from './vendorBalance.js';

// Stripe never returns its own processing fee when we refund a buyer, no
// matter how the refund happened (full-order worker, per-item cancel/return,
// goodwill, or a manual admin refund) — so this is called from every one of
// those code paths. Guarded to write at most once per order: multiple
// partial refunds on the same order must not multiply this figure, since the
// fee was only ever paid once, on the original charge.
export async function recordStripeFeeLossOnce(order) {
  try {
    const orderId = order._id;
    const existing = await PlatformExpense.findOne({ type: 'stripe_refund_fee_loss', orderId });
    if (existing) return;

    const orderTotal = Number(order.total || 0);
    const amount = Number(order.stripeFeeAmount) > 0
      ? Number(order.stripeFeeAmount)
      : Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
    if (amount <= 0) return;

    await PlatformExpense.create({
      type: 'stripe_refund_fee_loss',
      amount,
      orderId,
      occurredAt: new Date(),
      note: 'Stripe processing fee not recovered on refund/cancellation',
    });
  } catch (err) {
    // Never let bookkeeping break a real refund — log and move on.
    console.error('PlatformExpense recordStripeFeeLossOnce error:', err.message);
  }
}

// One row per platform-paid goodwill refund (vendor-paid goodwill is not a
// platform cost, so callers must only invoke this for goodwillPaidBy==='platform').
// Dedup by the order item's own subdocument _id — a stable per-item key that
// lets the one-off historical backfill call this safely more than once.
export async function recordGoodwillExpense({ orderId, vendorId, itemId, amount, note }) {
  try {
    if (!(amount > 0)) return;
    if (itemId) {
      const existing = await PlatformExpense.findOne({ type: 'goodwill_refund', externalId: String(itemId) });
      if (existing) return;
    }

    await PlatformExpense.create({
      type: 'goodwill_refund',
      amount,
      orderId,
      vendorId,
      externalId: itemId ? String(itemId) : undefined,
      occurredAt: new Date(),
      note,
    });
  } catch (err) {
    console.error('PlatformExpense recordGoodwillExpense error:', err.message);
  }
}

// Stripe charges this fee the moment a dispute is opened, win or lose —
// dedup by Stripe's own dispute ID since a webhook can retry/redeliver.
export async function recordDisputeFeeOnce({ orderId, stripeDisputeId, amount }) {
  try {
    if (!(amount > 0)) return;
    const existing = await PlatformExpense.findOne({ type: 'dispute_fee', externalId: stripeDisputeId });
    if (existing) return;

    await PlatformExpense.create({
      type: 'dispute_fee',
      amount,
      orderId,
      externalId: stripeDisputeId,
      occurredAt: new Date(),
      note: 'Stripe dispute fee — charged regardless of outcome',
    });
  } catch (err) {
    console.error('PlatformExpense recordDisputeFeeOnce error:', err.message);
  }
}
