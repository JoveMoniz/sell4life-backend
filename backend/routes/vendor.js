// ======================================================
// VENDOR ROUTES (UNIFIED + ITEM-LEVEL RETURNS)
// ======================================================

import mongoose from 'mongoose';
import express from 'express';

import { requireApprovedVendor, requireTier } from '../middleware/vendorMiddleware.js';

import {
  canUpdateItemStatus,
  getDerivedOrderStatus,
  getDerivedVendorStatus,
  getAllowedVendorActions,
  buildVendorAllowedActions,
  isGoodwillRefundWindowOpen,
  GOODWILL_REFUND_WINDOW_DAYS,
} from '../utils/orderLogic.js';

import {
  findOrderItem,
  validateReturnApproval,
  applyReturnApproval,
  validateReturnRejection,
  applyReturnRejection,
  validateMarkItemReturned,
  applyMarkItemReturned,
  calculateItemRefundAmount,
  triggerCjReturnDispute,
} from '../utils/returnLogic.js';

import { pushUniqueHistory, pushItemHistory } from '../utils/historyLogic.js';
import { scheduleRefund, triggerItemRefund, holdItemForCjCancelDenied, finalizeCjCancelHold, abandonCjCancelHold, CJ_CANCEL_HOLD_HOURS, scheduleItemRefund, stopItemRefund, canStopItemRefund, isItemRefundScheduled, stopOrderRefundSchedule } from '../utils/refundLogic.js';
import { computeVendorOrderMetrics, bucketKeyFor, granularityForPeriod, walkBuckets, startOfWeek } from '../utils/vendorOrderMetrics.js';

import User from '../models/user.js';
import Product from '../models/product.js';
import Order from '../models/order.js';
import Vendor from '../models/vendor.js';
import Payout from '../models/payout.js';
import Conversation from '../models/conversation.js';

import authMiddleware from '../middleware/authMiddleware.js';
import { isOwnerUser } from '../utils/adminLevels.js';
import { emailKey, validateLegalName, parseDateOfBirth, buildSellerIdentity, loadStaffForMatching } from '../utils/identityMatch.js';
import { mailOrderShipped, mailOrderCancelled, mailCancelHeld, mailReturnStatusChange, sendMail } from '../utils/email.js';
import stripe from '../config/stripe.js';

// Shipping cost providers (registers CJ at import time)
import { getProvider, listProviders, encryptCredential, decryptCredential } from '../utils/shippingProviders/registry.js';
import { getProductImages as cjGetProductImages } from '../utils/shippingProviders/cjdropshipping.js';
import { computeVendorBalance, MIN_PAYOUT, resolveReserveRate, STRIPE_PCT, STRIPE_FIXED, getFoundingSellerStatus, isWithinFoundingCutoff, stripeFeeRateForOrder } from '../utils/vendorBalance.js';
import { resolvePayoutCurrency, convertGbpToPayout } from '../utils/payoutCurrency.js';
import { escapeRegex } from '../utils/searchRegex.js';
import { resolveCommissionRateForOrder, resolveReserveRateAtTime, getFeeConfig } from '../utils/feeConfig.js';
import { syncProductFromCj, checkUkShippingForOneVendor, attemptCjOrderCancel } from '../utils/cjProductSync.js';
import { rematchProductCategoryFromTitle } from '../utils/localCategoryMatch.js';
import { generateProductListingAI } from '../utils/aiListingGenerate.js';
import { generateSlug } from './products.js';
import { STRIPE_CONNECT_COUNTRIES, isStripeConnectCountry } from '../utils/stripeConnectCountries.js';
import PlatformConfig, { getPlatformConfig } from '../models/platformConfig.js';
import { buildRegistrationAttribution } from './auth.js';
import { queueOrderNotice, queueOrderNoticePerVendor, noticeMoney, noticeDate } from '../utils/orderNotices.js';

const router = express.Router();

/* ======================================================
   CREATE / REGISTER VENDOR
====================================================== */

router.post('/create', authMiddleware, async (req, res) => {
  try {
    const { storeName, storeSlug, country, legalName, dateOfBirth } = req.body;

    // Staff can't be sellers: one person, one role. A staff member who
    // wants to sell needs a separate account.
    if (req.user.role === 'admin' || isOwnerUser(req.user)) {
      return res.status(403).json({
        error: "Staff accounts can't open a store. Please use a separate account to sell.",
        code: 'STAFF_NO_STORE',
      });
    }

    // Email verification is now enforced globally in authMiddleware —
    // no per-route check needed here.

    if (!storeName || !storeSlug) {
      return res.status(400).json({
        error: 'Missing fields',
      });
    }

    // Collected up front so the whole store — including the Stripe payout
    // account created later — is set up for the vendor's real country from
    // the start, instead of asking again in Store Settings.
    const countryCode = String(country || '').trim().toUpperCase();
    if (!isStripeConnectCountry(countryCode)) {
      return res.status(400).json({
        error: countryCode
          ? `We don't yet support payouts to ${countryCode}.`
          : 'Please select your business country.',
      });
    }

    // Who owns the store: legal name + date of birth. Asked up front (the
    // tax form and Stripe need the same later) and used to spot staff who
    // also sell under a second account. Stored encrypted.
    const ln = validateLegalName(legalName);
    if (!ln.ok) return res.status(400).json({ error: ln.error, field: 'legalName' });
    const dob = parseDateOfBirth(dateOfBirth, { minAge: 18 });
    if (!dob.ok) return res.status(400).json({ error: dob.error === 'You must be at least 18 years old.' ? 'You must be at least 18 to sell on Sell4Life.' : dob.error, field: 'dateOfBirth' });

    // Same mailbox as a staff account (e.g. a Gmail alias): the same person.
    const myKey = emailKey(req.user.email);
    const staff = await loadStaffForMatching(User);
    if (staff.some((s) => String(s._id) !== String(req.user._id) && emailKey(s.email) === myKey)) {
      return res.status(403).json({
        error: "This email is linked to a Sell4Life staff account. Staff can't open a store.",
        code: 'STAFF_NO_STORE',
      });
    }

    let identity = null;
    try {
      identity = buildSellerIdentity({ legalName: ln.value, dateOfBirth: dob.value }, 'signup');
    } catch (e) {
      // Never block a signup over server config; the tax form fills it later.
      console.error('Seller identity not saved:', e.message);
    }

    // prevent duplicate vendor per user
    const existing = await Vendor.findOne({
      userId: req.user._id,
    });

    if (existing) {
      return res.status(400).json({
        error: 'Vendor already exists',
      });
    }

    // unique slug
    let slug = storeSlug.toLowerCase();
    let counter = 1;

    while (await Vendor.findOne({ storeSlug: slug })) {
      slug = `${storeSlug}-${counter++}`;
    }

    const type = req.body.type || 'casual';
    const VALID_TYPES = ['casual', 'refurbished', 'professional', 'enterprise'];
    const vendorType = VALID_TYPES.includes(type) ? type : 'casual';

    // Casual vendors are auto-approved — no admin review needed
    const autoApprove = vendorType === 'casual';

    // Founding Seller program — atomically claim a spot in THIS vendor's
    // tier, if that tier has room. There is no separate shared "overall"
    // pool anymore: each tier's cap is its own hard, exclusive allocation
    // (the "overall" count shown to admins is just the sum of all 4 tier
    // caps, computed on read — never a real contested pool, so tiers can
    // never block each other out). A tier with no cap configured yet is
    // treated as closed, not unlimited — there's nothing left to fall back
    // on, so an admin must set a real number for a tier before it enrolls
    // anyone.
    const platformCfg = await getPlatformConfig();
    const tierCap = platformCfg.foundingSeller?.capByTier?.[vendorType];
    // $lt alone doesn't match a document where the counter field is missing
    // entirely (e.g. the admin config was only ever partially $set via
    // dot-notation, which creates sibling fields independently) — MongoDB
    // treats a missing field as "doesn't match $lt", not as 0, so the $or
    // below is required or this silently never enrolls anyone. findOneAndUpdate
    // only applies if the condition still holds at the moment it runs, so two
    // concurrent signups in the same tier can never both claim its last spot.
    const foundingClaim = (tierCap != null && tierCap > 0)
      ? await PlatformConfig.findOneAndUpdate(
          {
            _key: 'global',
            $or: [
              { [`foundingSeller.claimedByTier.${vendorType}`]: { $lt: tierCap } },
              { [`foundingSeller.claimedByTier.${vendorType}`]: { $exists: false } },
            ],
          },
          { $inc: { [`foundingSeller.claimedByTier.${vendorType}`]: 1 } },
          { new: true }
        )
      : null;
    const isFoundingSeller = !!foundingClaim;
    const foundingSellerData = isFoundingSeller
      ? {
          enrolled: true,
          joinedAt: new Date(),
          freeSalesLimit: platformCfg.foundingSeller?.freeSalesByTier?.[vendorType] ?? 0,
          rate: platformCfg.foundingSeller?.rate ?? 0,
        }
      : undefined;

    const vendor = await Vendor.create({
      userId: req.user._id,
      storeName,
      storeSlug: slug,
      storeDescription: req.body.storeDescription || '',
      type: vendorType,
      country: countryCode,
      status: autoApprove ? 'approved' : 'pending',
      ...(autoApprove && { approvedAt: new Date() }),
      ...(foundingSellerData && { foundingSeller: foundingSellerData }),
      registrationAttribution: buildRegistrationAttribution(req.body),
      ...(identity && { identity }),
    });

    const vendorOut = vendor.toObject();
    delete vendorOut.identity;

    res.json({
      success: true,
      vendor: vendorOut,
      autoApproved: autoApprove,
      foundingSeller: isFoundingSeller,
    });
  } catch (err) {
    console.error('Vendor create error:', err);

    res.status(500).json({
      error: 'Failed to create vendor',
    });
  }
});

/* ======================================================
   REQUIRE VENDOR
====================================================== */

async function requireVendor(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const vendor = await Vendor.findOne({ userId: req.user._id });
    if (!vendor || vendor.status !== 'approved') {
      return res.status(403).json({ error: 'Vendor access required' });
    }
    req.vendor = vendor;
    next();
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
}

/* ======================================================
   HELPER: GET VENDOR
====================================================== */

async function getVendor(req) {
  return await Vendor.findOne({
    userId: req.user._id,
  });
}

/* ======================================================
   PERIOD FILTER HELPER
====================================================== */

function getPeriodStart(period) {
  const now = new Date();
  switch (period) {
    case 'today':    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    case 'week':     return startOfWeek(now);
    case 'month':    return new Date(now.getFullYear(), now.getMonth(), 1);
    case 'quarter':  return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
    case 'rolling12':{ const d = new Date(now); d.setFullYear(d.getFullYear() - 1); return d; }
    case 'year':     return new Date(now.getFullYear(), 0, 1);
    default:         return null;
  }
}

/* ======================================================
   DASHBOARD
====================================================== */

router.get('/dashboard', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = req.vendor; // set by requireVendor — no second DB lookup needed
    const vendorId = vendor._id;

    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    const period = req.query.period;
    if (period && !VALID_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    const periodStart = getPeriodStart(period);

    const products = await Product.countDocuments({
      vendor: vendorId,
      archived: false,
    });

    const orderFilter = { 'vendorOrders.vendorId': vendorId };
    if (periodStart) orderFilter.createdAt = { $gte: periodStart };

    const ordersRaw = await Order.find(orderFilter);

    let totalOrders = 0;
    let completedOrders = 0;
    let refundedItems = 0;
    let activeOrders = 0;

    let grossRevenue = 0;
    let revenueLoss = 0;

    ordersRaw.forEach((order) => {
      const metrics = computeVendorOrderMetrics(order, vendorId);
      if (!metrics) return;

      totalOrders++;

      // Classify active vs completed by item states directly:
      // - active: any item still in a progressing state (or no status set yet)
      // - completed: all items finalized AND at least one was delivered
      // - cancelled: all items cancelled — counts in neither bucket
      if (metrics.hasActiveItems) {
        activeOrders++;
      } else if (metrics.hasDeliveredItems) {
        completedOrders++;
      }

      grossRevenue += metrics.grossRevenue;
      refundedItems += metrics.refundedQuantity;
      revenueLoss += metrics.refundedAmount;
    });

    const netRevenue = grossRevenue - revenueLoss;

    // Display-only estimate in the vendor's real currency (e.g. USD for a
    // US vendor) — every figure here stays GBP-canonical underneath, this
    // is purely for the vendor's own reading convenience. See
    // payoutCurrency.js for why the RAW rate (not the buyer-facing marked-
    // up one) is used.
    const { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = dispCurrency !== 'GBP' ? { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } : null;

    res.json({
      products,

      totalOrders,
      completedOrders,
      refundedItems,
      refundedOrders: refundedItems,
      activeOrders,

      grossRevenue,
      revenueLoss,
      netRevenue,
      displayCurrency,
    });
  } catch (err) {
    console.error('Vendor dashboard error:', err);

    res.status(500).json({
      error: 'Server error',
    });
  }
});

/* ======================================================
   PERFORMANCE — orders/revenue over time + top products
   Reuses the exact same order set + per-vendor classification as
   /dashboard (via computeVendorOrderMetrics) so the chart totals always
   agree with the dashboard's stat cards for the same period.
====================================================== */

