import Order  from '../models/order.js';
import Vendor from '../models/vendor.js';
import Payout from '../models/payout.js';
import { resolveCommissionRateForOrder, resolveReserveRateAtTime, getFeeConfig } from './feeConfig.js';
import { commissionAfterRefund } from './commission.js';

export const VENDOR_COMMISSION   = 0.08; // kept for external imports; runtime uses resolveCommissionRate
export const HOLD_DAYS         = 30;
export const RESERVE_DAYS      = 90;
export const RESERVE_STANDARD  = 0.10;
export const RESERVE_TRUSTED   = 0.05;
export const TRUSTED_MONTHS    = 6;
export const MIN_PAYOUT        = 20;
export const STRIPE_PCT   = 0.014;
export const STRIPE_FIXED = 0.20;

// Real (or, before the webhook has landed, estimated) Stripe processing cost
// for an order, expressed as a fraction of the order total. Used to floor a
// Founding Seller's free-sale rate so a 0% promo order never costs the
// platform money outright — see computeVendorBalance below.
export function stripeFeeRateForOrder(order) {
  const orderTotal = Number(order.total || 0);
  if (orderTotal <= 0) return 0;
  const rawFee       = Number(order.stripeFeeAmount || 0);
  const estimatedFee = Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
  const orderFee     = rawFee > 0 ? rawFee : estimatedFee;
  return orderFee / orderTotal;
}

export function resolveReserveRate(vendor, ordersRaw) {
  const approvedAt = vendor.approvedAt ? new Date(vendor.approvedAt).getTime() : Date.now();
  const monthsApproved = (Date.now() - approvedAt) / (30 * 24 * 60 * 60 * 1000);
  if (monthsApproved < TRUSTED_MONTHS) return { rate: RESERVE_STANDARD, trusted: false };

  const cutoff = Date.now() - TRUSTED_MONTHS * 30 * 24 * 60 * 60 * 1000;
  const hasRecentLostDispute = ordersRaw.some(order =>
    (order.disputes || []).some(d =>
      d.status === 'lost' && new Date(d.createdAt || 0).getTime() > cutoff
    )
  );
  return hasRecentLostDispute
    ? { rate: RESERVE_STANDARD, trusted: false }
    : { rate: RESERVE_TRUSTED,  trusted: true  };
}

// Same "isPaid" definition used throughout this file. A standalone helper so
// eligibility for Founding Seller free sales (below) and the admin "used X/Y"
// display both count paid orders identically without duplicating the logic.
function isPaidOrder(order) {
  const ps = (order.paymentStatus || '').toLowerCase();
  return ['paid', 'refunded', 'refund_scheduled', 'partially_refunded'].includes(ps);
}

// Founding Seller status for a vendor — used/limit/remaining, whether the
// free-sale window is still active, and a cutoff timestamp (their Nth paid
// order's createdAt) that determines whether any GIVEN order of theirs
// falls within it. One query, meant to be the single source every vendor-
// facing route (Transactions, Payouts, the margin-panel fee-rate endpoint)
// and computeVendorBalance below call instead of each re-deriving this.
export async function getFoundingSellerStatus(vendor) {
  const limit = vendor?.foundingSeller?.enrolled ? vendor.foundingSeller.freeSalesLimit : null;
  if (limit == null || limit <= 0) {
    return { enrolled: false, active: false, limit: 0, used: 0, remaining: 0, cutoff: null, rate: 0 };
  }
  // Legacy enrollees from before `rate` existed on the schema had an
  // implicit 0% (fully free) — treat a missing value the same way rather
  // than falling back to the platform's CURRENT rate config, which could
  // now be a later, non-zero "wave 2" value they never actually agreed to.
  const rate = vendor.foundingSeller.rate ?? 0;
  const orders = await Order.find({ 'vendorOrders.vendorId': vendor._id })
    .select('paymentStatus createdAt')
    .sort({ createdAt: 1 })
    .lean();
  const paid = orders.filter(isPaidOrder);
  const used = Math.min(paid.length, limit);
  const remaining = Math.max(0, limit - paid.length);
  const cutoff = paid.length ? paid[Math.min(limit, paid.length) - 1].createdAt : null;
  return { enrolled: true, active: remaining > 0, limit, used, remaining, cutoff, rate, joinedAt: vendor.foundingSeller.joinedAt ?? null };
}

