import PlatformExpense from '../models/platformExpense.js';
import { STRIPE_PCT, STRIPE_FIXED } from './vendorBalance.js';

// How much of this order's value has actually been returned to the buyer via
// a real Stripe refund so far (not a pending/requested return that hasn't
// moved money yet). Mirrors the same per-item convention vendorOrderMetrics.js
// already uses for "money that's actually gone back out" (Cancelled items
// count as fully refunded; otherwise prefer the recorded refundedAmount, with
// a price*qty fallback for older orders from before refundedAmount was always
// populated), minus the anticipatory returnQuantity branch that convention
// also includes — that one is a revenue-recognition estimate for not-yet-
// refunded pending returns, which would overstate an ALREADY-lost Stripe fee.
function actualRefundedTotal(order) {
  return (order.items || []).reduce((sum, item) => {
    const price = Number(item.price || 0);
    if (item.status === 'Cancelled') {
      return sum + price * Number(item.quantity || 0);
    }
    if (Number(item.refundedQuantity) > 0) {
      return sum + (Number(item.refundedAmount) || price * Number(item.refundedQuantity));
    }
    return sum;
  }, 0);
}

// Stripe never returns its own processing fee when we refund a buyer, no
// matter how the refund happened (full-order worker, per-item cancel/return,
// goodwill, or a manual admin refund) — so this is called from every one of
// those code paths, each one AFTER it has updated item.refundedAmount/
// refundedQuantity/status for whatever it just refunded (recomputing from
// stale item state would under-count). The fee itself was only ever charged
// once on the full original charge and is never partially refunded by
// Stripe — but a single-item refund inside a larger multi-vendor order only
// returns a slice of that order's value, so only that same slice of the fee
// is actually "lost" to this refund; the rest is still business-as-usual
// cost on the items that stayed sold. This is recomputed fresh (not
// incremented) from the order's CURRENT total refunded state on every call,
// via an upsert on orderId, so repeated partial refunds on the same order
// converge on the right cumulative figure instead of multiplying it, and
// re-running the historical backfill corrects a previously-wrong amount or
// occurredAt instead of silently leaving it stale.
// occurredAt defaults to now (the normal live-refund case) — the historical
// backfill passes the order's own refundedAt instead, so a past refund
// doesn't get logged as having happened today.
export async function recordStripeFeeLossOnce(order, occurredAt = new Date()) {
  try {
    const orderId = order._id;
    const orderTotal = Number(order.total || 0);
    const fullFee = Number(order.stripeFeeAmount) > 0
      ? Number(order.stripeFeeAmount)
      : Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
    if (fullFee <= 0) return;

    const refundedSoFar = actualRefundedTotal(order);
    const proration = orderTotal > 0 ? Math.min(refundedSoFar / orderTotal, 1) : 1;
    const amount = Number((fullFee * proration).toFixed(2));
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