router.get('/performance/timeseries', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const vendorId = vendor._id;

    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    const period = req.query.period;
    if (period && !VALID_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    const periodStart = getPeriodStart(period);
    const granularity = granularityForPeriod(period);

    const orderFilter = { 'vendorOrders.vendorId': vendorId };
    if (periodStart) orderFilter.createdAt = { $gte: periodStart };

    const ordersRaw = await Order.find(orderFilter).sort({ createdAt: 1 });

    // Zero-fill every bucket across the range so a low-order-volume store
    // doesn't get a chart with huge, misleading gaps between data points.
    const rangeStart = periodStart || (ordersRaw[0]?.createdAt ?? new Date());
    const rangeEnd = new Date();
    const buckets = new Map(walkBuckets(rangeStart, rangeEnd, granularity).map((r) => [r.bucket, r]));

    ordersRaw.forEach((order) => {
      const metrics = computeVendorOrderMetrics(order, vendorId);
      if (!metrics) return;

      const key = bucketKeyFor(order.createdAt, granularity);
      let row = buckets.get(key);
      if (!row) {
        row = { bucket: key, orders: 0, unitsSold: 0, grossRevenue: 0, netRevenue: 0, refundedAmount: 0 };
        buckets.set(key, row);
      }

      row.orders += 1;
      row.unitsSold += metrics.unitsSold;
      row.grossRevenue += metrics.grossRevenue;
      row.refundedAmount += metrics.refundedAmount;
      row.netRevenue += metrics.grossRevenue - metrics.refundedAmount;
    });

    const rows = Array.from(buckets.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));

    const { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = dispCurrency !== 'GBP' ? { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } : null;

    res.json({ rows, displayCurrency });
  } catch (err) {
    console.error('Vendor performance timeseries error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/performance/top-products', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const vendorId = vendor._id;

    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    const period = req.query.period;
    if (period && !VALID_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    const periodStart = getPeriodStart(period);

    const orderFilter = { 'vendorOrders.vendorId': vendorId };
    if (periodStart) orderFilter.createdAt = { $gte: periodStart };

    const ordersRaw = await Order.find(orderFilter);

    const products = new Map();
    ordersRaw.forEach((order) => {
      const metrics = computeVendorOrderMetrics(order, vendorId);
      if (!metrics) return;

      metrics.vendorItems.forEach((item) => {
        if (!metrics.isPaid) return;
        const key = String(item.productId || item.name || 'unknown');
        let row = products.get(key);
        if (!row) {
          row = { productId: item.productId || null, name: item.name || 'Unknown product', unitsSold: 0, revenue: 0 };
          products.set(key, row);
        }
        row.unitsSold += Number(item.quantity || 0);
        row.revenue += Number(item.price || 0) * Number(item.quantity || 0);
      });
    });

    const rows = Array.from(products.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 8);

    const { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = dispCurrency !== 'GBP' ? { currency: dispCurrency, rate: dispRate, symbol: dispSymbol } : null;

    res.json({ rows, displayCurrency });
  } catch (err) {
    console.error('Vendor performance top-products error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   TRANSACTIONS LEDGER
====================================================== */

router.get('/transactions', authMiddleware, requireApprovedVendor, requireTier('refurbished'), async (req, res) => {
  try {
    const vendor = req.vendor; // set by requireVendor — no second DB lookup needed
    const vendorId = vendor._id;

    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    const VALID_TYPES   = ['all', 'sales', 'refunds'];
    const { period, type = 'all' } = req.query;

    if (period && !VALID_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    if (!VALID_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Invalid type' });
    }

    const periodStart = getPeriodStart(period);

    const orderFilter = { 'vendorOrders.vendorId': vendorId };
    if (periodStart) orderFilter.createdAt = { $gte: periodStart };

    const LIMIT = 500;
    const VAT_RATE = 20 / 120;
    const STRIPE_PCT = 0.014;
    const STRIPE_FIXED = 0.20;

    const totalMatchingOrders = await Order.countDocuments(orderFilter);
    const truncated = totalMatchingOrders > LIMIT;

    const ordersRaw = await Order.find(orderFilter)
      .populate('user', 'email')
      .sort({ createdAt: -1 })
      .limit(LIMIT);

    const isVatRegistered = vendor.vatRegistered === true;
    const transactions = [];
    let totalSales = 0;
    let totalRefunds = 0;
    let totalCommission = 0;
    let totalVat = 0;
    let totalShipping = 0;
    let totalStripeFees = 0;
    // Tracks which orders actually contributed a row for the selected type
    // filter — `type=sales`/`type=refunds` used to leave "Showing X of Y
    // orders" frozen at the period's full order count, because that count
    // was computed from `ordersRaw` alone, never from what was actually
    // pushed to `transactions`.
    const includedOrderIds = new Set();

    const feeCfg = await getFeeConfig();
    const foundingStatus = await getFoundingSellerStatus(vendor);

    for (const order of ordersRaw) {
      const isFreeFoundingSale = isWithinFoundingCutoff(order.createdAt, foundingStatus.cutoff);
      const COMMISSION_RATE = isFreeFoundingSale
        ? Math.max(foundingStatus.rate, stripeFeeRateForOrder(order))
        : await resolveCommissionRateForOrder(vendor, order.createdAt);
      const RESERVE_RATE    = resolveReserveRateAtTime(vendor, feeCfg, order.createdAt);
      const vendorOrder = order.vendorOrders.find(
        (vo) => String(vo.vendorId) === String(vendorId)
      );
      if (!vendorOrder) return;

      const vendorItems = (order.items || []).filter(
        (item) => String(item.vendorId) === String(vendorId)
      );

      const paymentStatus = (order.paymentStatus || '').toLowerCase();
      const isPaid = ['paid', 'refunded', 'refund_scheduled', 'partially_refunded'].includes(paymentStatus);
      const baseId = order.shortId || String(order._id).slice(0, 10).toUpperCase();
      const displayId = baseId.startsWith('S4L-') ? baseId : `S4L-${baseId}`;

      // Gross sale amount = original full item prices × quantities
      const itemsTotal = vendorItems.reduce(
        (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0
      );

      // ── Compute per-order refund total (used for net sale calculation) ──
      let orderRefundTotal = 0;
      const refundEntries = [];

      vendorItems.forEach((item) => {
        const price = Number(item.price || 0);
        let refundQty = 0;
        let refundAmount = 0;
        let refundType = '';
        let refundDate = order.createdAt;

        if (item.status === 'Cancelled') {
          refundQty    = Number(item.quantity || 0);
          refundAmount = price * refundQty;
          refundType   = 'cancelled';
          refundDate   = item.cancelledAt || order.updatedAt || order.createdAt;
        } else if (Number(item.refundedQuantity) > 0) {
          refundQty    = Number(item.refundedQuantity);
          refundAmount = Number(item.refundedAmount) || price * refundQty;
          refundType   = 'returned';
          refundDate   = item.refundedAt || item.returnedAt || order.updatedAt || order.createdAt;
        } else if (Number(item.returnQuantity) > 0) {
          refundQty    = Number(item.returnQuantity);
          refundAmount = price * refundQty;
          refundType   = 'returned';
          refundDate   = item.returnedAt || order.updatedAt || order.createdAt;
        } else if (Number(item.returnApprovedQuantity) > 0) {
          refundQty    = Number(item.returnApprovedQuantity);
          refundAmount = price * refundQty;
          refundType   = 'return_pending';
          refundDate   = item.returnApprovedAt || order.updatedAt || order.createdAt;
        }

        if (refundQty > 0) {
          const moneyMoved = refundType !== 'return_pending';
          if (moneyMoved) orderRefundTotal += refundAmount;

          // Shipping is only non-refundable for change-of-mind returns where
          // the vendor/product doesn't offer free returns — matches the real
          // refund math in returnLogic.js's calculateItemRefundAmount().
          // Cancellations and faulty/damaged/wrong returns always refund
          // shipping in full, so shippingKept must be 0 for those.
          const isFullReturn = refundQty >= Number(item.quantity || 0);
          const isChangeOfMindNoFreeReturns = refundType === 'returned'
            && item.returnReasonCategory === 'change_of_mind'
            && !item.freeReturns;
          const shippingKept = (moneyMoved && isFullReturn && isChangeOfMindNoFreeReturns)
            ? Number(item.shippingCost || 0) : 0;
          const shippingRefunded = (moneyMoved && isFullReturn && !isChangeOfMindNoFreeReturns)
            ? Number(item.shippingCost || 0) : 0;

          refundEntries.push({
            date:        refundDate,
            orderId:     order._id,
            displayId,
            type:        refundType,
            description: refundType === 'cancelled'     ? 'Item cancelled'
                       : refundType === 'returned'      ? 'Item returned'
                       : 'Return pending (awaiting item)',
            itemName:    item.name || 'Unknown item',
            qty:         refundQty,
            amount:      -refundAmount,
            shippingKept,
            shippingRefunded,
            pending:     !moneyMoved,
          });
        }
      });

      // Shipping collected for this vendor's items
      const orderShipping = vendorItems.reduce((s, i) => s + Number(i.shippingCost || 0), 0);

      // Vendor's proportional share of the Stripe fee, adjusted for any returns
      const orderTotal = Number(order.total || 0);
      const vendorShareFraction = (orderTotal > 0 && itemsTotal > 0) ? itemsTotal / orderTotal : 1;
      const rawStripeFee = Number(order.stripeFeeAmount || 0);
      const estimatedFee = Number((orderTotal * STRIPE_PCT + STRIPE_FIXED).toFixed(2));
      const orderStripeFee = rawStripeFee > 0 ? rawStripeFee : estimatedFee;
      const returnRatio = itemsTotal > 0 ? Math.max(0, (itemsTotal - orderRefundTotal) / itemsTotal) : 1;
      const vendorStripeFee = Number((orderStripeFee * vendorShareFraction * returnRatio).toFixed(2));
      const stripeIsEstimated = rawStripeFee === 0;

      // Item label for sale rows
      const activeItems = vendorItems.filter(i => i.status !== 'Cancelled');
      const saleItemName = activeItems.length === 1
        ? (activeItems[0].name || null)
        : activeItems.length > 1
          ? `${activeItems[0].name || 'Item'} (+${activeItems.length - 1} more)`
          : null;
      const saleQty = activeItems.length === 1
        ? Number(activeItems[0].quantity || 1)
        : activeItems.length > 1
          ? activeItems.reduce((s, i) => s + Number(i.quantity || 1), 0)
          : null;

      // Shipping is only actually kept when the order still retains real
      // value after refunds — a fully cancelled/refunded order returns
      // everything (shipping included), so it shouldn't count here either.
      const netAmountForShipping = itemsTotal - orderRefundTotal;
      if (isPaid && netAmountForShipping > 0) totalShipping += orderShipping;

      // Reserve only actually starts once an item is Delivered — used to
      // gate the reserve preview row so it doesn't show a "releases at 90
      // days" countdown for money whose hold hasn't even started yet.
      const allDelivered = activeItems.length > 0 && activeItems.every(i => i.status === 'Delivered');

      if (type === 'sales') {
        // Sales tab: one entry per order showing net cash retained
        const netAmount = itemsTotal - orderRefundTotal;
        if (isPaid && netAmount > 0) {
          const commission = Number((netAmount * COMMISSION_RATE).toFixed(2));
          const vatAmount  = isVatRegistered ? Number((netAmount * VAT_RATE).toFixed(2)) : 0;
          transactions.push({
            date:        order.createdAt,
            orderId:     order._id,
            displayId,
            type:        'sale',
            description: 'Order received',
            itemName:    saleItemName,
            qty:         saleQty,
            amount:      netAmount,
            commission,
            commissionRate: COMMISSION_RATE,
            foundingFree: isFreeFoundingSale,
            reserveRate:    RESERVE_RATE,
            allDelivered,
            vatAmount,
            shippingAmount: Number(orderShipping.toFixed(2)),
            stripeFee:   vendorStripeFee,
            stripeIsEstimated,
          });
          totalSales      += netAmount;
          totalCommission += commission;
          totalVat        += vatAmount;
          totalStripeFees += vendorStripeFee;
          includedOrderIds.add(String(order._id));
        }
      } else if (type === 'refunds') {
        // Refunds tab: individual refund items only (no commission rows)
        refundEntries.forEach(e => {
          transactions.push(e);
          // Only count in totalRefunds when money has actually moved
          if (!e.pending) totalRefunds += Math.abs(e.amount);
          includedOrderIds.add(String(order._id));
        });
      } else {
        // All tab: only show "Order received" if not fully returned
        const netAmount = itemsTotal - orderRefundTotal;
        if (isPaid && netAmount > 0) {
          const commission = Number((netAmount * COMMISSION_RATE).toFixed(2));
          const vatAmount  = isVatRegistered ? Number((netAmount * VAT_RATE).toFixed(2)) : 0;
          transactions.push({
            date:        order.createdAt,
            orderId:     order._id,
            displayId,
            type:        'sale',
            description: 'Order received',
            itemName:    saleItemName,
            qty:         saleQty,
            amount:      netAmount,
            commission,
            commissionRate: COMMISSION_RATE,
            foundingFree: isFreeFoundingSale,
            reserveRate:    RESERVE_RATE,
            allDelivered,
            vatAmount,
            shippingAmount: Number(orderShipping.toFixed(2)),
            stripeFee:   vendorStripeFee,
            stripeIsEstimated,
          });
          totalSales      += netAmount;
          totalCommission += commission;
          totalVat        += vatAmount;
          totalStripeFees += vendorStripeFee;
          includedOrderIds.add(String(order._id));
        }
        refundEntries.forEach(e => {
          transactions.push(e);
          if (!e.pending) totalRefunds += Math.abs(e.amount);
          includedOrderIds.add(String(order._id));
        });
      }

      // Chargeback entries (always shown except in Sales-only tab)
      if (type !== 'sales') {
        const orderTotal = Number(order.total || 0);
        const vendorShare = (orderTotal > 0 && itemsTotal > 0) ? itemsTotal / orderTotal : 0;

        (order.disputes || []).forEach(disp => {
          const ACTIVE_DISPUTE = ['needs_response', 'warning_needs_response', 'under_review', 'warning_under_review'];
          const isLost    = disp.status === 'lost';
          const isPending = ACTIVE_DISPUTE.includes(disp.status);
          if (!isLost && !isPending) return; // won disputes have no financial impact

          const disputeShare = Number((disp.amount * vendorShare).toFixed(2));
          if (disputeShare <= 0) return;

          const reasonLabel = (disp.reason || 'dispute').replace(/_/g, ' ');
          transactions.push({
            date:        disp.createdAt,
            orderId:     order._id,
            displayId,
            type:        'chargeback',
            description: isLost
              ? `Chargeback lost – ${reasonLabel}`
              : `Chargeback open – ${reasonLabel}`,
            itemName:    null,
            qty:         null,
            amount:      isLost ? -disputeShare : 0,
            pending:     isPending,
            chargebackStatus: disp.status,
            evidenceDueBy: disp.evidenceDueBy || null,
          });

          if (isLost) totalRefunds += disputeShare;
          includedOrderIds.add(String(order._id));
        });
      }
    }

    // Sort chronologically (newest first)
    transactions.sort((a, b) => new Date(b.date) - new Date(a.date));

    const normalCommissionRate  = await resolveCommissionRateForOrder(vendor, new Date());
    const currentCommissionRate = foundingStatus.active ? foundingStatus.rate : normalCommissionRate;
    const currentReserveRate    = resolveReserveRateAtTime(vendor, feeCfg, new Date());
    console.log('[rates] vendor=%s type=%s commission=%s reserve=%s cfg.reserveStandard=%s cfg.reserveSetAt=%s',
      vendor._id, vendor.type, currentCommissionRate, currentReserveRate,
      feeCfg?.reserveRateStandard, feeCfg?.reserveRateStandardSetAt);
    // totalSales is already net (returns deducted via netAmount) so don't subtract totalRefunds again
    const net = Number(totalSales.toFixed(2));

    // For a non-GB vendor, the frontend replaces every £ figure on this
    // page with the converted amount in their real currency — see
    // payoutCurrency.js. Real accounting stays GBP underneath regardless.
    const { currency: txCurrency, rate: txRate, symbol: txSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = txCurrency !== 'GBP' ? { currency: txCurrency, rate: txRate, symbol: txSymbol } : null;

    res.json({
      transactions,
      displayCurrency,
      summary: {
        totalSales:       Number(totalSales.toFixed(2)),
        totalRefunds:     Number(totalRefunds.toFixed(2)),
        totalCommission:  Number(totalCommission.toFixed(2)),
        totalVat:         Number(totalVat.toFixed(2)),
        totalStripeFees:  Number(totalStripeFees.toFixed(2)),
        totalShipping:    Number(totalShipping.toFixed(2)),
        net,
        netAfterFees:     Number((net - totalCommission).toFixed(2)),
        commissionRate:   currentCommissionRate,
        normalCommissionRate,
        foundingSeller:   foundingStatus.enrolled ? foundingStatus : null,
        reserveRate:      currentReserveRate,
        vatRegistered:    isVatRegistered,
        vatNumber:        vendor.vatNumber || '',
      },
      period:     period || 'all',
      truncated,
      showing:    includedOrderIds.size,
      totalOrders: totalMatchingOrders,
    });
  } catch (err) {
    console.error('Vendor transactions error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PAYOUTS
====================================================== */


router.get('/payouts', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const vendorId = vendor._id;

    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    const period = req.query.period;
    if (period && !VALID_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    // Computed once up front (not just inside the periodStats block below) so
    // the Payout History table and Released Reserves list can be filtered by
    // it too — previously the period buttons only ever touched the stat
    // tiles, leaving history looking unchanged no matter which was clicked.
    const periodStart = period ? getPeriodStart(period) : null;

    const payoutFilter = { vendorId };
    if (periodStart) payoutFilter.requestedAt = { $gte: periodStart };

    const [balance, payouts, payoutsTotal, pendingRequest, foundingStatus] = await Promise.all([
      computeVendorBalance(vendorId),
      Payout.find(payoutFilter).sort({ createdAt: -1 }).limit(50),
      Payout.countDocuments(payoutFilter),
      Payout.findOne({ vendorId, status: 'requested' }),
      getFoundingSellerStatus(vendor),
    ]);

    // Released Reserves list follows the same period filter as Payout
    // History (both are backward-looking). Upcoming Reserve Releases is left
    // unfiltered — it's inherently forward-looking, so "this week" wouldn't
    // mean the same thing there.
    const releasedReserveSchedule = periodStart
      ? (balance.releasedReserveSchedule || []).filter(r => new Date(r.date) >= periodStart)
      : balance.releasedReserveSchedule;

    // Period-filtered summary stats
    let periodStats = null;
    if (period) {
      if (periodStart) {
        const RESERVE_RATE = balance.reserveRate || 0.10;
        const STRIPE_PCT   = 0.014;
        const STRIPE_FIXED = 0.20;

        const periodOrders = await Order.find({
          'vendorOrders.vendorId': vendorId,
          createdAt: { $gte: periodStart },
        });
        let gross = 0, commission = 0, stripeFees = 0, reserve = 0;
        for (const order of periodOrders) {
          const paymentStatus = (order.paymentStatus || '').toLowerCase();
          const isPaid = ['paid', 'refunded', 'refund_scheduled', 'partially_refunded'].includes(paymentStatus);
          if (!isPaid) continue;
          const isFreeFoundingSale = isWithinFoundingCutoff(order.createdAt, foundingStatus.cutoff);
          const COMMISSION_RATE = isFreeFoundingSale
            ? Math.max(foundingStatus.rate, stripeFeeRateForOrder(order))
            : await resolveCommissionRateForOrder(vendor, order.createdAt);
          const vendorItems = (order.items || []).filter(i => String(i.vendorId) === String(vendorId));

          // Stripe fee: vendor's proportional share of the order's Stripe fee
          const allItemsGross = vendorItems.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
          if (allItemsGross > 0) {
            const orderTotal = Number(order.total || 0);
            const fraction   = orderTotal > 0 ? allItemsGross / orderTotal : 1;
            const rawFee     = Number(order.stripeFeeAmount || 0);
            const estFee     = orderTotal * STRIPE_PCT + STRIPE_FIXED;
            stripeFees += (rawFee > 0 ? rawFee : estFee) * fraction;
          }

          vendorItems.forEach(item => {
            if (item.status === 'Cancelled') return;
            const itemGross = Number(item.price || 0) * Number(item.quantity || 0);
            const refundAmt = Number(item.refundedQuantity) > 0
              ? (Number(item.refundedAmount) || Number(item.price || 0) * Number(item.refundedQuantity))
              : 0;
            const net = itemGross - refundAmt;
            gross     += net;
            commission += net * COMMISSION_RATE;
            reserve   += net * RESERVE_RATE;
          });
        }
        periodStats = {
          grossRevenue:   Number(gross.toFixed(2)),
          netAfterFees:   Number((gross - commission).toFixed(2)),
          commissionPaid: Number(commission.toFixed(2)),
          stripeFees:     Number(stripeFees.toFixed(2)),
          reserve:        Number(reserve.toFixed(2)),
          // Distinct from `reserve` above (new reserve being HELD from this
          // period's sales) — this is reserve that actually RELEASED into
          // available balance during this period, shown as its own card so
          // the period buttons visibly do something without scrolling down
          // to the history lists.
          reserveReleased: Number(
            releasedReserveSchedule.reduce((s, r) => s + r.amount, 0).toFixed(2)
          ),
          paidOut: Number(
            payouts.filter(p => p.status === 'paid').reduce((s, p) => s + p.amount, 0).toFixed(2)
          ),
        };
      }
    }

    // For a non-GB vendor, the frontend replaces every £ figure on this
    // page with the converted amount in their real currency — the actual
    // transfer always moves in GBP (see payoutCurrency.js), Stripe converts
    // on arrival, so this is a display-only estimate for anything not yet
    // paid out.
    const { currency: payoutCurrency, rate: payoutToGbpRate, symbol: payoutSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = payoutCurrency !== 'GBP' ? { currency: payoutCurrency, rate: payoutToGbpRate, symbol: payoutSymbol } : null;

    res.json({
      ...balance,
      releasedReserveSchedule,
      vendorType: vendor.type || 'casual',
      minimumPayout: MIN_PAYOUT,
      hasPendingRequest: !!pendingRequest,
      reportingStatus: vendor.reportingStatus || 'none',
      taxInfoCompletedAt: vendor.taxInfoCompletedAt || null,
      period: period || 'all',
      periodStats,
      payoutsTotal,
      displayCurrency,
      payouts: payouts.map(p => ({
        _id: p._id,
        amount: p.amount,
        status: p.status,
        requestedAt: p.requestedAt,
        paidAt: p.paidAt,
        reference: p.reference,
        note: p.note,
        payoutCurrency: p.payoutCurrency,
        payoutAmount: p.payoutAmount,
        reserveReleasedSinceLastPayout: p.reserveReleasedSinceLastPayout || 0,
      })),
    });
  } catch (err) {
    console.error('Vendor payouts error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/payouts/request', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const vendorId = vendor._id;

    // HMRC: block new payout requests if reporting is required but tax info not submitted
    if (vendor.reportingStatus === 'required' && !vendor.taxInfoCompletedAt) {
      return res.status(403).json({
        error: 'Payout requests are paused until you submit your tax information for HMRC reporting. Please complete the Tax Information section in Settings.',
        hmrcBlocked: true,
      });
    }

    const existing = await Payout.findOne({ vendorId, status: 'requested' });
    if (existing) {
      return res.status(400).json({ error: 'A payout request is already pending' });
    }

    const { pendingBalance, lifetimeReserveReleased } = await computeVendorBalance(vendorId);

    if (pendingBalance < MIN_PAYOUT) {
      return res.status(400).json({
        error: `Minimum payout is £${MIN_PAYOUT}. Your current balance is £${pendingBalance.toFixed(2)}.`,
      });
    }

    // Snapshot how much reserve has released since this vendor's last payout —
    // a delta against the running total stored on Vendor, not a literal
    // earmark (pendingBalance is one pooled figure, not separate buckets).
    const reserveReleasedSinceLastPayout = Number(
      Math.max(0, lifetimeReserveReleased - (vendor.cumulativeReserveReleased || 0)).toFixed(2)
    );

    const payout = await Payout.create({ vendorId, amount: pendingBalance, reserveReleasedSinceLastPayout });

    vendor.cumulativeReserveReleased = lifetimeReserveReleased;
    await vendor.save();

    res.json({ success: true, payout });
  } catch (err) {
    console.error('Payout request error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   STRIPE CONNECT (VENDOR PAYOUT ACCOUNT)
   Vendor onboards a Stripe Express account and adds their
   own bank account directly with Stripe — we never see or
   store the bank details. Approved payouts are then sent
   via stripe.transfers.create() to this account.
====================================================== */

router.get('/stripe/status', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;

    if (!vendor.stripeAccountId) {
      return res.json({ connected: false, payoutEnabled: false, country: vendor.country || null });
    }

    const account = await stripe.accounts.retrieve(vendor.stripeAccountId);
    const payoutEnabled = !!account.payouts_enabled;

    if (payoutEnabled !== vendor.payoutEnabled) {
      vendor.payoutEnabled = payoutEnabled;
      await vendor.save();
    }

    res.json({
      connected: true,
      payoutEnabled,
      detailsSubmitted: !!account.details_submitted,
      requirementsDue: account.requirements?.currently_due || [],
      country: vendor.country || null,
    });
  } catch (err) {
    console.error('Stripe status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Static list of countries we currently support for vendor payouts — used
// by both the "Create Your Store" form (no Vendor doc exists yet, so this
// stays unauthenticated) and the settings page's fallback picker for
// legacy vendors. Extending payouts to a new country is a one-line change
// in stripeConnectCountries.js.
router.get('/stripe-connect-countries', async (req, res) => {
  res.json({ countries: STRIPE_CONNECT_COUNTRIES });
});

const STRIPE_CONNECT_ALLOWED_ORIGINS = [
  'https://sell4life.com',
  'https://staging.sell4life.com',
];

router.post('/stripe/connect', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const requestedOrigin = req.body?.origin;
    const base = STRIPE_CONNECT_ALLOWED_ORIGINS.includes(requestedOrigin)
      ? requestedOrigin
      : 'https://sell4life.com';

    let accountId = vendor.stripeAccountId;
    if (!accountId) {
      // Stripe fixes an Express account's country permanently at creation —
      // it decides the expected bank-account format and ID-verification
      // rules, so we can't default this to GB for a non-UK vendor. Require
      // the vendor's real, validated country to be set first (via
      // PATCH /vendor/settings).
      if (!isStripeConnectCountry(vendor.country)) {
        return res.status(400).json({
          error: vendor.country
            ? `Payouts aren't set up for ${vendor.country} yet — please contact us.`
            : 'Please set your business country in Store Settings before connecting a bank account.',
        });
      }

      // Stripe rejects requesting `transfers` alone for a US individual
      // account ("You cannot request the transfers capability without the
      // card_payments capability for accounts in US") — confirmed directly
      // against the Stripe API, not documented anywhere obvious. GB doesn't
      // need it. We never actually charge cards on the vendor's own
      // connected account (separate charges and transfers model — buyer
      // charges always go through the platform's account), this capability
      // just has to be present for Stripe to allow US transfers at all.
      const capabilities = vendor.country === 'US'
        ? { card_payments: { requested: true }, transfers: { requested: true } }
        : { transfers: { requested: true } };

      const account = await stripe.accounts.create({
        type: 'express',
        country: vendor.country,
        email: req.user.email,
        capabilities,
        business_type: 'individual',
        metadata: { vendorId: String(vendor._id) },
      });
      accountId = account.id;
      vendor.stripeAccountId = accountId;
      await vendor.save();
    }

    const accountLink = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${base}/account/vendor/settings.html?stripe=refresh`,
      return_url: `${base}/account/vendor/settings.html?stripe=return`,
      type: 'account_onboarding',
    });

    res.json({ url: accountLink.url });
  } catch (err) {
    console.error('Stripe connect error:', err);
    res.status(500).json({ error: err.message || 'Could not start Stripe onboarding' });
  }
});

/* ======================================================
   FEE RATE — for client-side profit-margin estimates (e.g. the My Products
   hover panel). Real per-order fees can differ slightly (VAT, reserve
   holds), so the frontend labels anything built from this as an estimate.
====================================================== */
router.get('/fee-rate', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const normalCommissionRate = await resolveCommissionRateForOrder(req.vendor, new Date());
    const foundingStatus = await getFoundingSellerStatus(req.vendor);
    const commissionRate = foundingStatus.active ? foundingStatus.rate : normalCommissionRate;
    res.json({
      commissionRate,
      normalCommissionRate,
      stripePct: STRIPE_PCT,
      stripeFixed: STRIPE_FIXED,
      foundingSeller: foundingStatus.enrolled ? foundingStatus : null,
    });
  } catch (err) {
    console.error('[fee-rate]', err);
    res.status(500).json({ error: 'Failed to load fee rate' });
  }
});

/* ======================================================
   PRODUCTS
====================================================== */

router.get('/products', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const wantTrash = req.query.trashed === 'true';

    // Default: ALL non-trashed vendor products (active + draft + archived).
    // Frontend splits them into the correct tabs. ?trashed=true returns only Trash.
    const products = await Product.find({
      vendor: vendor._id,
      deletedAt: wantTrash ? { $ne: null } : null,
    }).sort({
      createdAt: -1,
    });

    res.json(products);
  } catch {
    res.status(500).json({
      error: 'Server error',
    });
  }
});

/* ======================================================
   GET SINGLE VENDOR PRODUCT (including drafts)
====================================================== */

router.get('/products/:id', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid product ID' });
    }

    const product = await Product.findOne({
      _id: req.params.id,
      vendor: vendor._id,
    }).select('+serialNumber');

    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    res.json({ ...product.toObject(), vendorFreeReturns: !!vendor.freeReturns });
  } catch (err) {
    console.error('VENDOR GET PRODUCT ERROR:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   CJ PRODUCT IMAGE FETCH
====================================================== */

// CJ product sync (images/videos/variant cjVid) now lives in a shared util —
// also used by the auto-sync-on-save hook in products.js and the periodic
// sweep worker, so all entry points behave identically.

// Bulk: stream NDJSON progress while syncing products from CJ.
// Body may include { ids: [...] } to sync only those products; without it,
// every product with a variant SKU is synced.
router.post('/products/bulk-fetch-cj-images', authMiddleware, requireApprovedVendor, requireTier('professional'), express.json(), async (req, res) => {
  const vendor = req.vendor;
  const rawCred = vendor.supplierCredentials?.cjdropshipping;
  if (!rawCred) return res.status(400).json({ error: 'No CJ credentials — go to Store Settings → Connect Supplier' });

  const requestedIds = Array.isArray(req.body?.ids)
    ? req.body.ids.filter(id => mongoose.Types.ObjectId.isValid(id))
    : [];
  // Explicit, one-click, selection-scoped bulk action — never triggered by
  // a routine sync. See the per-product /rematch-category route for why
  // this bypasses the "only fill when empty" guard.
  const forceCategory = req.body?.forceCategory === true;

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();

  // Stop processing if the client disconnects (Cancel button / closed tab)
  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  const send = obj => { if (!clientGone && !res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };

  try {
    const credential = decryptCredential(rawCred);

    const query = { vendor: vendor._id };
    if (requestedIds.length) query._id = { $in: requestedIds };
    // markupPct/shipIncluded/shippingCost/shippingOriginCountry/shippingScope/
    // shippingCountries/supplier were missing here — syncProductFromCj reads
    // all of them (shippingScope/shippingCountries via countriesForScope()),
    // and a restrictive .select() silently makes them undefined rather than
    // erroring, so the bulk sync path was quoting shipping for the wrong
    // (default GB/CN) market on every product regardless of its real scope,
    // while the single-product sync route (a plain findOne with no .select())
    // never had this problem.
    const allProducts = await Product.find(query)
      .select('_id name category subcategory variants images supplierUrl supplierVariantRef sku videoUrl videoUrl2 videoUrl3 videoUrl4 videoUrl5 stock stockZeroPendingSince markupPct shipIncluded shippingCost shippingOriginCountry shippingScope shippingCountries supplier').lean();

    // Target every product CJ-syncable via any of the paths
    // syncProductFromCj actually checks: a variant ref/SKU, OR (for a
    // single-SKU product with no variants at all) a top-level
    // supplierVariantRef/sku, OR a pasted supplierUrl.
    const targets = allProducts.filter(p =>
      (p.variants || []).some(v => v.supplierVariantRef || v.sku)
      || p.supplierVariantRef || p.sku || p.supplierUrl
    ).slice(0, 500);

    send({ type: 'start', total: targets.length });

    let updated = 0, failed = 0, skipped = 0;
    // Diagnostic aggregate — why category/variant-price/video sync is or
    // isn't filling in, across the whole run rather than one product at a
    // time. Not shown per-item (too noisy for a 100+ product bulk run).
    let noCjVariants = 0, sampleVideoApiDebug = null, noCategoryReturned = 0;
    let fallbackCount = 0, sampleCjSearchError = null, sampleCjSearchDebug = null;

    for (let i = 0; i < targets.length; i++) {
      if (clientGone) {
        console.log('[bulk-cj-images] client disconnected — stopping at %d/%d', i, targets.length);
        break;
      }
      const product = targets[i];
      send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'fetching' });

      // A product with no supplierUrl/cjVid does 2-3 sequential CJ API
      // calls of its own (list search, detail, freight quote) — back to
      // back across a large batch this exceeds CJ's ~1 req/s limit often
      // enough that some searches get silently rate-limited and read as
      // "not found" rather than retried, so genuinely matchable products
      // fall through to name-search or fail outright. A small fixed gap
      // between products (not needed within syncProductFromCj's own
      // retry-aware calls) keeps the whole run under that limit.
      if (i > 0) await new Promise(r => setTimeout(r, 300));

      const r = await syncProductFromCj(product, credential, { forceCategory });
      if (r.status === 'updated') {
        updated++;
        if (r.note === 'variant-fallback') {
          fallbackCount++;
          if (!sampleCjSearchError && r.cjSearchError) sampleCjSearchError = r.cjSearchError;
          if (!sampleCjSearchDebug && r.cjSearchDebug) sampleCjSearchDebug = r.cjSearchDebug;
        }
        if (r.variantMatchDebug?.cjVariantsFound === 0) noCjVariants++;
        if (!sampleVideoApiDebug && r.variantMatchDebug?.videoApi) sampleVideoApiDebug = r.variantMatchDebug.videoApi;
        if (!r.categoryDebug?.cjCategoryName) noCategoryReturned++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'updated', count: r.count, videos: r.videos, variantsSynced: r.variantsSynced, ...(r.shipping != null ? { shipping: r.shipping } : {}), ...(r.note ? { note: r.note } : {}), ...(forceCategory ? { category: r.categoryDebug?.matched?.category || null, subcategory: r.categoryDebug?.matched?.subcategory || null } : {}) });
      } else if (r.status === 'skipped') {
        skipped++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'skipped' });
      } else {
        failed++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'failed', reason: r.error });
      }
    }

    send({
      type: 'done', total: targets.length, updated, failed, skipped,
      debug: { noCjVariants, noCategoryReturned, sampleVideoApiDebug, fallbackCount, sampleCjSearchError, sampleCjSearchDebug },
    });
  } catch (err) {
    console.error('[bulk-cj-images]', err);
    send({ type: 'error', message: err.message });
  }
  res.end();
});

// Full CJ sync for a single product — saves images, videos, variant images,
// supplier name + URL to the DB (same behaviour as one bulk-sync iteration).
router.post('/products/:id/cj-sync', authMiddleware, requireApprovedVendor, requireTier('professional'), async (req, res) => {
  try {
    const vendor = req.vendor;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid product ID' });
    const product = await Product.findOne({ _id: req.params.id, vendor: vendor._id }).lean();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const rawCred = vendor.supplierCredentials?.cjdropshipping;
    if (!rawCred) return res.status(400).json({ error: 'No CJ credentials — go to Store Settings → Connect Supplier' });

    const credential = decryptCredential(rawCred);
    const r = await syncProductFromCj(product, credential);

    if (r.status === 'failed')  return res.status(404).json({ error: r.error || 'No match found on CJ', cjSearchDebug: r.cjSearchDebug || null });
    if (r.status === 'skipped') return res.status(400).json({ error: 'No CJ variant SKU found on this product' });
    return res.json({ ok: true, images: r.count, videos: r.videos, variantsSynced: r.variantsSynced, shipping: r.shipping ?? null, note: r.note || null, categoryDebug: r.categoryDebug || null, cjSearchError: r.cjSearchError || null, cjSearchDebug: r.cjSearchDebug || null });
  } catch (err) {
    console.error('[cj-sync]', err);
    return res.status(500).json({ error: 'CJ sync failed' });
  }
});

// Re-derives category/subcategory from CJ's current category name and
// overwrites whatever is stored — unlike the plain sync above, which never
// touches category/subcategory once both are set. Explicit, one-click,
// per-product only — never run automatically. For products that got a
// wrong auto-match before a categoryMatch.js fix landed.
// Purely internal — reads the product's own title, no CJ credentials or
// CJ link required, no external API call. Available to every vendor tier.
router.post('/products/:id/rematch-category', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid product ID' });
    const product = await Product.findOne({ _id: req.params.id, vendor: vendor._id }).lean();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const r = await rematchProductCategoryFromTitle(product, { force: true });
    if (r.status === 'no-match') {
      return res.status(422).json({ error: 'No confident category match for this product\'s title — leave it set manually.', matched: r.matched });
    }
    const updated = await Product.findById(product._id).select('category subcategory').lean();
    return res.json({ ok: true, category: updated.category, subcategory: updated.subcategory, matched: r.matched });
  } catch (err) {
    console.error('[rematch-category]', err);
    return res.status(500).json({ error: 'Category re-match failed' });
  }
});

// Bulk version of the above — same title-only, no-CJ matching, run over a
// selection (or every product) at once. Explicit, selection-scoped, never
// triggered automatically.
router.post('/products/bulk-rematch-category', authMiddleware, requireApprovedVendor, express.json(), async (req, res) => {
  const vendor = req.vendor;
  const requestedIds = Array.isArray(req.body?.ids)
    ? req.body.ids.filter(id => mongoose.Types.ObjectId.isValid(id))
    : [];

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();

  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  const send = obj => { if (!clientGone && !res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };

  try {
    const query = { vendor: vendor._id };
    if (requestedIds.length) query._id = { $in: requestedIds };
    const targets = await Product.find(query).select('_id name category subcategory').lean().limit(500);

    send({ type: 'start', total: targets.length });

    let updated = 0, failed = 0, skipped = 0;
    for (let i = 0; i < targets.length; i++) {
      if (clientGone) break;
      const product = targets[i];
      send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'fetching' });
      const beforeCat = product.category, beforeSub = product.subcategory;
      const r = await rematchProductCategoryFromTitle(product, { force: true });
      // Printed to the Render server log (not just the response) so results
      // can be copy-pasted as plain text for diagnosis — one line per
      // product, showing exactly what changed and the near-miss scores.
      console.log(`[bulk-rematch] "${product.name}" | was: ${beforeCat || '—'}/${beforeSub || '—'} | now: ${r.matched?.category || '—'}/${r.matched?.subcategory || '—'} | status: ${r.status} | top categories: ${JSON.stringify(r.matched?.debug?.categoryScores)} | top subcats: ${JSON.stringify(r.matched?.debug?.subcategoryScores)}`);
      if (r.status === 'updated') {
        updated++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'updated', category: r.matched.category, subcategory: r.matched.subcategory });
      } else if (r.status === 'no-match') {
        failed++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'failed' });
      } else {
        skipped++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'skipped' });
      }
    }

    send({ type: 'done', total: targets.length, updated, failed, skipped });
  } catch (err) {
    console.error('[bulk-rematch-category]', err);
    send({ type: 'error', message: err.message });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

// AI-generates title, short/full description, bullet points and
// category/subcategory from a product's existing title/description + its
// own already-synced photos (claude-sonnet-5, vision-enabled — see
// utils/aiListingGenerate.js). Same NDJSON streaming shape as
// bulk-rematch-category above; capped lower than that route's 500 since
// each item here does a vision call + long-form generation, not a single
// cheap classification.
router.post('/products/bulk-generate-listing', authMiddleware, requireApprovedVendor, express.json(), async (req, res) => {
  const vendor = req.vendor;
  const requestedIds = Array.isArray(req.body?.ids)
    ? req.body.ids.filter(id => mongoose.Types.ObjectId.isValid(id))
    : [];

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();

  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  const send = obj => { if (!clientGone && !res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };

  try {
    const query = { vendor: vendor._id };
    if (requestedIds.length) query._id = { $in: requestedIds };
    const targets = await Product.find(query)
      .select('_id name description images category subcategory active supplierTitle').lean().limit(100);

    send({ type: 'start', total: targets.length, activeCount: targets.filter(p => p.active).length });

    let updated = 0, failed = 0, skipped = 0;
    for (let i = 0; i < targets.length; i++) {
      if (clientGone) break;
      const product = targets[i];
      send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'fetching' });

      try {
        const generated = await generateProductListingAI(product);
        if (!generated) {
          skipped++;
          send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'skipped' });
          continue;
        }
        // Snapshot the pre-generation title once, so the vendor's edit page
        // can still show "which supplier product is this" after `name`
        // becomes a buyer-facing rewrite. Only set on the first generation —
        // re-running generation on an already-rewritten product must not
        // clobber the original with an already-rewritten title.
        if (!product.supplierTitle) {
          generated.supplierTitle = product.name;
        }
        // A fresh AI-written title makes the old CJ-derived slug (the
        // product page's URL) stale — regenerate it the same way the
        // manual-edit PATCH route already does, so the page's URL matches
        // what's actually shown on it, not the raw supplier title.
        if (generated.name !== product.name) {
          const baseSlug = generateSlug(generated.name);
          let uniqueSlug = baseSlug;
          let counter = 1;
          while (await Product.findOne({ slug: uniqueSlug, _id: { $ne: product._id } })) {
            uniqueSlug = `${baseSlug}-${counter}`;
            counter++;
          }
          generated.slug = uniqueSlug;
        }
        await Product.updateOne({ _id: product._id }, { $set: generated });
        updated++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'updated', ...generated });
      } catch (itemErr) {
        console.error(`[bulk-generate-listing] "${product.name}":`, itemErr.message);
        failed++;
        send({ type: 'progress', n: i + 1, total: targets.length, name: product.name, status: 'failed', reason: itemErr.message });
      }
    }

    send({ type: 'done', total: targets.length, updated, failed, skipped });
  } catch (err) {
    console.error('[bulk-generate-listing]', err);
    send({ type: 'error', message: err.message });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

router.get('/products/:id/cj-images', authMiddleware, requireApprovedVendor, requireTier('professional'), async (req, res) => {
  try {
    const vendor  = req.vendor;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid product ID' });
    const product = await Product.findOne({ _id: req.params.id, vendor: vendor._id });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const vid = (product.variants || []).map(v => v.supplierVariantRef || v.sku).find(Boolean);
    if (!vid) return res.status(400).json({ error: 'No CJ variant ID found on this product' });

    const rawCred = vendor.supplierCredentials?.cjdropshipping;
    if (!rawCred) return res.status(400).json({ error: 'No CJ credentials — go to Store Settings → Connect Supplier' });

    const credential = decryptCredential(rawCred);
    const result = await cjGetProductImages(vid, product.name, credential);
    if (!result?.images?.length) {
      return res.status(404).json({ error: result?.error || 'CJ returned no images', debug: result?.debug });
    }

    return res.json({ images: result.images });
  } catch (err) {
    console.error('[cj-images]', err);
    return res.status(500).json({ error: 'Failed to fetch images from CJ' });
  }
});

/* ======================================================
   CHECK UK SHIPPING AVAILABILITY — ON DEMAND, ONE VENDOR
   Vendor-triggered version of the admin sweep — scoped to just their own
   catalog so a vendor doesn't wait for the automatic 24h worker cycle
   after connecting CJ or importing new products.
====================================================== */
router.post('/products/check-cj-shipping', authMiddleware, requireApprovedVendor, requireTier('professional'), async (req, res) => {
  try {
    const vendor = req.vendor;
    if (!vendor.supplierCredentials?.cjdropshipping) {
      return res.status(400).json({ error: 'No CJ credentials — go to Store Settings → Connect Supplier' });
    }

    const COOLDOWN_MS = 5 * 60 * 1000;
    if (vendor.lastUkShippingCheckAt && Date.now() - new Date(vendor.lastUkShippingCheckAt).getTime() < COOLDOWN_MS) {
      const waitSec = Math.ceil((COOLDOWN_MS - (Date.now() - new Date(vendor.lastUkShippingCheckAt).getTime())) / 1000);
      return res.status(429).json({ error: `Please wait ${waitSec}s before checking again` });
    }

    await Vendor.findByIdAndUpdate(vendor._id, { lastUkShippingCheckAt: new Date() });
    const summary = await checkUkShippingForOneVendor(vendor);
    return res.json(summary);
  } catch (err) {
    console.error('[check-cj-shipping]', err);
    return res.status(500).json({ error: 'Failed to check UK shipping' });
  }
});

/* ======================================================
   CSV PRODUCT IMPORT
====================================================== */

router.post('/products/import', authMiddleware, requireApprovedVendor, requireTier('refurbished'), express.text({ type: 'text/csv', limit: '2mb' }), async (req, res) => {
  try {
    const vendor = req.vendor;
    const raw = req.body;
    // Backfill mode — only ever touches shippingOriginCountry on products
    // that already exist (matched by name), never price/stock/shippingCost
    // and never creates new products. For re-running an already-imported
    // CSV just to pick up real warehouse data without resetting any price
    // a vendor may have manually adjusted since the original import.
    const originOnly = req.query.originOnly === '1';

    // Refurbished sellers can import their own spreadsheets, but CJ
    // Dropshipping stays Professional+ by design: no CJ export format, no
    // supplier links, no warehouse backfill for them.
    const cjAllowed = ['professional', 'enterprise'].includes(vendor.type);
    if (originOnly && !cjAllowed) {
      return res.status(403).json({ error: 'This feature requires a professional vendor account or higher.' });
    }

    if (!raw || typeof raw !== 'string') {
      return res.status(400).json({ error: 'No CSV data received' });
    }

    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) {
      return res.status(400).json({ error: 'CSV must have a header row and at least one product row' });
    }

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/\s+/g, ''));

    // Remap CJ Dropshipping column names to sell4life equivalents
    const CJ_ALIASES = {
      'producttitle':        'name',
      'productbaseprice($)': 'costprice',
      'shippingfee($)':      'shippingcost',
      'productimage':        'image1',
      'specification':       'description',
      'shippingfrom':        'shippingorigincountry',
    };
    if (!cjAllowed) {
      if (headers.some(h => CJ_ALIASES[h])) {
        return res.status(403).json({ error: 'CJ Dropshipping exports need a Professional seller account. Use your own CSV with columns like name, price, stock.' });
      }
      for (let i = 0; i < headers.length; i++) {
        if (['suppliervariantref', 'supplierurl', 'suppliername'].includes(headers[i])) headers[i] = '';
      }
      if (!headers.includes('price')) {
        return res.status(400).json({ error: 'Missing required column: price' });
      }
    } else {
      for (let i = 0; i < headers.length; i++) {
        if (CJ_ALIASES[headers[i]]) headers[i] = CJ_ALIASES[headers[i]];
      }
    }

    if (!headers.includes('name')) {
      return res.status(400).json({ error: 'Missing required column: name (or Product Title for CJ exports)' });
    }
    if (!headers.includes('price') && !headers.includes('costprice')) {
      return res.status(400).json({ error: 'Missing required column: price (or Product Base Price for CJ exports)' });
    }

    function parseRow(line) {
      const values = [];
      let cur = '';
      let inQuote = false;
      for (const ch of line) {
        if (ch === '"') { inQuote = !inQuote; continue; }
        if (ch === ',' && !inQuote) { values.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      values.push(cur.trim());
      return values;
    }

    function col(row, name) {
      const idx = headers.indexOf(name);
      return idx >= 0 ? (row[idx] || '').trim() : '';
    }

    // Accepts either an ISO code already (from vendor-tools.js's own CSV
    // converter, which normalizes before writing) or common raw text CJ's
    // export itself uses (from a vendor uploading a raw CJ CSV directly).
    // Unrecognized text is left out rather than guessed — the product.js
    // schema default ('CN') is the safe fallback either way.
    function normalizeShippingOrigin(raw) {
      const s = String(raw || '').trim().toUpperCase();
      if (!s) return '';
      if (['CN', 'CHINA'].includes(s)) return 'CN';
      if (['US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA'].includes(s)) return 'US';
      if (['GB', 'UK', 'UNITED KINGDOM', 'BRITAIN', 'GREAT BRITAIN'].includes(s)) return 'GB';
      if (['DE', 'GERMANY'].includes(s)) return 'DE';
      return /^[A-Z]{2}$/.test(s) ? s : '';
    }

    const created = [];
    const updated = [];
    const skipped = [];

    // Parse all data rows, group by product name
    const groups = new Map();
    for (let i = 1; i < lines.length; i++) {
      const row = parseRow(lines[i]);
      const name = col(row, 'name');
      if (!name) { skipped.push({ row: i + 1, reason: 'Missing name' }); continue; }
      const key = name.toLowerCase().trim();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ row, lineNum: i + 1 });
    }

    for (const entries of groups.values()) {
      const firstRow = entries[0].row;
      const name     = col(firstRow, 'name');

      let price = parseFloat(col(firstRow, 'price'));
      if (!Number.isFinite(price) || price < 0) {
        // CJ imports have no price column — use costprice as a placeholder;
        // vendor applies markup via the bulk panel before activating
        const costFallback = parseFloat(col(firstRow, 'costprice'));
        if (Number.isFinite(costFallback) && costFallback >= 0) {
          price = costFallback;
        } else {
          entries.forEach(e => skipped.push({ row: e.lineNum, reason: 'Invalid price' }));
          continue;
        }
      }

      // Collect images: product-level images (image2–image20 from first row) first
      // so images[0] is the main product photo, then variant SKU images (image1 per row)
      const addedImgs = new Set();
      const images = [];
      const _prodImgKeys = Array.from({ length: 19 }, (_, i) => `image${i + 2}`);
      _prodImgKeys.forEach(k => {
        const v = col(entries[0].row, k);
        if (v && !addedImgs.has(v)) { addedImgs.add(v); images.push(v); }
      });
      for (const e of entries) {
        const v = col(e.row, 'image1');
        if (v && !addedImgs.has(v)) { addedImgs.add(v); images.push(v); }
      }

      // Build variants when multiple rows share the same product name
      const hasAttrValue = (r) =>
        col(r, 'variant') || col(r, 'attr1value') || col(r, 'attr2value') || col(r, 'attr3value');
      const makeVariants = entries.length > 1 || entries.some(e => hasAttrValue(e.row));
      const variants = makeVariants ? entries.map(e => {
        const r = e.row;
        const vPrice = parseFloat(col(r, 'price'));

        const attributes = {};
        const legacyVariant = col(r, 'variant');
        if (legacyVariant) attributes.Variant = legacyVariant;
        const attr1Name  = col(r, 'attr1name');
        const attr1Value = col(r, 'attr1value');
        if (attr1Name && attr1Value) attributes[attr1Name] = attr1Value;
        const attr2Name  = col(r, 'attr2name');
        const attr2Value = col(r, 'attr2value');
        if (attr2Name && attr2Value) attributes[attr2Name] = attr2Value;
        const attr3Name  = col(r, 'attr3name');
        const attr3Value = col(r, 'attr3value');
        if (attr3Name && attr3Value) attributes[attr3Name] = attr3Value;

        return {
          attributes,
          price:  Number.isFinite(vPrice) ? vPrice : price,
          stock:  parseInt(col(r, 'stock'), 10) || 0,
          sku:    col(r, 'sku'),
          image:  col(r, 'image1') || '',
          color:  '',
          supplierVariantRef: col(r, 'suppliervariantref'),
        };
      }) : [];

      const totalStock = variants.length
        ? variants.reduce((s, v) => s + v.stock, 0)
        : (parseInt(col(firstRow, 'stock'), 10) || 0);

      try {
        const supplierRef  = col(firstRow, 'suppliervariantref');
        const supplierUrl  = col(firstRow, 'supplierurl');
        const supplierName = col(firstRow, 'suppliername');
        const baseCost     = parseFloat(col(firstRow, 'costprice'));
        const costPrice    = Number.isFinite(baseCost) ? baseCost : undefined;
        const rawMarkupPct = parseFloat(col(firstRow, 'markuppct'));
        const markupPct    = Number.isFinite(rawMarkupPct) && rawMarkupPct >= 0 ? rawMarkupPct : undefined;
        const shipIncluded = col(firstRow, 'shipincluded') === 'true';
        const shippingOriginCountry = normalizeShippingOrigin(col(firstRow, 'shippingorigincountry'));

        // If a product with this name already exists for this vendor, update it in place
        // (preserving slug, active status) rather than creating a duplicate.
        // Include deletedAt: null so trashed products are treated as "not found" and
        // re-imported as new, rather than silently updated while remaining in the trash.
        // Exact name is tried first (unchanged default behavior); a
        // re-exported CJ CSV can shift whitespace/capitalization on the
        // title even when it's genuinely the same product, so a
        // case-insensitive/trimmed name match is tried next, then finally
        // a match on the CJ variant id itself (the one thing that
        // shouldn't change between exports) — this is what actually lets
        // originOnly backfills find products a plain exact-name match
        // would otherwise skip as "not found".
        let existing = await Product.findOne({ vendor: vendor._id, name, deletedAt: null });
        if (!existing) {
          const trimmedName = name.trim();
          existing = await Product.findOne({
            vendor: vendor._id,
            deletedAt: null,
            name: new RegExp(`^${trimmedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
          });
        }
        if (!existing && supplierRef) {
          existing = await Product.findOne({
            vendor: vendor._id,
            deletedAt: null,
            $or: [
              { supplierVariantRef: supplierRef },
              { 'variants.supplierVariantRef': supplierRef },
              { 'variants.cjVid': supplierRef },
            ],
          });
        }

        if (originOnly) {
          if (!existing) {
            entries.forEach(e => skipped.push({ row: e.lineNum, reason: 'Product not found — origin-only mode never creates new products' }));
            continue;
          }
          if (!shippingOriginCountry) {
            entries.forEach(e => skipped.push({ row: e.lineNum, reason: 'No recognizable shipping origin in this row' }));
            continue;
          }
          await Product.updateOne({ _id: existing._id }, { $set: { shippingOriginCountry } });
          updated.push(existing._id);
          continue;
        }

        if (existing) {
          const updateFields = {
            price,
            shippingCost: parseFloat(col(firstRow, 'shippingcost')) || 0,
            stock:        totalStock,
            trackInventory: totalStock > 0,
            shipIncluded,
            ...(Number.isFinite(costPrice)    ? { costPrice }    : {}),
            ...(markupPct !== undefined        ? { markupPct }    : {}),
            ...(variants.length                ? { variants }     : {}),
            ...(images.length                  ? { images }       : {}),
            ...(col(firstRow, 'description')   ? { description: col(firstRow, 'description') }          : {}),
            ...(col(firstRow, 'category')      ? { category:    col(firstRow, 'category').toLowerCase() }    : {}),
            ...(col(firstRow, 'subcategory')   ? { subcategory: col(firstRow, 'subcategory').toLowerCase() } : {}),
            ...(parseFloat(col(firstRow, 'compareprice')) ? { comparePrice: parseFloat(col(firstRow, 'compareprice')) } : {}),
            ...(col(firstRow, 'sku')           ? { sku: col(firstRow, 'sku') }         : {}),
            ...(supplierName                   ? { supplier: supplierName }             : {}),
            ...(supplierUrl                    ? { supplierUrl }                        : {}),
            // Only meaningful for a single-SKU import — variants[] above
            // already carries its own per-variant supplierVariantRef when
            // variants exist, so this would otherwise just be a stale,
            // never-read top-level value once a product has real variants.
            ...(supplierRef && !variants.length ? { supplierVariantRef: supplierRef }   : {}),
            ...(shippingOriginCountry           ? { shippingOriginCountry }              : {}),
          };
          await Product.updateOne({ _id: existing._id }, { $set: updateFields });
          updated.push(existing._id);
        } else {
          const baseSlug = name.toLowerCase().trim().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-');
          let slug = baseSlug;
          let slugCounter = 1;
          while (await Product.findOne({ slug })) { slug = `${baseSlug}-${slugCounter++}`; }

          const product = new Product({
            vendor:       vendor._id,
            name,
            slug,
            description:  col(firstRow, 'description'),
            price,
            comparePrice: parseFloat(col(firstRow, 'compareprice')) || undefined,
            shippingCost: parseFloat(col(firstRow, 'shippingcost')) || 0,
            costPrice:    Number.isFinite(costPrice) ? costPrice : undefined,
            markupPct,
            shipIncluded,
            ...(shippingOriginCountry ? { shippingOriginCountry } : {}),
            stock:        totalStock,
            trackInventory: totalStock > 0,
            category:     col(firstRow, 'category').toLowerCase(),
            subcategory:  col(firstRow, 'subcategory').toLowerCase(),
            sku:          col(firstRow, 'sku'),
            images,
            variants,
            active: false,
            supplier:     supplierName || undefined,
            supplierUrl:  supplierUrl || undefined,
            ...(supplierRef && !variants.length ? { supplierVariantRef: supplierRef } : {}),
          });
          await product.save();
          created.push(product._id);
        }
      } catch (rowErr) {
        entries.forEach(e => skipped.push({ row: e.lineNum, reason: rowErr.message || 'Save failed' }));
      }
    }

    res.json({
      created:        created.length,
      updated:        updated.length,
      skipped:        skipped.length,
      skippedDetails: skipped,
    });
  } catch (err) {
    console.error('CSV IMPORT ERROR:', err);
    res.status(500).json({ error: 'Import failed' });
  }
});

/* ======================================================
   SUPPLIER CREDENTIAL MANAGEMENT
====================================================== */

// GET /supplier/providers — list all registered providers + configured status
router.get('/supplier/providers', authMiddleware, requireApprovedVendor, async (req, res) => {
  const creds = req.vendor.supplierCredentials || {};
  const providers = listProviders().map(p => ({
    providerName:     p.providerName,
    displayName:      p.displayName,
    credentialSchema: p.credentialSchema || null,
    configured:       !!(creds[p.providerName]),
  }));
  res.json({ providers });
});

// POST /supplier/credentials — save encrypted credentials for a provider
// Body: { providerName, token } (single string) OR { providerName, credentials: { key: value, ... } }
router.post('/supplier/credentials', authMiddleware, requireApprovedVendor, express.json(), async (req, res) => {
  try {
    const { providerName, token, credentials } = req.body;
    // credentials = object with multiple fields; token = legacy single string
    const credValue = credentials ? JSON.stringify(credentials) : token?.trim();
    if (!providerName || !credValue) {
      return res.status(400).json({ error: 'providerName and credentials are required' });
    }
    if (!getProvider(providerName)) {
      return res.status(400).json({ error: 'Unknown provider' });
    }

    const vendor = await Vendor.findById(req.vendor._id);
    const creds  = vendor.supplierCredentials || {};
    creds[providerName] = encryptCredential(credValue);
    await Vendor.findByIdAndUpdate(vendor._id, { supplierCredentials: creds });
    res.json({ ok: true });
  } catch (err) {
    console.error('Supplier credentials save error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /supplier/credentials/:provider — remove credentials for a provider
router.delete('/supplier/credentials/:provider', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const { provider } = req.params;
    const vendor = await Vendor.findById(req.vendor._id);
    const creds  = vendor.supplierCredentials || {};
    delete creds[provider];
    await Vendor.findByIdAndUpdate(vendor._id, { supplierCredentials: creds });
    res.json({ ok: true });
  } catch (err) {
    console.error('Supplier credentials delete error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   SUPPLIER SHIPPING COST LOOKUP
====================================================== */

// POST /supplier/shipping-lookup
// Body: { items: [{ supplierVariantRef, rowIndex }], destinationCountry, providerName }
// Returns per-item shipping costs (USD) using the vendor's stored credentials.
// Results are cached 24 h in the shared registry cache.
router.post('/supplier/shipping-lookup', authMiddleware, requireApprovedVendor, express.json(), async (req, res) => {
  try {
    const { items, destinationCountry = 'GB', providerName } = req.body;

    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'items array required' });
    }
    if (!providerName) {
      return res.status(400).json({ error: 'providerName required' });
    }

    const provider = getProvider(providerName);
    if (!provider) {
      return res.status(400).json({ error: 'Unknown provider' });
    }

    const encryptedToken = req.vendor.supplierCredentials?.[providerName];
    console.log('[shipping-lookup] provider=%s items=%d hasToken=%s firstRef=%s dest=%s',
      providerName, items.length, !!encryptedToken,
      items[0]?.supplierVariantRef ?? 'NONE', destinationCountry);
    if (!encryptedToken) {
      return res.status(400).json({ error: `${providerName} not configured — save your API token in Store Settings first` });
    }

    const token = decryptCredential(encryptedToken);

    const results = [];
    for (const item of items) {
      // startCountryCode: the product's real stock warehouse when the
      // vendor's CSV/tool mapped one (e.g. from CJ's "Shipping From"
      // column) — defaults to 'CN' inside getShippingCost when omitted,
      // same as every other caller.
      const { supplierVariantRef, rowIndex, startCountryCode } = item;
      const result = await provider.getShippingCost(
        { supplierVariantRef, destinationCountry, quantity: 1, ...(startCountryCode ? { startCountryCode } : {}) },
        token
      );
      results.push({ rowIndex, supplierVariantRef, result });
    }

    res.json({ results });
  } catch (err) {
    console.error('Shipping lookup error:', err);
    res.status(500).json({ error: 'Shipping lookup failed' });
  }
});

/* ======================================================
   PENDING ORDER COUNT (for sidebar badge)
====================================================== */

router.get('/orders/pending-count', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = await getVendor(req);
    if (!vendor) return res.status(403).json({ error: 'Vendor not found' });

    const count = await Order.countDocuments({
      paymentStatus: 'paid',
      items: {
        $elemMatch: {
          vendorId: vendor._id,
          status: 'Pending',
        },
      },
    });

    res.json({ count });
  } catch (err) {
    console.error('Pending count error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET ORDERS
====================================================== */

router.get('/orders', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = await getVendor(req);

    if (!vendor) {
      return res.status(403).json({
        error: 'Vendor profile not found',
      });
    }

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;

    const filter = {
      vendorOrders: {
        $elemMatch: {
          vendorId: vendor._id,
        },
      },
    };

    if (q) {
      let search = q.trim();

      if (search.toUpperCase().startsWith('S4L-')) {
        search = search.slice(4);
      }
      search = escapeRegex(search);

      const users = await User.find({
        email: {
          $regex: search,
          $options: 'i',
        },
      }).select('_id');

      const userIds = users.map((u) => u._id);

      filter.$or = [
        {
          shortId: {
            $regex: search,
            $options: 'i',
          },
        },

        ...(userIds.length ? [{ user: { $in: userIds } }] : []),
      ];
    }

    const ordersRaw = await Order.find(filter).populate('user', 'email').sort({
      createdAt: -1,
    });

    const orders = ordersRaw.map((order) => {
      const vendorOrder = order.vendorOrders.find(
        (vo) => String(vo.vendorId) === String(vendor._id)
      );

      const derivedVendorStatus = getDerivedVendorStatus(vendorOrder, order.items || []);

      const obj = order.toObject();
      // Serials are private to the seller of each item.
      obj.items = (obj.items || []).map((i) => {
        if (String(i.vendorId) === String(vendor._id)) return i;
        const { shippedSerial, returnSerial, returnIssue, ...rest } = i;
        return rest;
      });
      return {
        ...obj,

        status: derivedVendorStatus,

        refundScheduledAt: vendorOrder?.refundScheduledAt || null,

        allowedActions: buildVendorAllowedActions(order, vendor._id),
      };
    });

    let filteredOrders = orders;

    if (status && status !== 'all') {
      if (status === 'active') {
        filteredOrders = orders.filter((o) =>
          ['Pending', 'Processing', 'Shipped', 'Partially Delivered'].includes(o.status)
        );
      } else if (status === 'issues') {
        filteredOrders = orders.filter((o) =>
          ['Cancel Requested', 'Return Requested', 'Return Approved'].includes(o.status)
        );
      } else if (status === 'completed') {
        filteredOrders = orders.filter((o) =>
          ['Delivered', 'Returned', 'Cancelled', 'Refund Scheduled', 'Refunded'].includes(o.status)
        );
      } else {
        filteredOrders = orders.filter((o) => o.status === status);
      }
    }

    // For a non-GB vendor, the frontend replaces every £ figure on this
    // page with the converted amount in their real currency.
    const { currency: ordCurrency, rate: ordRate, symbol: ordSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = ordCurrency !== 'GBP' ? { currency: ordCurrency, rate: ordRate, symbol: ordSymbol } : null;

    res.json({ orders: filteredOrders, displayCurrency });
  } catch (err) {
    console.error('Vendor orders fetch error:', err);

    res.status(500).json({
      error: 'Server error',
    });
  }
});

/* ======================================================
   GET SINGLE ORDER
====================================================== */

router.get('/orders/:id', authMiddleware, requireVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({
      error: 'Invalid order id',
    });
  }

  try {
    const vendor = await getVendor(req);

    if (!vendor) {
      return res.status(403).json({
        error: 'Vendor profile not found',
      });
    }

    const order = await Order.findById(req.params.id).populate('user', 'email');

    if (!order) {
      return res.status(404).json({
        error: 'Order not found',
      });
    }

    const vendorOrder = order.vendorOrders.find((vo) => String(vo.vendorId) === String(vendor._id));

    if (!vendorOrder) {
      return res.status(403).json({
        error: 'Not your order',
      });
    }

    const { currency: ordCurrency, rate: ordRate, symbol: ordSymbol } = await resolvePayoutCurrency(vendor.country);
    const displayCurrency = ordCurrency !== 'GBP' ? { currency: ordCurrency, rate: ordRate, symbol: ordSymbol } : null;

    // Serial numbers: this seller sees only their own items' serials, and
    // for items with none recorded yet, the listing's own Serial Number
    // (one-off items) is offered as a pre-fill.
    const orderObj = order.toObject();
    const needPrefill = orderObj.items.filter((i) => String(i.vendorId) === String(vendor._id) && !i.shippedSerial?.number && i.productId);
    const listingSerials = needPrefill.length
      ? new Map((await Product.find({ _id: { $in: needPrefill.map((i) => i.productId) }, vendor: vendor._id }).select('+serialNumber').lean())
          .filter((p) => p.serialNumber).map((p) => [String(p._id), p.serialNumber]))
      : new Map();
    orderObj.items = orderObj.items.map((i) => {
      if (String(i.vendorId) !== String(vendor._id)) { const { shippedSerial, returnSerial, returnIssue, ...rest } = i; return rest; }
      const ls = !i.shippedSerial?.number && listingSerials.get(String(i.productId));
      return ls ? { ...i, listingSerial: ls } : i;
    });

    res.json({
      ...orderObj,

      status: getDerivedVendorStatus(vendorOrder, order.items),

      refundScheduledAt: vendorOrder.refundScheduledAt || null,

      allowedActions: buildVendorAllowedActions(order, vendor._id),
      displayCurrency,
    });
  } catch (err) {
    console.error('Vendor order fetch error:', err);

    res.status(500).json({
      error: 'Server error',
    });
  }
});

/* ======================================================
   GET VENDOR STATUS
====================================================== */

// Enterprise vendors retrieve their API key
router.get('/api-key', authMiddleware, requireApprovedVendor, requireTier('enterprise'), async (req, res) => {
  res.json({ apiKey: req.vendor.apiKey || null });
});

// Generate or regenerate API key
router.post('/api-key/generate', authMiddleware, requireApprovedVendor, requireTier('enterprise'), async (req, res) => {
  try {
    const { randomBytes } = await import('crypto');
    const apiKey = 's4l_' + randomBytes(24).toString('hex');
    await req.vendor.updateOne({ apiKey });
    res.json({ apiKey });
  } catch (err) {
    console.error('API key generation error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', authMiddleware, async (req, res) => {
  try {
    const vendor = await Vendor.findOne({ userId: req.user._id })
      .select('-taxInfo')
      .sort({ createdAt: -1 });

    // Same display-only currency every other vendor-facing page uses — a
    // US vendor sees dollar everywhere they touch money on their own
    // pages, exposed here too so pages that only call /me (e.g. Add/Edit
    // Product) don't need a second request just for this.
    let displayCurrency = null;
    if (vendor?.country) {
      const { currency, rate, symbol } = await resolvePayoutCurrency(vendor.country);
      displayCurrency = currency !== 'GBP' ? { currency, rate, symbol } : null;
    }

    res.json({
      isVendor: !!vendor,
      vendor: vendor || null,
      displayCurrency,
    });
  } catch (err) {
    console.error('Vendor /me error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   VENDOR SUPPORT — separate inbox from the public buyer
   contact form (routes/contact.js -> support@sell4life.com),
   so support can tell at a glance whether a message is from
   a buyer or a seller. Authenticated (authMiddleware) and
   already rate-limited by the sitewide vendorLimiter mounted
   on /api/vendor in server.js — no separate limiter/honeypot
   needed for a route only a signed-in vendor can reach.
====================================================== */
router.post('/support', authMiddleware, async (req, res) => {
  try {
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const orderNumber = typeof req.body?.orderNumber === 'string' ? req.body.orderNumber.trim() : '';

    if (!subject || !message) {
      return res.status(400).json({ error: 'Please fill in a subject and message.' });
    }
    if (message.length > 2000) {
      return res.status(400).json({ error: 'Message is too long (max 2000 characters).' });
    }

    const vendor = await Vendor.findOne({ userId: req.user._id }).sort({ createdAt: -1 });
    const storeName = vendor?.storeName || 'Unknown store';
    const storeSlug = vendor?.storeSlug || 'unknown';

    await sendMail({
      to: 'vendors@sell4life.com',
      subject: `Vendor support: ${storeName} (@${storeSlug}) — ${subject}`,
      html: `
        <p><strong>Store:</strong> ${vendorEscHtml(storeName)} (@${vendorEscHtml(storeSlug)})</p>
        <p><strong>Account email:</strong> ${vendorEscHtml(req.user.email)}</p>
        ${orderNumber ? `<p><strong>Order number:</strong> ${vendorEscHtml(orderNumber)}</p>` : ''}
        <p><strong>Message:</strong></p>
        <p>${vendorEscHtml(message).replace(/\n/g, '<br />')}</p>
      `,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Vendor support error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Minimal inline escaper for the vendor support email template above —
// server-side, no window.escHtml here (same reasoning as routes/contact.js).
function vendorEscHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ======================================================
   GET TAX INFO (masked)
====================================================== */

router.get('/tax-info', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.vendor._id);
    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    const taxInfoCompleted = !!vendor.taxInfoCompletedAt;
    let taxInfoSummary = null;

    if (taxInfoCompleted && vendor.taxInfo?.taxIdValue) {
      try {
        const { decrypt, maskTaxId } = await import('../utils/taxInfoCrypto.js');
        taxInfoSummary = {
          maskedTaxId:  maskTaxId(decrypt(vendor.taxInfo.taxIdValue)),
          taxIdType:    vendor.taxInfo.taxIdType || null,
          maskedVatId:  vendor.taxInfo.vatId ? maskTaxId(decrypt(vendor.taxInfo.vatId)) : null,
          confirmedAt:  vendor.taxInfo.confirmedAt || null,
        };
      } catch (cryptoErr) {
        console.warn('[hmrc] tax-info decrypt failed:', cryptoErr.message);
      }
    }

    res.json({
      country:          vendor.country || null,
      reportingStatus:  vendor.reportingStatus || 'none',
      hmrcReporting:    vendor.hmrcReporting || {},
      taxInfoCompleted,
      taxInfoCompletedAt: vendor.taxInfoCompletedAt || null,
      taxInfo: taxInfoSummary,
    });
  } catch (err) {
    console.error('Tax info GET error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   POST TAX INFO (encrypt and save)
====================================================== */

router.post('/tax-info', authMiddleware, requireVendor, async (req, res) => {
  try {
    const {
      legalName, dateOfBirth,
      addrLine1, addrLine2, addrCity, addrPostcode, addrCountry,
      taxIdType, taxIdValue, vatId,
    } = req.body;

    const REQUIRED = { legalName, addrLine1, addrCity, addrPostcode, addrCountry, taxIdType, taxIdValue };
    const missing = Object.entries(REQUIRED)
      .filter(([, v]) => !String(v || '').trim())
      .map(([k]) => k);
    if (missing.length) {
      return res.status(400).json({ error: `Missing required fields: ${missing.join(', ')}` });
    }

    // ni/utr — UK/HMRC. tin — EU/DAC7 tax identification number.
    const VALID_TYPES = ['ni', 'utr', 'tin', 'other'];
    if (!VALID_TYPES.includes(String(taxIdType).trim().toLowerCase())) {
      return res.status(400).json({ error: `taxIdType must be one of: ${VALID_TYPES.join(', ')}` });
    }

    const { encrypt } = await import('../utils/taxInfoCrypto.js');

    const now = new Date();
    await Vendor.findByIdAndUpdate(req.vendor._id, {
      taxInfo: {
        legalName:    encrypt(String(legalName).trim()),
        dateOfBirth:  dateOfBirth ? encrypt(String(dateOfBirth).trim()) : null,
        addrLine1:    encrypt(String(addrLine1).trim()),
        addrLine2:    addrLine2 ? encrypt(String(addrLine2).trim()) : null,
        addrCity:     encrypt(String(addrCity).trim()),
        addrPostcode: encrypt(String(addrPostcode).trim()),
        addrCountry:  encrypt(String(addrCountry).trim()),
        taxIdType:    String(taxIdType).trim().toLowerCase(),
        taxIdValue:   encrypt(String(taxIdValue).trim()),
        vatId:        vatId ? encrypt(String(vatId).trim()) : null,
        confirmedAt:  now,
      },
      taxInfoCompletedAt: now,
    });

    // Older stores opened before signup asked for it: take the owner's
    // identity from the tax form (used only for staff/seller matching).
    if (dateOfBirth) {
      try {
        const has = await Vendor.exists({ _id: req.vendor._id, 'identity.identityKey': { $ne: null } });
        const d = parseDateOfBirth(dateOfBirth, { minAge: 0 });
        if (!has && d.ok) {
          await Vendor.updateOne({ _id: req.vendor._id }, { $set: { identity: buildSellerIdentity({ legalName: String(legalName).trim(), dateOfBirth: d.value }, 'tax-form') } });
        }
      } catch (e) {
        console.error('Seller identity from tax form not saved:', e.message);
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Tax info POST error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   UPDATE STORE SETTINGS
====================================================== */

router.patch('/settings', authMiddleware, requireVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const { storeName, storeSlug, storeDescription, storeLogo, storeBanner, freeReturns, country } = req.body;

    const update = {};

    if (storeName !== undefined) {
      const name = String(storeName).trim();
      if (!name) return res.status(400).json({ error: 'Store name cannot be empty' });
      update.storeName = name;
    }

    if (storeSlug !== undefined) {
      const raw = String(storeSlug).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      if (!raw) return res.status(400).json({ error: 'Invalid store slug' });
      const conflict = await Vendor.findOne({ storeSlug: raw, _id: { $ne: vendor._id } });
      if (conflict) return res.status(409).json({ error: 'That store URL is already taken' });
      update.storeSlug = raw;
    }

    if (storeDescription !== undefined) update.storeDescription = String(storeDescription).trim();
    if (storeLogo !== undefined)        update.storeLogo = String(storeLogo).trim();
    if (storeBanner !== undefined)      update.storeBanner = String(storeBanner).trim();
    // NOTE: vendor tier ("type") is intentionally NOT settable here, and never
    // changes in place at all — it gates tier-restricted features and the
    // commission rate, and switching tier is a new seller account, not an edit.
    if (freeReturns !== undefined) update.freeReturns = !!freeReturns;

    if (country !== undefined) {
      // Locked once a Stripe account exists — Stripe fixes an Express
      // account's country permanently at creation, so changing it here
      // afterward wouldn't do anything and would just be misleading.
      if (vendor.stripeAccountId) {
        return res.status(400).json({ error: 'Your business country is locked once a bank account is connected.' });
      }
      const code = String(country).trim().toUpperCase();
      if (!isStripeConnectCountry(code)) {
        return res.status(400).json({ error: `We don't yet support payouts to ${code || 'that country'}.` });
      }
      update.country = code;
    }

    if (!Object.keys(update).length) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    const updated = await Vendor.findByIdAndUpdate(vendor._id, update, { new: true });
    res.json({ success: true, vendor: updated });
  } catch (err) {
    console.error('Vendor settings update error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   UPDATE VAT STATUS
====================================================== */

router.patch('/vat', authMiddleware, requireVendor, async (req, res) => {
  try {
    const { vatRegistered, vatNumber } = req.body;

    if (typeof vatRegistered !== 'boolean') {
      return res.status(400).json({ error: 'vatRegistered must be a boolean' });
    }

    // Validate VAT number format if registering
    let cleanVatNumber = '';
    if (vatRegistered) {
      const raw = (vatNumber || '').trim().toUpperCase().replace(/\s/g, '');
      const numericPart = raw.startsWith('GB') ? raw.slice(2) : raw;
      if (numericPart && !/^\d{9}(\d{3})?$/.test(numericPart)) {
        return res.status(400).json({ error: 'Invalid UK VAT number. Format: GB123456789' });
      }
      cleanVatNumber = numericPart ? `GB${numericPart}` : '';
    }

    const vendor = await Vendor.findByIdAndUpdate(
      req.vendor._id,
      { vatRegistered, vatNumber: cleanVatNumber },
      { new: true }
    );

    res.json({ success: true, vatRegistered: vendor.vatRegistered, vatNumber: vendor.vatNumber });
  } catch (err) {
    console.error('VAT update error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   UPDATE FULFILLMENT STATUS
====================================================== */

router.patch('/orders/:id/status', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({
      error: 'Invalid order id',
    });
  }

  try {
    const { status } = req.body;

    const order = await Order.findById(req.params.id);

    const vendor = req.vendor;

    if (!order) {
      return res.status(404).json({
        error: 'Order not found',
      });
    }

    if (!vendor) {
      return res.status(403).json({
        error: 'Vendor profile not found',
      });
    }

    const vendorOrder = order.vendorOrders.find((vo) => String(vo.vendorId) === String(vendor._id));

    if (!vendorOrder) {
      return res.status(403).json({
        error: 'Not your order',
      });
    }

    // block scheduled refund
    if (vendorOrder.refundScheduledAt && new Date(vendorOrder.refundScheduledAt) > new Date()) {
      return res.status(400).json({
        error: 'Refund already scheduled',
      });
    }

    const vendorItems = order.items.filter((item) => String(item.vendorId) === String(vendor._id));

    // Only validate items that would actually be updated — skip final-state items
    // (Cancelled, Delivered, Returned) since the update loop already skips them.
    const updatableItems = vendorItems.filter(
      (item) => !['Cancelled', 'Delivered', 'Returned'].includes(item.status)
    );

    if (!updatableItems.length) {
      return res.status(400).json({ error: 'No items available to update' });
    }

    const itemChecks = updatableItems.map((item) => canUpdateItemStatus(item, status, 'vendor'));

    const failedCheck = itemChecks.find((c) => !c.ok);

    if (failedCheck) {
      return res.status(400).json({
        error: failedCheck.error,
      });
    }

    const now = new Date();

    vendorItems.forEach((item) => {
      const wasStatus = item.status || 'Pending';

      const changed = !item.status || ['Pending', 'Processing', 'Shipped'].includes(item.status);
      if (changed) {
        item.status = status;
      }

      if (status === 'Delivered') {
        item.deliveredAt = now;
      }

      // Only items this request actually cancelled are due a refund —
      // a delivered/returned/already-refunded item must not be swept in.
      if (status === 'Cancelled' && changed && item.refundStatus !== 'processed') {
        item.cancelledAt = now;
        item.statusBeforeCancel = wasStatus;

        item.refundStatus = 'scheduled';
      }
    });

    if (status === 'Cancelled') {
      if (vendorItems[0]) queueOrderNotice(order, vendorItems[0], 'The seller cancelled their items in this order.');
      scheduleRefund(order);
    }

    pushUniqueHistory(order, status, `${vendor.storeName} updated order`);

    await order.save();

    res.json({
      success: true,

      vendorStatus: vendorOrder.status,

      orderStatus: order.status,
    });
  } catch (err) {
    console.error('Vendor status update error:', err);

    res.status(500).json({
      error: err.message || 'Update failed',
    });
  }
});

/* ======================================================
   GOODWILL REFUND (VENDOR) — no physical return required.
   Scheduled 24h out so it can be reviewed/cancelled before it fires.
====================================================== */

router.post('/orders/:id/items/:itemId/goodwill-refund', authMiddleware, requireApprovedVendor, async (req, res) => {
  const { id, itemId } = req.params;
  const { amount, reason } = req.body;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }
  if (!mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid item id' });
  }
  if (!String(reason || '').trim()) {
    return res.status(400).json({ error: 'Please explain why this goodwill refund is being issued' });
  }

  try {
    const vendor = req.vendor;
    const order = await Order.findById(id);

    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (String(item.vendorId) !== String(vendor._id)) {
      return res.status(403).json({ error: 'Not your item' });
    }

    if (!['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus)) {
      return res.status(400).json({ error: 'Only paid orders can be refunded' });
    }
    if (['requested', 'processing', 'scheduled'].includes(item.refundStatus)) {
      return res.status(400).json({ error: 'A refund is already requested or scheduled for this item' });
    }
    if (!isGoodwillRefundWindowOpen(order, item)) {
      return res.status(400).json({ error: `Goodwill refunds are only available within ${GOODWILL_REFUND_WINDOW_DAYS} days of delivery` });
    }

    // A previous refund being 'processed' doesn't mean nothing's left —
    // e.g. a return with shipping withheld leaves that shipping amount
    // still legitimately refundable via goodwill. Deliberately NOT using
    // calculateItemRefundAmount() here — it excludes withheld postage by
    // design for standard returns, but goodwill exists specifically to
    // allow releasing that withheld amount as an exception.
    const maxRefundable = Math.max(0,
      Number(item.price || 0) * Number(item.quantity || 0)
      + Number(item.shippingCost || 0)
      - Number(item.discountAmount || 0)
      - Number(item.refundedAmount || 0)
    );
    const refundAmount = Number(amount);

    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ error: 'Invalid refund amount' });
    }
    if (refundAmount > maxRefundable + 0.001) {
      return res.status(400).json({ error: `Refund amount cannot exceed £${maxRefundable.toFixed(2)}` });
    }

    const scheduledAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    item.goodwillRefund = true;
    item.goodwillRefundAmount = refundAmount;
    item.goodwillPaidBy = 'vendor';
    item.refundReason = String(reason).trim();
    item.refundStatus = 'scheduled';
    item.refundRequestedAt = new Date();
    item.refundScheduledAt = scheduledAt;

    pushItemHistory(item, {
      type: 'goodwill_refund_scheduled',
      status: 'scheduled',
      amount: refundAmount,
      note: `Goodwill refund scheduled by ${vendor.storeName} (executes in 24h unless cancelled): ${item.refundReason}`,
      by: req.user._id,
    });

    pushUniqueHistory(order, 'Goodwill Refund Scheduled', `Goodwill refund of £${refundAmount.toFixed(2)} scheduled for ${item.name}`);
    queueOrderNotice(order, item,
      `The seller scheduled a goodwill refund of ${noticeMoney(refundAmount)} for “${item.name}” — no return needed. It will be sent on ${noticeDate(item.refundScheduledAt)}.`
    );

    order.markModified('items');
    await order.save();

    res.json({ success: true, scheduledAt, amount: refundAmount });
  } catch (err) {
    console.error('Goodwill refund schedule error:', err);
    res.status(500).json({ error: 'Failed to schedule goodwill refund' });
  }
});

router.patch('/orders/:id/items/:itemId/goodwill-refund/cancel', authMiddleware, requireApprovedVendor, async (req, res) => {
  const { id, itemId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }
  if (!mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid item id' });
  }

  try {
    const vendor = req.vendor;
    const order = await Order.findById(id);

    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (String(item.vendorId) !== String(vendor._id)) {
      return res.status(403).json({ error: 'Not your item' });
    }

    if (!item.goodwillRefund || item.refundStatus !== 'scheduled') {
      return res.status(400).json({ error: 'No scheduled goodwill refund to cancel' });
    }

    item.goodwillRefund = false;
    item.goodwillRefundAmount = 0;
    item.refundStatus = 'none';
    item.refundScheduledAt = null;

    pushItemHistory(item, {
      type: 'goodwill_refund_cancelled',
      status: 'none',
      amount: 0,
      note: 'Goodwill refund cancelled before it was processed',
      by: req.user._id,
    });

    pushUniqueHistory(order, 'Goodwill Refund Cancelled', `Goodwill refund cancelled for ${item.name}`);
    queueOrderNotice(order, item, `The scheduled goodwill refund for “${item.name}” was cancelled by the seller.`);

    order.markModified('items');
    await order.save();

    res.json({ success: true });
  } catch (err) {
    console.error('Goodwill refund cancel error:', err);
    res.status(500).json({ error: 'Failed to cancel goodwill refund' });
  }
});

/* ======================================================
   PER-ITEM FULFILLMENT  (Processing → Shipped → Delivered)
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/fulfillment',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;
    const { status } = req.body;

    const VALID = ['Processing', 'Shipped', 'Delivered'];
    if (!VALID.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({ error: 'Not your item' });
      }

      const TRANSITIONS = { Pending: 'Processing', Processing: 'Shipped', Shipped: 'Delivered' };
      const current = item.status || 'Pending';
      if (TRANSITIONS[current] !== status) {
        return res.status(400).json({ error: `Cannot move from ${current} to ${status}` });
      }

      item.status = status;
      if (status === 'Delivered') item.deliveredAt = new Date();

      pushUniqueHistory(order, status, `${vendor.storeName} marked "${item.name}" as ${status}`);

      // vendorOrders[].status is a separately-stored field the buyer's
      // order-detail page reads for its per-vendor badge — recompute it
      // here too, or the badge silently lags behind the real item status.
      const vendorOrderEntry = order.vendorOrders.find(vo => String(vo.vendorId) === String(vendor._id));
      if (vendorOrderEntry) {
        const vendorItems = order.items.filter(i => String(i.vendorId) === String(vendor._id));
        vendorOrderEntry.status = getDerivedVendorStatus(vendorOrderEntry, vendorItems);
      }

      await order.save();

      if (status === 'Delivered') {
        // Reuse the same email + in-app message the CJ sync worker sends —
        // one source of truth for what "delivered" tells the buyer,
        // regardless of whether a human or CJ triggered it. Awaited (not
        // fire-and-forget) so a successful send's deliveredEmailSentAt
        // stamp — set on this same `item` subdoc — actually gets saved.
        const { notifyBuyerDelivered } = await import('../jobs/cjOrderStatusSyncWorker.js');
        try {
          const notifyResult = await notifyBuyerDelivered(order, item, vendor);
          if (notifyResult.emailSent) {
            order.markModified('items');
            await order.save();
          }
        } catch (e) {
          console.error('Delivered notification error:', e.message);
        }
      }

      res.json({ success: true });
    } catch (err) {
      console.error('Item fulfillment error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

/* ======================================================
   VENDOR-INITIATED ITEM CANCEL
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/vendor-cancel',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
      const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({ error: 'Not your item' });
      }

      const current = item.status || 'Pending';
      if (!['Pending', 'Processing'].includes(current)) {
        return res.status(400).json({ error: `Cannot cancel item in ${current} state` });
      }

      // Ask CJ FIRST — only mark this item Cancelled once CJ actually
      // confirms nothing will ship, instead of blindly refunding an item
      // that might still be in transit (see holdItemForCjCancelDenied).
      const cjResult = await attemptCjOrderCancel(item);

      if (cjResult.attempted && !cjResult.cjCancelled) {
        holdItemForCjCancelDenied(order, item, cjResult.reason);

        order.markModified('items');
        await order.save();

        const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
        if (buyerEmail) {
          mailCancelHeld({
            to: buyerEmail,
            orderRef: order.shortId || order._id,
            itemName: item.name,
            holdHours: CJ_CANCEL_HOLD_HOURS,
          }).catch(() => {});
        }

        return res.json({ success: true, held: true });
      }

      item.statusBeforeCancel = item.status || 'Pending';
      item.status = 'Cancelled';
      item.cancelledAt = new Date();

      // Visible confirmation that CJ was actually asked and agreed, for the
      // common case where that happens instantly and would otherwise look
      // identical to "no CJ check ran at all" — see item.cjOrderId ? below.
      if (item.cjOrderId && cjResult.cjCancelled) {
        pushItemHistory(item, {
          type: 'cj_cancel_confirmed',
          status: 'processed',
          note: 'CJ confirmed the cancellation — nothing was dispatched, refund scheduled',
        });
      }

      const isPaid = ['paid', 'partially_refunded'].includes(
        (order.paymentStatus || '').toLowerCase()
      );
      const outstandingQty = Math.max(0, Number(item.quantity || 0) - Number(item.refundedQuantity || 0));
      // Refund held 24h (refundWorker executes it) so a mistaken click can be stopped.
      let scheduled = null;
      if (isPaid && order.paymentIntentId && outstandingQty > 0) {
        scheduled = scheduleItemRefund(order, item, outstandingQty, {
          kind: 'cancel', reason: 'Seller cancelled item (out of stock / issue)', actorId: vendor._id, actorRole: 'vendor',
        });
      }

      pushUniqueHistory(
        order,
        'Cancelled',
        `${vendor.storeName} cancelled item: "${item.name}" (out of stock / issue)`
      );
      queueOrderNotice(order, item, `“${item.name}” was cancelled by the seller (out of stock or another issue).`);

      await order.save();

      const buyer = await order.populate('user', 'email').then(o => o.user).catch(() => null);
      if (buyer?.email) {
        mailOrderCancelled({
          to: buyer.email,
          orderRef: order.shortId || order._id,
          itemName: item.name,
          refundAmount: scheduled ? scheduled.amount : null,
          refundImmediate: false,
          refundPending: false,
        }).catch(() => {});
      }

      res.json({ success: true });
    } catch (err) {
      console.error('Vendor item cancel error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

/* ======================================================
   RETRY A CJ ORDER CANCEL
   On-demand version of attemptCjOrderCancel() for items that were
   cancelled before this feature existed (or whose first live attempt
   failed) — same best-effort call, just triggerable manually instead of
   only at the moment of cancellation.
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/retry-cj-cancel',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
      const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({ error: 'Not your item' });
      }

      if (!item.cjOrderId) return res.status(400).json({ error: 'No CJ order on this item' });
      if (item.cjOrderStatus === 'cancelled') return res.status(400).json({ error: 'Already cancelled on CJ' });

      // Deliberately no longer blocks here just because the cached
      // cjOrderStatus has moved past CREATED — that's exactly the case this
      // retry exists for (see attemptCjOrderCancel). Let CJ's live response
      // be the real answer instead of a locally-cached guess.
      const before = item.cjOrderStatus;
      await attemptCjOrderCancel(item);

      if (item.cjOrderStatus === before) {
        await order.save();
        return res.status(400).json({ error: 'CJ declined the cancellation — check server logs for the exact reason' });
      }

      // CJ has now confirmed the cancel. If this item was sitting in the
      // held state (item.status was deliberately left untouched while we
      // waited), finalize it now instead of waiting for the worker's next
      // retry: mark Cancelled and refund immediately — safe, since CJ just
      // confirmed nothing shipped.
      let refundResult = null;
      const wasHeld = !!item.cjCancelDenied;
      if (wasHeld) {
        ({ refundResult } = await finalizeCjCancelHold(order, item, vendor._id, 'CJ confirmed cancellation on retry'));

        await order.save();

        const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
        if (buyerEmail) {
          mailOrderCancelled({
            to: buyerEmail,
            orderRef: order.shortId || order._id,
            itemName: item.name,
            refundAmount: refundResult?.success ? refundResult.refundedAmount : null,
            refundImmediate: true,
            refundPending: !!refundResult && !refundResult.success,
          }).catch(() => {});
        }
      } else {
        await order.save();
      }

      res.json({ success: true, finalized: wasHeld });
    } catch (err) {
      console.error('Retry CJ cancel error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

/* ======================================================
   ABANDON A CJ-CANCEL HOLD
   The vendor decides to let a held item ship after all, instead of
   continuing to retry a cancellation CJ never confirmed. Never touches
   Stripe — no refund has fired at this point, this just clears the
   hold/retry state so the order continues normally.
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/abandon-cj-cancel',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
      const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({ error: 'Not your item' });
      }

      if (!item.cjCancelDenied) {
        return res.status(400).json({ error: 'No active cancel hold on this item' });
      }

      abandonCjCancelHold(order, item, 'vendor kept the item instead of continuing to cancel');

      order.markModified('items');
      await order.save();

      res.json({ success: true });
    } catch (err) {
      console.error('Abandon CJ cancel hold error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

/* ======================================================
   RETRY A FAILED AUTO-REFUND
   Re-runs triggerItemRefund for whatever quantity is still
   unrefunded — safe to call repeatedly, since it's the same
   function the original cancel/return action already used.
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/retry-refund',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
      const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({ error: 'Not your item' });
      }

      if (item.refundStatus !== 'failed') {
        return res.status(400).json({ error: `Nothing to retry — refund status is "${item.refundStatus}"` });
      }

      const outstandingQty = Number(item.quantity) - Number(item.refundedQuantity || 0);
      if (outstandingQty <= 0) {
        return res.status(400).json({ error: 'Nothing left to refund on this item' });
      }

      const result = await triggerItemRefund(order, item, outstandingQty, vendor._id);

      await order.save();

      if (!result.success) {
        return res.status(502).json({ error: result.error || 'Refund retry failed', refundStatus: item.refundStatus });
      }

      res.json({ success: true, refundStatus: item.refundStatus, refundedAmount: result.refundedAmount });
    } catch (err) {
      console.error('Vendor retry refund error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

/* ======================================================
   APPROVE ITEM RETURN
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/approve-return',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;
    const { quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        error: 'Invalid order id',
      });
    }

    if (!mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({
        error: 'Invalid item id',
      });
    }

    try {
      const order = await Order.findById(orderId);

      if (!order) {
        return res.status(404).json({
          error: 'Order not found',
        });
      }

      const vendor = req.vendor;

      const item = findOrderItem(order, itemId);

      if (!item) {
        return res.status(404).json({
          error: 'Item not found',
        });
      }

      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({
          error: 'Not your item',
        });
      }

      const check = validateReturnApproval(order, item, quantity);

      if (!check.ok) {
        return res.status(400).json({
          error: check.error,
        });
      }

      const approvedQty = Number(quantity || item.returnRequestedQuantity || 0);
      applyReturnApproval(order, item, quantity, req.user._id);

      const vendorOrder = order.vendorOrders.find(
        (vo) => String(vo.vendorId) === String(vendor._id)
      );
      if (vendorOrder) vendorOrder.status = getDerivedVendorStatus(vendorOrder, order.items);

      await order.save();

      const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
      if (buyerEmail) {
        mailReturnStatusChange({
          to: buyerEmail,
          orderRef: order.shortId || order._id,
          itemName: item.name,
          approved: true,
          isCjFulfilled: !!item.cjOrderId,
        }).catch(() => {});
      }

      // Fire-and-forget — never blocks this response, see returnLogic.js.
      triggerCjReturnDispute(order, item, approvedQty).catch(() => {});

      res.json({
        success: true,
        status: item.returnStatus,
      });
    } catch (err) {
      console.error('Approve return error:', err);

      res.status(500).json({
        error: 'Failed to approve return',
      });
    }
  }
);

/* ======================================================
   REJECT ITEM RETURN
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/reject-return',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;
    const { reason } = req.body;

    try {
      const order = await Order.findById(orderId);

      if (!order) {
        return res.status(404).json({
          error: 'Order not found',
        });
      }

      const vendor = req.vendor;

      const item = findOrderItem(order, itemId);

      if (!item) {
        return res.status(404).json({
          error: 'Item not found',
        });
      }

      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({
          error: 'Not your item',
        });
      }

      const check = validateReturnRejection(order, item);

      if (!check.ok) {
        return res.status(400).json({
          error: check.error,
        });
      }

      applyReturnRejection(order, item, reason, req.user._id);

      const vendorOrder = order.vendorOrders.find(
        (vo) => String(vo.vendorId) === String(vendor._id)
      );

      await order.save();

      const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
      if (buyerEmail) {
        mailReturnStatusChange({
          to: buyerEmail,
          orderRef: order.shortId || order._id,
          itemName: item.name,
          approved: false,
          reason,
        }).catch(() => {});
      }

      res.json({
        success: true,
        status: item.returnStatus,
      });
    } catch (err) {
      console.error('Reject return error:', err);

      res.status(500).json({
        error: 'Failed to reject return',
      });
    }
  }
);

/* ======================================================
   MARK ITEM RETURNED
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/mark-returned',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    const { quantity, condition } = req.body;

    try {
      const order = await Order.findById(orderId);

      if (!order) {
        return res.status(404).json({
          error: 'Order not found',
        });
      }

      const vendor = req.vendor;

      const item = findOrderItem(order, itemId);

      if (!item) {
        return res.status(404).json({
          error: 'Item not found',
        });
      }

      if (String(item.vendorId) !== String(vendor._id)) {
        return res.status(403).json({
          error: 'Not your item',
        });
      }

      const check = validateMarkItemReturned(order, item, quantity);

      if (!check.ok) {
        return res.status(400).json({
          error: check.error,
        });
      }

      if (item.returnIssue?.status === 'open') {
        return res.status(400).json({ error: 'This return is on hold while Sell4Life reviews your wrong-item report' });
      }

      if (['scheduled', 'processing'].includes(item.refundStatus)) {
        return res.status(400).json({ error: 'A refund is already scheduled or processing for this item' });
      }

      const returnedQty = Number(quantity || item.returnApprovedQuantity || 0);
      applyMarkItemReturned(order, item, quantity, condition, req.user._id);

      // Refund held 24h (refundWorker executes it) so a mistaken click can be stopped.
      scheduleItemRefund(order, item, returnedQty, {
        kind: 'return', reason: `Item returned to seller (condition: ${condition || 'used'})`, actorId: req.user._id, actorRole: 'vendor',
      });

      order.markModified('items');
      order.markModified('vendorOrders');

      await order.save();

      res.json({
        success: true,
        returnStatus: item.returnStatus,
        refundStatus: item.refundStatus,
        refundScheduledAt: item.refundScheduledAt,
      });
    } catch (err) {
      console.error('Mark returned error:', err);

      res.status(500).json({
        error: 'Failed to mark item returned',
      });
    }
  }
);

/* ======================================================
   STOP A SCHEDULED ITEM REFUND (vendor) — own items only; see
   canStopItemRefund for what a seller may not stop. Reason required.
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/scheduled-refund/stop',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });
    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });
      const item = findOrderItem(order, itemId);
      if (!item) return res.status(404).json({ error: 'Item not found' });

      const check = canStopItemRefund(item, 'vendor', req.vendor._id);
      if (!check.ok) return res.status(400).json({ error: check.error });

      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (!reason) return res.status(400).json({ error: 'Please give a reason for stopping this refund' });

      const { restored } = stopItemRefund(order, item, { reason, actorId: req.user._id, actorRole: 'vendor' });
      order.markModified('items');
      order.markModified('vendorOrders');
      await order.save();
      res.json({ success: true, restored });
    } catch (err) {
      console.error('Vendor stop scheduled refund error:', err);
      res.status(500).json({ error: 'Failed to stop the refund' });
    }
  }
);

/* ======================================================
   STOP AN ORDER-LEVEL REFUND SCHEDULE (vendor) — only when every item in
   the order is this seller's and none is a CJ order (CJ-cancelled orders
   can't be revived — admin only). Reason required.
====================================================== */

router.patch('/orders/:id/cancel-refund', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid order id' });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const vendorId = String(req.vendor._id);
    if (!order.items.every((i) => String(i.vendorId) === vendorId)) {
      return res.status(403).json({ error: 'This order includes other sellers — contact Sell4Life support to stop its refund' });
    }
    if (order.items.some((i) => i.cjOrderId && i.status === 'Cancelled')) {
      return res.status(400).json({ error: 'The supplier (CJ) order has already been cancelled, so the customer must be refunded. Contact Sell4Life support if something is wrong.' });
    }
    if (!order.refundScheduledAt || order.paymentStatus !== 'refund_scheduled') {
      return res.status(400).json({ error: 'No scheduled refund to stop' });
    }

    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'Please give a reason for stopping this refund' });

    stopOrderRefundSchedule(order, { who: 'vendor', reason });
    order.markModified('items');
    order.markModified('vendorOrders');
    await order.save();
    res.json({ success: true });
  } catch (err) {
    console.error('Vendor stop order refund error:', err);
    res.status(500).json({ error: 'Failed to stop the refund' });
  }
});

/* ======================================================
   APPROVE ITEM CANCEL (per-item — vendor approves customer cancel request)
====================================================== */

router.patch(
  '/orders/:orderId/items/:itemId/approve-cancel',
  authMiddleware,
  requireApprovedVendor,
  async (req, res) => {
    const { orderId, itemId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId))
      return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId))
      return res.status(400).json({ error: 'Invalid item id' });

    try {
      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const vendor = req.vendor;
      const item   = findOrderItem(order, itemId);

      if (!item) return res.status(404).json({ error: 'Item not found' });
      if (String(item.vendorId) !== String(vendor._id))
        return res.status(403).json({ error: 'Not your item' });
      if (item.status !== 'Cancel Requested')
        return res.status(400).json({ error: 'Item is not awaiting cancel approval' });

      item.statusBeforeCancel = item.status;
      item.status      = 'Cancelled';
      item.cancelledAt = new Date();

      const vendorOrder = order.vendorOrders.find(
        (vo) => String(vo.vendorId) === String(vendor._id)
      );
      if (vendorOrder) {
        vendorOrder.status = getDerivedVendorStatus(vendorOrder, order.items);
      }

      order.status = getDerivedOrderStatus(order);

      pushUniqueHistory(order, 'Cancelled', `${item.name} cancellation approved by vendor`);
      queueOrderNotice(order, item, `The cancellation request for “${item.name}” was approved by the seller.`);

      // Refund held 24h (refundWorker executes it) so a mistaken click can be stopped.
      const outstandingQty = Math.max(0, Number(item.quantity || 0) - Number(item.refundedQuantity || 0));
      const isPaid = ['paid', 'partially_refunded'].includes((order.paymentStatus || '').toLowerCase());
      if (isPaid && order.paymentIntentId && outstandingQty > 0) {
        scheduleItemRefund(order, item, outstandingQty, {
          kind: 'cancel', reason: 'Customer cancellation approved by seller', actorId: req.user._id, actorRole: 'vendor',
        });
      }

      order.markModified('items');
      order.markModified('vendorOrders');
      await order.save();

      res.json({ success: true, status: item.status, refundStatus: item.refundStatus });
    } catch (err) {
      console.error('Vendor approve cancel error:', err);
      res.status(500).json({ error: err.message || 'Approve cancel failed' });
    }
  }
);

/* ======================================================
   ADD / UPDATE TRACKING NUMBER (per item — dropshipping)
====================================================== */

router.patch('/orders/:id/items/:itemId/tracking', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const vendor = req.vendor;
    const { trackingNumber, carrier } = req.body;

    if (!trackingNumber || !String(trackingNumber).trim()) {
      return res.status(400).json({ error: 'Tracking number is required' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item || String(item.vendorId) !== String(vendor._id)) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const trackNum   = String(trackingNumber).trim();
    const carrierStr = carrier ? String(carrier).trim() : '';
    item.trackingNumber = trackNum;
    if (carrierStr) item.carrier = carrierStr;
    await order.save();

    // Fire shipped email to buyer (non-blocking)
    (async () => {
      try {
        const buyer = await User.findById(order.user).lean();
        if (buyer?.email) {
          await mailOrderShipped({
            to: buyer.email,
            orderRef: order.shortId || String(order._id).slice(-8).toUpperCase(),
            trackingNumber: trackNum,
            carrier: carrierStr,
            storeName: vendor.storeName,
          });
        }
      } catch (e) {
        console.error('Shipped email error:', e.message);
      }
    })();

    // Also post it as an in-app message — same buyer<->vendor conversation
    // the offers/Ask Seller feature uses, auto-created if this pair never
    // messaged before this order, so it's persistent and not email-only.
    (async () => {
      try {
        let convo = await Conversation.findOne({ buyer: order.user, vendor: vendor._id, product: item.productId });
        if (!convo) {
          const product = await Product.findById(item.productId).select('name slug').lean();
          const buyerUser = await User.findById(order.user).select('name username').lean();
          convo = new Conversation({
            product:     item.productId,
            productName: product?.name || item.name || 'Product',
            productSlug: product?.slug || '',
            buyer:       order.user,
            buyerName:   buyerUser?.name || buyerUser?.username || 'Buyer',
            vendor:      vendor._id,
            vendorName:  vendor.storeName || 'Seller',
          });
        }
        convo.messages.push({
          sender:     vendor.userId,
          senderRole: 'vendor',
          body:       `📦 Shipped — tracking ${trackNum}${carrierStr ? ` via ${carrierStr}` : ''}`,
        });
        convo.unreadBuyer += 1;
        convo.lastMessageAt = new Date();
        await convo.save();
      } catch (e) {
        console.error('Shipped message error:', e.message);
      }
    })();

    res.json({ ok: true, trackingNumber: trackNum, carrier: carrierStr });
  } catch (err) {
    console.error('TRACKING ERROR:', err);
    res.status(500).json({ error: 'Failed to save tracking number' });
  }
});

export default router;