// True if an order at this date falls within a vendor's Founding Seller
// free-sale window, per the cutoff from getFoundingSellerStatus above.
export function isWithinFoundingCutoff(orderCreatedAt, cutoff) {
  return !!cutoff && new Date(orderCreatedAt).getTime() <= new Date(cutoff).getTime();
}

export async function computeVendorBalance(vendorId) {
  const [ordersRaw, vendor] = await Promise.all([
    Order.find({ 'vendorOrders.vendorId': vendorId }).sort({ createdAt: 1 }),
    Vendor.findById(vendorId).select('approvedAt type commissionOverride commissionOverrideSetAt foundingSeller').lean(),
  ]);

  const { trusted } = resolveReserveRate(vendor || {}, ordersRaw);
  // Commission for payout math uses current effective rate
  const VENDOR_COMMISSION = await resolveCommissionRateForOrder(vendor || {}, new Date());
  // Platform config needed for per-order reserve rate resolution + display rate
  const cfg = await getFeeConfig();
  const RESERVE_RATE = resolveReserveRateAtTime(vendor || {}, cfg, new Date());

  const now       = Date.now();
  const holdMs    = HOLD_DAYS    * 24 * 60 * 60 * 1000;
  const reserveMs = RESERVE_DAYS * 24 * 60 * 60 * 1000;

  let totalGross              = 0;
  let totalCommissionCleared  = 0; // per-order-rate-aware commission on totalGross — NOT a flat rate applied once at the end, so a Founding Seller's free orders correctly contribute $0 here even when mixed with normal-rate orders in the same cleared balance
  let totalReserved           = 0;
  let totalReservedNet        = 0; // reserved gross minus per-order commission — for reservedBalance
  let totalGrossAllTime       = 0;
  let totalGrossAllPaid       = 0;
  let totalCommissionAllPaid  = 0; // per-order accumulated commission (respects rate-at-time)
  let totalRefunds            = 0;
  let totalRefundsNonCancelled = 0; // excludes cancelled-item refunds — those items already contribute $0 to the gross totals above, so their refund must not be subtracted again
  let totalStripeFees         = 0;
  let totalShippingCleared    = 0;
  let totalShippingAllTime    = 0;
  let nextClearanceMs         = null;
  let nextReserveReleaseMs    = null;
  let totalReserveReleasedNet = 0; // lifetime sum of reserve that has already been released into pendingBalance
  let totalClearingNet        = 0; // delivered, still inside the 30-day hold (HOLD_DAYS): non-reserve part net of commission + shipping — becomes available later (display only)
  const reserveByDate         = {}; // stores net-of-commission amount per future release date
  const releasedReserveByDate = {}; // stores net-of-commission amount per date reserve was actually released

  // Founding Seller free-sale rank — incremented once per paid order (not
  // per item) as we walk orders oldest-first, so "is this order among the
  // vendor's first N paid orders" is derived fresh every call rather than
  // trusted from a stored counter that could drift out of sync.
  let paidOrderRank = 0;

  for (const order of ordersRaw) {
    const vendorItems = (order.items || []).filter(
      item => String(item.vendorId) === String(vendorId)
    );
    if (!isPaidOrder(order)) continue;
    paidOrderRank++;

    // Per-order commission and reserve rates (date-aware)
    const isFreeFoundingSale = !!vendor?.foundingSeller?.enrolled
      && vendor.foundingSeller.freeSalesLimit != null
      && paidOrderRank <= vendor.foundingSeller.freeSalesLimit;
    // A Founding Seller's free-sale rate is floored at this order's real Stripe
    // processing cost — the platform still earns £0 margin on these sales, but
    // no longer pays the real card fee out of its own pocket. Promo-only: once
    // a vendor rolls onto a normal paid tier, that commission already comfortably
    // exceeds Stripe's cut, so resolveCommissionRateForOrder below is untouched.
    const ORDER_COMMISSION_RATE = isFreeFoundingSale
      ? Math.max(vendor.foundingSeller.rate ?? 0, stripeFeeRateForOrder(order))
      : await resolveCommissionRateForOrder(vendor, order.createdAt);
    const ORDER_RESERVE_RATE    = resolveReserveRateAtTime(vendor, cfg, order.createdAt);

    // Count ALL paid items for all-time commission (per-order rate — respects timestamp gates)
    vendorItems.forEach(item => {
      if (['Cancelled'].includes(item.status)) return;
      const itemGross = Number(item.price || 0) * Number(item.quantity || 0);
      totalGrossAllPaid       += itemGross;
      totalCommissionAllPaid  += itemGross * ORDER_COMMISSION_RATE;
    });

    vendorItems.forEach(item => {
      if (item.status !== 'Delivered') return;

      const deliveredAt = item.deliveredAt
        ? new Date(item.deliveredAt).getTime()
        : new Date(order.createdAt || 0).getTime();
      if (!deliveredAt) return;

      const clearsAt          = deliveredAt + holdMs;
      const reserveReleasesAt = deliveredAt + reserveMs;
      const grossValue        = Number(item.price || 0) * Number(item.quantity || 0);
      const shippingValue     = Number(item.shippingCost || 0);

      // Platform-paid goodwill refunds are absorbed by Sell4Life, not the vendor —
      // exclude them so the vendor's payout isn't reduced for a refund they didn't pay.
      const isPlatformPaidGoodwill = item.goodwillRefund && item.goodwillPaidBy === 'platform';

      let refunded = 0;
      if (!isPlatformPaidGoodwill) {
        if (Number(item.refundedQuantity) > 0) {
          refunded = Number(item.refundedAmount) || Number(item.price || 0) * Number(item.refundedQuantity);
        } else if (Number(item.returnQuantity) > 0) {
          refunded = Number(item.price || 0) * Number(item.returnQuantity);
        }
      }
      const itemValue = Math.max(0, grossValue - refunded);

      totalGrossAllTime += grossValue;
      totalShippingAllTime += shippingValue;

      if (now >= clearsAt) {
        totalShippingCleared += shippingValue;
      } else {
        if (!nextClearanceMs || clearsAt < nextClearanceMs) nextClearanceMs = clearsAt;
        totalClearingNet += shippingValue;
      }

      if (itemValue === 0) return;

      if (now >= reserveReleasesAt) {
        totalGross += itemValue;
        totalCommissionCleared += itemValue * ORDER_COMMISSION_RATE;

        // The reserve portion of this item (the same ORDER_RESERVE_RATE slice
        // that would have been held back) has already landed in pendingBalance
        // above — tracked separately here purely so it can be shown back to
        // the vendor as release history, not because it affects any total.
        const releasedReserveNet = itemValue * ORDER_RESERVE_RATE * (1 - ORDER_COMMISSION_RATE);
        totalReserveReleasedNet += releasedReserveNet;
        const releasedDateKey = new Date(reserveReleasesAt).toISOString().slice(0, 10);
        releasedReserveByDate[releasedDateKey] = (releasedReserveByDate[releasedDateKey] || 0) + releasedReserveNet;
      } else {
        const reserveHeld    = itemValue * ORDER_RESERVE_RATE;
        const reserveHeldNet = reserveHeld * (1 - ORDER_COMMISSION_RATE);
        totalReserved    += reserveHeld;
        totalReservedNet += reserveHeldNet;

        if (!nextReserveReleaseMs || reserveReleasesAt < nextReserveReleaseMs)
          nextReserveReleaseMs = reserveReleasesAt;

        const releaseDateKey = new Date(reserveReleasesAt).toISOString().slice(0, 10);
        reserveByDate[releaseDateKey] = (reserveByDate[releaseDateKey] || 0) + reserveHeldNet;

        if (now < clearsAt) {
          if (!nextClearanceMs || clearsAt < nextClearanceMs) nextClearanceMs = clearsAt;
          totalClearingNet += itemValue * (1 - ORDER_RESERVE_RATE) * (1 - ORDER_COMMISSION_RATE);
        } else {
          const releasedNow = itemValue * (1 - ORDER_RESERVE_RATE);
          totalGross += releasedNow;
          totalCommissionCleared += releasedNow * ORDER_COMMISSION_RATE;
        }
      }
    });

    vendorItems.forEach(item => {
      if (item.goodwillRefund && item.goodwillPaidBy === 'platform') return;
      const price = Number(item.price || 0);
      if (item.status === 'Cancelled') {
        // Cancelled items already contribute $0 to totalGross/totalGrossAllPaid
        // (excluded above), so their refund must NOT reduce those totals again —
        // only totalRefundsNonCancelled feeds the netSales/commission formulas.
        totalRefunds += price * Number(item.quantity || 0);
      } else if (Number(item.refundedQuantity) > 0) {
        const amt = Number(item.refundedAmount) || price * Number(item.refundedQuantity);
        totalRefunds += amt;
        totalRefundsNonCancelled += amt;
      } else if (Number(item.returnQuantity) > 0) {
        const amt = price * Number(item.returnQuantity);
        totalRefunds += amt;
        totalRefundsNonCancelled += amt;
      }
    });

    const itemsTotal      = vendorItems.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
    const orderTotal      = Number(order.total || 0);
    const vendorFraction  = (orderTotal > 0 && itemsTotal > 0) ? itemsTotal / orderTotal : 0;
    const rawFee          = Number(order.stripeFeeAmount || 0);
    const estimatedFee    = Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
    const orderFee        = rawFee > 0 ? rawFee : estimatedFee;
    totalStripeFees      += Number((orderFee * vendorFraction).toFixed(2));
  }

  // Founding Seller status, derived from paidOrderRank (= total paid order
  // count, since the loop above incremented it once per paid order) rather
  // than a second query — this function already walked every order.
  const foundingEnrolled  = !!vendor?.foundingSeller?.enrolled;
  const foundingLimit     = vendor?.foundingSeller?.freeSalesLimit ?? 0;
  const foundingUsed      = Math.min(paidOrderRank, foundingLimit);
  const foundingRemaining = Math.max(0, foundingLimit - paidOrderRank);
  const foundingActive    = foundingEnrolled && foundingRemaining > 0;
  const foundingRate      = vendor?.foundingSeller?.rate ?? 0;

  // Cleared balance (payout-eligible) — totalGross is already net of each
  // delivered item's own refund (see itemValue above), so it must NOT be
  // reduced by totalRefunds again here.
  const netSales     = Math.max(0, totalGross);
  const commission   = Number(totalCommissionCleared.toFixed(2));
  const netAfterFees = Number((netSales - commission).toFixed(2));

  // All-time commission: per-order rates summed, then scaled down via the shared
  // refund-proration rule. Uses totalRefundsNonCancelled (not totalRefunds) because
  // cancelled items were already excluded from totalGrossAllPaid/totalCommissionAllPaid
  // above — including their refund here would subtract money never counted as gross.
  const netSalesAllTime     = Math.max(0, totalGrossAllPaid - totalRefundsNonCancelled);
  const commissionAllTime   = commissionAfterRefund(totalCommissionAllPaid, totalGrossAllPaid, totalRefundsNonCancelled);
  const netAfterFeesAllTime = Number((netSalesAllTime - commissionAllTime).toFixed(2));

  let totalChargebacks = 0;
  ordersRaw.forEach(order => {
    const vendorItems = (order.items || []).filter(
      item => String(item.vendorId) === String(vendorId)
    );
    const itemsTotal  = vendorItems.reduce(
      (s, item) => s + Number(item.price || 0) * Number(item.quantity || 0), 0
    );
    const orderTotal  = Number(order.total || 0);
    const vendorShare = (orderTotal > 0 && itemsTotal > 0) ? itemsTotal / orderTotal : 0;
    (order.disputes || []).forEach(d => {
      if (d.status === 'lost') totalChargebacks += d.amount * vendorShare;
    });
  });
  totalChargebacks = Number(totalChargebacks.toFixed(2));

  const paidPayouts  = await Payout.find({ vendorId, status: 'paid' });
  const totalPaidOut = Number(paidPayouts.reduce((s, p) => s + p.amount, 0).toFixed(2));

  const shippingCleared = Number(totalShippingCleared.toFixed(2));
  const pendingBalance  = Number(Math.max(0, netAfterFees + shippingCleared - totalChargebacks - totalPaidOut).toFixed(2));
  const reservedBalance = Number(totalReservedNet.toFixed(2)); // per-order rate already applied

  return {
    pendingBalance, reservedBalance,
    // Delivered but still inside the hold window (non-reserve part, net of
    // commission) — not payable yet; display only.
    clearingBalance: Number(totalClearingNet.toFixed(2)),
    // Cleared-only figures (for payout math)
    grossRevenue: Number(totalGross.toFixed(2)),
    totalRefunds: Number(totalRefunds.toFixed(2)),
    commission, netAfterFees, totalChargebacks, totalPaidOut,
    shippingCleared,
    // All-time figures (for display — matches transactions page)
    grossRevenueAllTime:  Number(totalGrossAllTime.toFixed(2)),
    shippingAllTime: Number(totalShippingAllTime.toFixed(2)),
    commissionAllTime,
    netAfterFeesAllTime,
    totalStripeFees: Number(totalStripeFees.toFixed(2)),
    // Current effective rate for display on payouts page — the vendor's
    // own snapshotted Founding Seller rate while sales remain, matching the
    // real per-order rate actually applied above.
    commissionRate: foundingActive ? foundingRate : VENDOR_COMMISSION,
    normalCommissionRate: VENDOR_COMMISSION,
    foundingSeller: foundingEnrolled
      ? { enrolled: true, active: foundingActive, limit: foundingLimit, used: foundingUsed, remaining: foundingRemaining, rate: foundingRate, joinedAt: vendor?.foundingSeller?.joinedAt ?? null }
      : null,
    // Reserve & trust
    reserveRate: RESERVE_RATE, trustedSeller: trusted,
    holdDays: HOLD_DAYS, reserveDays: RESERVE_DAYS,
    nextClearanceDate:      nextClearanceMs      ? new Date(nextClearanceMs).toISOString()      : null,
    nextReserveReleaseDate: nextReserveReleaseMs ? new Date(nextReserveReleaseMs).toISOString() : null,
    // Upcoming reserve releases: [{ date, amount }] — amount already net of per-order commission
    reserveSchedule: Object.entries(reserveByDate)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, amount]) => ({
        date,
        amount: Number(amount.toFixed(2)),
      })),
    // Lifetime total of reserve that has already been released into
    // pendingBalance — used to snapshot "reserve released since last payout"
    // on each new Payout record.
    lifetimeReserveReleased: Number(totalReserveReleasedNet.toFixed(2)),
    // Past reserve releases: [{ date, amount }], newest first — the history
    // counterpart to reserveSchedule above. Capped (unlike the upcoming
    // list, which is naturally bounded to a ~90-day window) since this
    // grows for as long as the vendor has been selling.
    releasedReserveSchedule: Object.entries(releasedReserveByDate)
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, 30)
      .map(([date, amount]) => ({
        date,
        amount: Number(amount.toFixed(2)),
      })),
  };
}
