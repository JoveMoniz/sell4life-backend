import mongoose from 'mongoose';

// A permanent, append-only record of real money the platform absorbs rather
// than the buyer or vendor — Stripe's non-refundable processing fee on a
// refunded/cancelled order, platform-paid goodwill refunds, Stripe's fixed
// dispute fee, and any ad-hoc write-off an admin logs by hand. Unlike the
// admin Financials page (which recomputes totals live from Order documents
// every request), this is written once, at the moment each cost happens, so
// it survives future changes to that recompute logic and gives a browsable
// history — not a replacement for Financials, a complement to it.
const platformExpenseSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['goodwill_refund', 'stripe_refund_fee_loss', 'dispute_fee', 'other'],
    required: true,
    index: true,
  },
  amount:   { type: Number, required: true }, // always GBP
  orderId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', index: true },
  // Dedup key for entries not safely unique by orderId alone, e.g. a Stripe
  // dispute ID — lets an at-least-once webhook/worker retry skip re-writing
  // the same real-world cost event twice.
  externalId: { type: String, index: true },
  note: String,
  // Null for system-written entries (goodwill/refund-fee/dispute) — only
  // set for the manual 'other' category an admin enters by hand.
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  occurredAt: { type: Date, default: Date.now },
}, { timestamps: true });

platformExpenseSchema.index({ type: 1, orderId: 1 });

export default mongoose.model('PlatformExpense', platformExpenseSchema);
