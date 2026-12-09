import PlatformExpense from '../models/platformExpense.js';
import { STRIPE_PCT, STRIPE_FIXED } from './vendorBalance.js';

// Stripe never returns its own processing fee when we refund a buyer, no
// matter how the refund happened (full-order worker, per-item cancel/return,
// goodwill, or a manual admin refund) — so this is called from every one of
// those code paths. Upserted on orderId: multiple partial refunds on the
// same order must not multiply this figure (the fee was only ever paid
// once), and re-running the historical backfill corrects a previously-wrong
// occurredAt instead of silently leaving it stale.
// occurredAt defaults to now (the normal live-refund case) — the historical
// backfill passes the order's own refundedAt instead, so a past refund
// doesn't get logged as having happened today.
export async function recordStripeFeeLossOnce(order, occurredAt = new Date()) {
  try {
    const orderId = order._id;
    const orderTotal = Number(order.total || 0);
    const amount = Number(order.stripeFeeAmount) > 0
      ? Number(order.stripeFeeAmount)
      : Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
    if (amount <= 0) return;

    await PlatformExpense.findOneAndUpdate(
      { type: 'stripe_refund_fee_loss', orderId },
      {
        $set: {
          amount,
          occurredAt,
          note: 'Stripe processing fee not recovered on refund/cancellation',
        },
      },
      { upsert: true }
    );
  } catch (err) {
    // Never let bookkeeping break a real refund — log and move on.
    console.error('PlatformExpense recordStripeFeeLossOnce error:', err.message);
  }
}

// One row per platform-paid goodwill refund (vendor-paid goodwill is not a
// platform cost, so callers must only invoke this for goodwillPaidBy==='platform').
// Dedup/upsert by the order item's own subdocument _id — a stable per-item
// key that lets the historical backfill both skip true duplicates and
// correct a previously-wrong occurredAt on re-run.
export async function recordGoodwillExpense({ orderId, vendorId, itemId, amount, note, occurredAt = new Date() }) {
  try {
    if (!(amount > 0)) return;

    if (itemId) {
      await PlatformExpense.findOneAndUpdate(
        { type: 'goodwill_refund', externalId: String(itemId) },
        { $set: { amount, orderId, vendorId, note, occurredAt } },
        { upsert: true }
      );
      return;
    }

    await PlatformExpense.create({
      type: 'goodwill_refund',
      amount,
      orderId,
      vendorId,
      occurredAt,
      note,
    });
  } catch (err) {
    console.error('PlatformExpense recordGoodwillExpense error:', err.message);
  }
}

// Stripe charges this fee the moment a dispute is opened, win or lose —
// dedup/upsert by Stripe's own dispute ID since a webhook can retry/
// redeliver, and so a backfill re-run can correct a stale occurredAt.
export async function recordDisputeFeeOnce({ orderId, stripeDisputeId, amount, occurredAt = new Date() }) {
  try {
    if (!(amount > 0)) return;

    await PlatformExpense.findOneAndUpdate(
      { type: 'dispute_fee', externalId: stripeDisputeId },
      {
        $set: {
          amount,
          orderId,
          occurredAt,
          note: 'Stripe dispute fee — charged regardless of outcome',
        },
      },
      { upsert: true }
    );
  } catch (err) {
    console.error('PlatformExpense recordDisputeFeeOnce error:', err.message);
  }
}
