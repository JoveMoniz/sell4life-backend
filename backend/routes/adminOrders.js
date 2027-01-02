import { scheduleRefund, triggerItemRefund, holdItemForCjCancelDenied, finalizeCjCancelHold, abandonCjCancelHold, CJ_CANCEL_HOLD_HOURS, scheduleItemRefund, stopItemRefund, canStopItemRefund, isItemRefundScheduled, stopOrderRefundSchedule } from '../utils/refundLogic.js';
import { mailReturnStatusChange, mailOrderCancelled, mailCancellationReversed, mailCancelHeld, mailOrderConfirmation, mailNewOrderVendor, mailRefundConfirmed } from '../utils/email.js';
import {
  canUpdateItemStatus,
  getDerivedOrderStatus,
  getDerivedVendorStatus,
  getAllowedAdminActions,
  getAdminActionLabel,
  isFinalOrder,
  isGoodwillRefundWindowOpen,
  GOODWILL_REFUND_WINDOW_DAYS,
} from '../utils/orderLogic.js';
import { canRefund } from '../utils/refundGuard.js';
import { recordStripeFeeLossOnce } from '../utils/platformExpense.js';
import { attemptCjOrderCancel } from '../utils/cjProductSync.js';
import { convertRefundToChargeCurrency } from '../utils/chargeCurrency.js';

import {
  findOrderItem,
  validateItemRefund,
  calculateItemRefundAmount,
  validateReturnApproval,
  applyReturnApproval,
  validateReturnRejection,
  applyReturnRejection,
  validateMarkItemReturned,
  applyMarkItemReturned,
  triggerCjReturnDispute,
} from '../utils/returnLogic.js';
import { pushItemHistory, pushUniqueHistory } from '../utils/historyLogic.js';
import { escapeRegex } from '../utils/searchRegex.js';
import { startOfWeek } from '../utils/vendorOrderMetrics.js';

import express from 'express';
import mongoose from 'mongoose';

import stripe from '../config/stripe.js';

import Order from '../models/order.js';
import SerialPhoto from '../models/serialPhoto.js';
import User from '../models/user.js';
import Vendor from '../models/vendor.js';
import Product from '../models/product.js';

import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { queueOrderNotice, queueOrderNoticePerVendor, noticeMoney, noticeDate } from '../utils/orderNotices.js';

const router = express.Router();

/* ======================================================
   AUTOCOMPLETE (ADMIN)
====================================================== */
router.get('/autocomplete', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    let q = (typeof req.query.q === 'string' ? req.query.q : '').trim();

    if (!q) return res.json([]);

    if (q.toUpperCase().startsWith('S4L-')) {
      q = q.slice(4);
    }

    const firstChar = q[0];
    const qSafe = escapeRegex(q);

    if (/^[0-9]$/.test(firstChar)) {
      const orders = await Order.find({
        shortId: { $regex: qSafe + '$', $options: 'i' },
      })
        .sort({ shortId: 1 })
        .limit(6)
        .select('shortId');

      return res.json(orders.map((o) => ({ shortId: o.shortId })));
    }

    if (/^[a-zA-Z]$/.test(firstChar)) {
      const users = await User.find({
        email: { $regex: '^' + qSafe, $options: 'i' },
      })
        .limit(6)
        .select('email');

      return res.json(users.map((u) => ({ email: u.email })));
    }

    res.json([]);
  } catch (err) {
    console.error(err);
    res.status(500).json([]);
  }
});

/* ======================================================
   GET ORDERS (ADMIN)
====================================================== */
router.get('/', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const period = typeof req.query.period === 'string' ? req.query.period : 'all';
    const page = req.query.page || 1;

    const limit = 20;
    const skip = (page - 1) * limit;

    let filter = {};

    /* ===============================
       PERIOD FILTER
    =============================== */
    const VALID_PERIODS = ['today', 'week', 'month', 'quarter', 'rolling12', 'year'];
    if (VALID_PERIODS.includes(period)) {
      const now = new Date();
      let periodStart;
      if (period === 'today') {
        periodStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (period === 'week') {
        periodStart = startOfWeek(now);
      } else if (period === 'month') {
        periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
      } else if (period === 'quarter') {
        const q3 = Math.floor(now.getMonth() / 3);
        periodStart = new Date(now.getFullYear(), q3 * 3, 1);
      } else if (period === 'rolling12') {
        periodStart = new Date(now); periodStart.setFullYear(periodStart.getFullYear() - 1);
      } else if (period === 'year') {
        periodStart = new Date(now.getFullYear(), 0, 1);
      }
      filter.createdAt = { $gte: periodStart };
    }

    /* ===============================
       SEARCH (ID OR EMAIL)
    =============================== */
    if (q) {
      let search = q.trim();

      if (search.toUpperCase().startsWith('S4L-')) {
        search = search.slice(4);
      }
      search = escapeRegex(search);

      const users = await User.find({
        email: { $regex: search, $options: 'i' },
      }).select('_id');

      const userIds = users.map((u) => u._id);

      filter.$or = [
        { shortId: { $regex: search, $options: 'i' } },
        ...(userIds.length ? [{ user: { $in: userIds } }] : []),
      ];
    }

    /* ===============================
       FETCH RAW ORDERS
    =============================== */
    const ordersRaw = await Order.find(filter).populate('user', 'email').sort({ createdAt: -1 });

    /* ===============================
       APPLY DERIVED STATUS
    =============================== */
    let orders = ordersRaw.map((o) => {
      const obj = o.toObject();

      const baseId = obj.shortId || obj._id.toString().slice(0, 10).toUpperCase();

      const displayId = baseId.startsWith('S4L-') ? baseId : `S4L-${baseId}`;

      return {
        ...obj,
        status: getDerivedOrderStatus(o),
        displayId,

        allowedActions: getAllowedAdminActions(o),
        isFinal: isFinalOrder(o),
        canRefund: canRefund(o).ok,
      };
    });

    /* ===============================
       STATUS FILTER (CORRECT WAY)
    =============================== */
    if (status === 'Refunded') {
      // Payment-level status, not the fulfillment-derived "status" field.
      // Includes scheduled refunds (money committed but not yet executed)
      // alongside fully/partially processed ones, including item-level
      // goodwill refunds still in their 24h window.
      orders = orders.filter((o) =>
        ['refunded', 'partially_refunded', 'refund_scheduled'].includes(o.paymentStatus)
        || (o.items || []).some((i) => (i.goodwillRefund && i.refundStatus === 'scheduled') || isItemRefundScheduled(i))
      );
    } else if (status === 'Returned') {
      // Fully and partly returned orders together.
      orders = orders.filter((o) => o.status === 'Returned' || o.status === 'Partially Returned');
    } else if (status && status !== 'all') {
      orders = orders.filter((o) => o.status === status);
    }

    /* ===============================
       PAGINATION AFTER FILTER
    =============================== */
    const total = orders.length;
    const paginated = orders.slice(skip, skip + limit);

    res.json({
      orders: paginated,
      page: Number(page),
      totalPages: Math.ceil(total / limit),
      totalOrders: total,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET SINGLE ORDER
====================================================== */
router.get('/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const order = await Order.findById(req.params.id).populate('user', 'email');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const orderObj = order.toObject();

    orderObj.statusHistory = (orderObj.statusHistory || []).sort(
      (a, b) => new Date(a.date) - new Date(b.date)
    );

    // Enrich vendorOrders with live account status + email
    const vendorIds = (orderObj.vendorOrders || []).map(vo => vo.vendorId).filter(Boolean);
    const vendors = vendorIds.length
      ? await Vendor.find({ _id: { $in: vendorIds } })
          .populate('userId', 'email')
          .select('_id storeName storeSlug status type verified userId')
      : [];

    const vendorMap = {};
    vendors.forEach(v => { vendorMap[String(v._id)] = v; });

    const vendorOrdersEnriched = (orderObj.vendorOrders || []).map(vo => {
      const v = vendorMap[String(vo.vendorId)];
      return {
        ...vo,
        status:        getDerivedVendorStatus(vo, orderObj.items || []),
        accountStatus: v?.status || null,
        accountType:   v?.type   || null,
        verified:      v?.verified || false,
        email:         v?.userId?.email || null,
      };
    });

    res.json({
      ...orderObj,
      vendorOrders: vendorOrdersEnriched,

      status: getDerivedOrderStatus(order),

      allowedActions: getAllowedAdminActions(order),

      isFinal: isFinalOrder(order),

      canRefund: canRefund(order).ok,

      canCancelRefund: order.paymentStatus === 'refund_scheduled',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   DEBUG — WHY DIDN'T CJ AUTO-ORDER FIRE FOR THIS ORDER?
   Read-only diagnostic: reports, per item, whether it qualified
   for CJ auto-order and if not, exactly which condition failed.
====================================================== */
router.get('/:id/debug-cj-eligibility', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const Product = (await import('../models/product.js')).default;
    const order = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const hasShippingAddress = !!order.shippingAddress?.address1;

    const results = [];
    for (const item of order.items) {
      const vendor = await Vendor.findById(item.vendorId).select('type storeName supplierCredentials').lean();
      const product = await Product.findById(item.productId).select('variants').lean();
      const variants = product?.variants || [];
      const matched = variants.find(v => v.sku && item.variantSku && v.sku.trim() === item.variantSku.trim());
      const vid = matched?.cjVid || variants.find(v => v.cjVid)?.cjVid;

      results.push({
        itemId: item._id,
        name: item.name,
        vendorStoreName: vendor?.storeName || null,
        vendorType: vendor?.type || null,
        isProfessional: vendor?.type === 'professional',
        hasCjCredentials: !!vendor?.supplierCredentials?.cjdropshipping,
        variantSkuOnItem: item.variantSku || '(none)',
        variantCount: variants.length,
        variantsWithCjVid: variants.filter(v => v.cjVid).length,
        resolvedVid: vid || null,
        cjOrderId: item.cjOrderId || null,
        cjOrderStatus: item.cjOrderStatus || null,
        cjOrderError: item.cjOrderError || null,
        wouldQualify: !!(vendor?.type === 'professional' && vendor?.supplierCredentials?.cjdropshipping && vid),
      });
    }

    res.json({ hasShippingAddress, shippingAddress: order.shippingAddress || null, items: results });
  } catch (err) {
    console.error('CJ eligibility debug error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   TEMPORARY — MANUALLY TRIGGER THE CJ ORDER STATUS SYNC
   Runs the same sync the cjOrderStatusSyncWorker's 2h interval
   calls, on demand — for verifying a specific test order's
   status/tracking updates without waiting for the next tick.
   Remove once the worker has been confirmed working for a while.
====================================================== */
router.post('/cj-status-sync-run', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { processCjOrderStatusSync } = await import('../jobs/cjOrderStatusSyncWorker.js');
    const summary = await processCjOrderStatusSync();
    res.json(summary);
  } catch (err) {
    console.error('Manual CJ order status sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   TEMPORARY — MANUALLY TRIGGER THE CJ DISPUTE STATUS SYNC
   Same purpose as /cj-status-sync-run above, for cjDisputeStatusSyncWorker —
   lets a specific test dispute's resolution be checked without waiting for
   the next 2h tick. Remove once the worker has been confirmed working for
   a while.
====================================================== */
router.post('/cj-dispute-sync-run', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { processCjDisputeStatusSync } = await import('../jobs/cjDisputeStatusSyncWorker.js');
    const summary = await processCjDisputeStatusSync();
    res.json(summary);
  } catch (err) {
    console.error('Manual CJ dispute status sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   ONE-OFF — BACKFILL STALE vendorOrders[].status
   order.vendorOrders[].status is a stored field, not derived on read —
   it only got recomputed on buyer-initiated cancel/return actions, so any
   order where a vendor advanced fulfillment status (manually, or via the
   CJ sync worker before its own fix) has a per-vendor badge on the buyer's
   order page that's stuck behind the real item status. Recomputes every
   order's vendorOrders[].status from its current items and saves only
   the ones that actually changed. Safe to run more than once.
   Remove once confirmed no longer needed.
====================================================== */
router.post('/backfill-vendor-status', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const orders = await Order.find({ 'vendorOrders.0': { $exists: true } });
    let ordersChecked = 0;
    let ordersUpdated = 0;
    const errors = [];

    for (const order of orders) {
      ordersChecked++;
      let changed = false;
      for (const vo of order.vendorOrders) {
        const vendorItems = order.items.filter(i => String(i.vendorId) === String(vo.vendorId));
        const derived = getDerivedVendorStatus(vo, vendorItems);
        if (derived !== vo.status) {
          vo.status = derived;
          changed = true;
        }
      }
      if (changed) {
        try {
          await order.save();
          ordersUpdated++;
        } catch (err) {
          errors.push({ orderId: String(order._id), error: err.message });
        }
      }
    }

    res.json({ ordersChecked, ordersUpdated, errors });
  } catch (err) {
    console.error('Backfill vendor status error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   BACKFILL MISSED "DELIVERED" NOTIFICATIONS
   Targets only items that are Delivered but never got a confirmed email —
   item.deliveredEmailSentAt is only stamped once notifyBuyerDelivered's
   send actually succeeds, so this naturally skips every item the live
   Shipped -> Delivered flow (or a previous run of this same backfill)
   already notified correctly. Safe to run repeatedly any time — it only
   ever touches items still missing the stamp, never re-sends to one
   that already has it.
====================================================== */
router.post('/backfill-delivered-notifications', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { notifyBuyerDelivered } = await import('../jobs/cjOrderStatusSyncWorker.js');
    const orders = await Order.find({
      items: { $elemMatch: { status: 'Delivered', deliveredEmailSentAt: { $exists: false } } },
    });

    let itemsChecked = 0;
    let notified = 0;
    const errors = [];

    for (const order of orders) {
      let changed = false;
      for (const item of order.items) {
        if (item.status !== 'Delivered' || item.deliveredEmailSentAt) continue;
        itemsChecked++;
        try {
          const vendor = await Vendor.findById(item.vendorId).lean();
          if (!vendor) {
            errors.push({ orderId: String(order._id), itemId: String(item._id), error: 'Vendor not found' });
            continue;
          }
          const result = await notifyBuyerDelivered(order, item, vendor);
          if (result.emailSent) changed = true;
          if (result.emailSent || result.messageSent) notified++;
          if (result.emailError || result.messageError) {
            errors.push({
              orderId: String(order._id), itemId: String(item._id),
              error: `email: ${result.emailError || 'ok'}, message: ${result.messageError || 'ok'}`,
            });
          }
        } catch (err) {
          errors.push({ orderId: String(order._id), itemId: String(item._id), error: err.message });
        }
      }
      if (changed) {
        order.markModified('items');
        await order.save();
      }
    }

    res.json({ itemsChecked, notified, errors });
  } catch (err) {
    console.error('Backfill delivered notifications error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   BACKFILL SHIPPING ORIGIN (CASUAL/REFURBISHED)
   One-time maintenance route: casual/refurbished products created before
   products.js started defaulting shippingOriginCountry to the vendor's own
   country were stuck on the schema's old 'CN' default (meant for
   not-yet-CJ-synced dropship products) — showing "Ships from: China" on a
   vendor's own local item. Only touches products that are still at the
   untouched default AND have no supplier link of any kind (never CJ-synced,
   so there's no real China origin being overwritten here by mistake).
   Safe to re-run: already-corrected products no longer match the filter.
====================================================== */
router.post('/backfill-shipping-origin', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const vendors = await Vendor.find({
      type: { $in: ['casual', 'refurbished'] },
      country: { $ne: null },
    }).select('_id country').lean();

    let productsChecked = 0, updated = 0;
    const errors = [];

    for (const vendor of vendors) {
      try {
        const result = await Product.updateMany(
          {
            vendor: vendor._id,
            shippingOriginCountry: 'CN',
            supplier: { $in: ['', null] },
            supplierUrl: { $in: ['', null] },
            'variants.supplierVariantRef': { $exists: false },
            'variants.sku': { $exists: false },
          },
          { $set: { shippingOriginCountry: vendor.country } }
        );
        productsChecked += result.matchedCount || 0;
        updated += result.modifiedCount || 0;
      } catch (err) {
        errors.push({ vendorId: String(vendor._id), error: err.message });
      }
    }

    res.json({ vendorsChecked: vendors.length, productsChecked, updated, errors });
  } catch (err) {
    console.error('Backfill shipping origin error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   RESEND DELIVERED NOTIFICATION (SPECIFIC ORDER)
   Targeted single-order version of the backfill above — for when you
   already know which order's buyer is missing it, rather than sweeping
   the whole platform. Resends to every Delivered item on this order
   that's missing the confirmed-sent stamp.
====================================================== */
router.post('/:id/resend-delivered-email', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const { notifyBuyerDelivered } = await import('../jobs/cjOrderStatusSyncWorker.js');

    const targets = order.items.filter((i) => i.status === 'Delivered' && !i.deliveredEmailSentAt);
    if (!targets.length) {
      const anyDelivered = order.items.some((i) => i.status === 'Delivered');
      return res.status(400).json({
        error: anyDelivered
          ? 'Every Delivered item on this order already has a confirmed delivery email on file'
          : 'No Delivered items on this order yet',
      });
    }

    const results = [];
    let changed = false;
    for (const item of targets) {
      try {
        const vendor = await Vendor.findById(item.vendorId).lean();
        if (!vendor) { results.push({ itemId: String(item._id), ok: false, error: 'Vendor not found' }); continue; }
        const result = await notifyBuyerDelivered(order, item, vendor);
        if (result.emailSent) changed = true;
        results.push({ itemId: String(item._id), name: item.name, ok: !!result.emailSent, error: result.emailError });
      } catch (err) {
        results.push({ itemId: String(item._id), ok: false, error: err.message });
      }
    }

    if (changed) {
      order.markModified('items');
      await order.save();
    }

    res.json({ success: true, items: results });
  } catch (err) {
    console.error('Resend delivered email error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   TEMPORARY — BACKFILL MISSING CARRIER ON AN ALREADY-SHIPPED
   CJ ITEM
   Items that got marked Shipped before the logisticName fallback
   fix (2026-08-24) landed have an empty carrier field the regular
   sync will never revisit, since it only touches Pending/Processing
   items. Re-fetches just the carrier/tracking-url for one item and
   fills it in — never re-sends the "shipped" buyer notification.
   Remove once no more affected orders remain.
====================================================== */
router.post('/:id/items/:itemId/backfill-cj-carrier', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (!item.cjOrderId) return res.status(400).json({ error: 'Item has no cjOrderId' });

    const { decryptCredential } = await import('../utils/shippingProviders/registry.js');
    const { getOrderStatusBatch } = await import('../utils/shippingProviders/cjdropshipping.js');

    const vendor = await Vendor.findById(item.vendorId);
    const credential = decryptCredential(vendor.supplierCredentials.cjdropshipping);

    const batchResult = await getOrderStatusBatch([item.cjOrderId], credential);
    if (batchResult?.error) return res.status(502).json({ error: batchResult.error });
    const s = batchResult.results?.[0];
    if (!s) return res.status(404).json({ error: 'CJ returned nothing for this order' });

    const before = item.carrier || null;
    if (s.trackingProvider) item.carrier = s.trackingProvider;
    await order.save();

    res.json({ before, after: item.carrier || null, cjRaw: s });
  } catch (err) {
    console.error('CJ carrier backfill error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   TEMPORARY — MANUALLY RE-SEND THE "SHIPPED" BUYER NOTIFICATION
   The sync only ever calls this once per item (guarded by
   wasAlreadyTracked), so an item that already shipped before we could
   see whether the email/message actually succeeded won't get a retry
   from the regular sync. Surfaces the real per-step result instead of
   only a server log.
   Remove once no more affected orders remain.
====================================================== */
router.post('/:id/items/:itemId/resend-shipped-notification', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (!item.trackingNumber) return res.status(400).json({ error: 'Item has no tracking number yet' });

    const vendor = await Vendor.findById(item.vendorId);
    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    const { notifyBuyerShipped } = await import('../jobs/cjOrderStatusSyncWorker.js');
    const result = await notifyBuyerShipped(order, item, vendor, item.trackingNumber, item.carrier || '');

    res.json(result);
  } catch (err) {
    console.error('Resend shipped notification error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   RESEND ORDER CONFIRMATION EMAIL
   For any order whose confirmation never went out — originally
   a real gap for guest checkouts (buyer.email only ever came
   from a linked account, empty for a guest order) fixed at the
   source now, but this backfills any order placed before that
   fix (or during the Resend domain-verification outage). Resends
   BOTH sides of the original dispatch: the buyer confirmation and
   every vendor's new-order notification — not just the buyer half.
====================================================== */
router.post('/:id/resend-confirmation-email', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
    const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));

    let buyerResult = null;
    if (buyerEmail) {
      buyerResult = await mailOrderConfirmation({
        to: buyerEmail,
        orderRef,
        items: (order.items || []).map(i => ({ name: i.name, qty: i.quantity, price: Number(i.price || 0) * Number(i.quantity || 1) })),
        total: order.total,
        currencySymbol: order.displayCurrencySymbol,
        currencyRate: order.displayCurrencyRate,
        shippingAddress: order.shippingAddress
          ? [order.shippingAddress.name, order.shippingAddress.address1, order.shippingAddress.address2, order.shippingAddress.city, order.shippingAddress.county, order.shippingAddress.postcode]
              .filter(Boolean).join(', ')
          : '',
      });
    }

    const vendorIds = [...new Set((order.items || []).map(i => String(i.vendorId)))];
    const vendorResults = [];
    for (const vid of vendorIds) {
      try {
        const vendor = await Vendor.findById(vid).populate('userId', 'email').lean();
        const vendorEmail = vendor?.userId?.email;
        if (!vendorEmail) continue;
        const vendorItems = (order.items || []).filter(i => String(i.vendorId) === vid);
        const r = await mailNewOrderVendor({
          to: vendorEmail,
          storeName: vendor.storeName || 'Your Store',
          orderRef,
          items: vendorItems.map(i => ({ name: i.name, qty: i.quantity })),
        });
        vendorResults.push({ vendorId: vid, email: vendorEmail, ok: !!r?.ok, error: r?.error });
      } catch (vendorErr) {
        vendorResults.push({ vendorId: vid, ok: false, error: vendorErr.message });
      }
    }

    if (!buyerEmail && vendorResults.length === 0) {
      return res.status(400).json({ error: 'This order has no buyer or vendor email on file at all' });
    }

    res.json({
      success: true,
      buyer: buyerEmail ? { to: buyerEmail, ok: !!buyerResult?.ok, error: buyerResult?.error } : { ok: false, error: 'No buyer email on file' },
      vendors: vendorResults,
    });
  } catch (err) {
    console.error('Resend order confirmation error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   RESEND CANCELLATION EMAIL
   Only valid once the order is actually Cancelled. Re-derives which
   version to send (held vs normal) from the order's current stored
   state (item.cjCancelDenied) rather than replaying history, so it
   works no matter which code path originally cancelled the order.
====================================================== */
router.post('/:id/resend-cancellation-email', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // order.status is only ever persisted by the main status-update route
    // (and only when getDerivedOrderStatus is recomputed there) — some
    // admin actions (e.g. the per-item manual refund route) cancel/refund
    // an order without ever touching it, leaving it stale. Every other
    // admin page already works around this by deriving status live
    // (see GET /:id), so do the same here instead of trusting the field.
    const derivedStatus = getDerivedOrderStatus(order);
    if (derivedStatus !== 'Cancelled') {
      return res.status(400).json({ error: `Order is not Cancelled (current status: ${derivedStatus})` });
    }

    const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
    const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));

    if (!buyerEmail) {
      return res.status(400).json({ error: 'No buyer email on file for this order' });
    }

    const anyHeld = (order.items || []).some((i) => i.cjCancelDenied);

    let result;
    if (anyHeld) {
      result = await mailCancelHeld({ to: buyerEmail, orderRef, holdHours: CJ_CANCEL_HOLD_HOURS });
    } else {
      result = await mailOrderCancelled({
        to: buyerEmail,
        orderRef,
        refundAmount: order.refundScheduledAt ? Number(order.total || 0) : null,
        refundImmediate: false,
      });
    }

    res.json({ success: true, buyer: { to: buyerEmail, ok: !!result?.ok, error: result?.error }, held: anyHeld });
  } catch (err) {
    console.error('Resend cancellation email error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   RESEND REFUND CONFIRMATION EMAIL
   Only valid once Stripe has actually confirmed a refund for this
   order (order.refundAmount > 0) — mirrors the charge.refunded
   webhook handler's buyer email exactly.
====================================================== */
router.post('/:id/resend-refund-email', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // order.refundAmount is only set by the Stripe charge.refunded webhook.
    // The admin per-item manual refund route (POST /:id/items/:itemId/refund)
    // refunds via Stripe directly and updates item.refundedAmount instead,
    // never touching this field — so fall back to summing the items when
    // the order-level field is empty.
    const itemsRefundedTotal = (order.items || []).reduce((sum, i) => sum + Number(i.refundedAmount || 0), 0);
    const totalRefunded = Number(order.refundAmount || 0) || itemsRefundedTotal;

    if (!(totalRefunded > 0)) {
      return res.status(400).json({ error: 'No confirmed refund on file for this order yet' });
    }

    const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
    const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));

    if (!buyerEmail) {
      return res.status(400).json({ error: 'No buyer email on file for this order' });
    }

    const result = await mailRefundConfirmed({ to: buyerEmail, orderRef, amount: totalRefunded });

    res.json({ success: true, buyer: { to: buyerEmail, ok: !!result?.ok, error: result?.error } });
  } catch (err) {
    console.error('Resend refund email error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   TEMPORARY — TRACE WHY ONE ORDER DID/DIDN'T GET PICKED UP
   BY THE CJ ORDER STATUS SYNC
   Walks the exact same vendor-lookup / query / matching logic
   processCjOrderStatusSync() uses, scoped to a single order, so we
   can see which specific check silently excludes it instead of
   guessing from the worker's aggregate summary. Never exposes the
   decrypted credential itself. Remove once the worker is confirmed
   working for a while.
====================================================== */
router.get('/:id/debug-cj-sync-match', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const { decryptCredential } = await import('../utils/shippingProviders/registry.js');
    const { TOUCHABLE_STATUSES } = await import('../jobs/cjOrderStatusSyncWorker.js');
    const { getOrderStatusBatch } = await import('../utils/shippingProviders/cjdropshipping.js');

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const results = [];
    for (const item of order.items) {
      const trace = { itemId: item._id, name: item.name, cjOrderId: item.cjOrderId || null, cjOrderNumber: item.cjOrderNumber || null, status: item.status };

      const vendor = await Vendor.findById(item.vendorId);
      if (!vendor) { trace.result = 'no vendor found for item.vendorId'; results.push(trace); continue; }

      trace.vendorType = vendor.type;
      trace.hasCjCredentials = !!vendor?.supplierCredentials?.cjdropshipping;

      // Mirrors the worker's Vendor.find({ type: 'professional', 'supplierCredentials.cjdropshipping': { $exists: true, $ne: null } })
      trace.wouldBeInWorkerVendorList = vendor.type === 'professional' && !!vendor.supplierCredentials?.cjdropshipping;

      if (!trace.wouldBeInWorkerVendorList) { trace.result = 'excluded before credential decrypt — worker never even looks at this vendor'; results.push(trace); continue; }

      let credential;
      try {
        credential = decryptCredential(vendor.supplierCredentials.cjdropshipping);
        trace.credentialDecrypts = true;
      } catch (err) {
        trace.credentialDecrypts = false;
        trace.decryptError = err.message;
        trace.result = 'credential fails to decrypt — worker would count this as an error and skip the vendor entirely';
        results.push(trace);
        continue;
      }

      trace.cjOrderIdNonEmpty = !!item.cjOrderId;
      trace.statusIsTouchable = TOUCHABLE_STATUSES.has(item.status);

      // Mirrors the worker's Order.find({ 'items.vendorId', 'items.cjOrderId': {$ne:''}, 'items.status': {$in: TOUCHABLE_STATUSES} })
      const matchingOrder = await Order.findOne({
        _id: order._id,
        'items.vendorId': vendor._id,
        'items.cjOrderId': { $ne: '' },
        'items.status': { $in: Array.from(TOUCHABLE_STATUSES) },
      }).select('_id');
      trace.orderLevelQueryMatches = !!matchingOrder;

      trace.wouldBeIncludedInByOrderId = trace.cjOrderIdNonEmpty && trace.statusIsTouchable && trace.orderLevelQueryMatches;

      if (trace.wouldBeIncludedInByOrderId) {
        // Actually call CJ for just this one order's status, and show exactly
        // what comes back — this is the step the worker's aggregate summary
        // can't show us (it only surfaces a match, never a raw miss).
        try {
          const batchResult = await getOrderStatusBatch([item.cjOrderId], credential);
          trace.cjRawResponse = batchResult;
          if (batchResult?.error) {
            trace.result = 'CJ call errored: ' + batchResult.error;
          } else if (batchResult.warnings?.length) {
            trace.result = 'CJ call returned warnings: ' + batchResult.warnings.join(' | ');
          } else if (!batchResult.results?.length) {
            trace.result = 'CJ call succeeded but returned NO entry for this cjOrderId — CJ does not recognise/return this order';
          } else {
            // Confirmed 2026-08-24: CJ resolves our stored cjOrderId correctly
            // but echoes back a DIFFERENT internal numeric id in the result's
            // own orderId field. A single-id query's result is trusted as
            // belonging to that id regardless of what's in this field — the
            // worker no longer tries to match on it (see cjOrderStatusSyncWorker.js).
            const s = batchResult.results[0];
            trace.result = `CJ resolved this order: status=${s.orderStatus}, tracking=${s.trackNumber || '(none yet)'} — the worker will now apply this correctly`;
          }
        } catch (err) {
          trace.result = 'getOrderStatusBatch threw: ' + err.message;
        }
      } else {
        trace.result = 'excluded before ever calling CJ — this is why itemsChecked stayed 0';
      }

      results.push(trace);
    }

    res.json({ orderId: order._id, items: results });
  } catch (err) {
    console.error('CJ sync match trace error:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ======================================================
   DEBUG — RAW CJ VARIANT DATA FOR A PRODUCT
   Temporary diagnostic: shows exactly what CJ's API returns for a
   product's variantList, side by side with our own stored variant
   SKUs — lets us see precisely why a SKU match is failing (case,
   whitespace, wrong CJ product matched, etc.) instead of guessing.
====================================================== */
router.get('/product/:id/debug-cj-raw', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid product id' });
    }
    const Product = (await import('../models/product.js')).default;
    const { decryptCredential } = await import('../utils/shippingProviders/registry.js');
    const { getProductImages } = await import('../utils/shippingProviders/cjdropshipping.js');

    const product = await Product.findById(req.params.id).lean();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const vendor = await Vendor.findById(product.vendor).select('supplierCredentials').lean();
    const rawCred = vendor?.supplierCredentials?.cjdropshipping;
    if (!rawCred) return res.status(400).json({ error: 'Vendor has no CJ credentials' });

    const credential = decryptCredential(rawCred);
    const vid = (product.variants || []).map(v => v.supplierVariantRef || v.sku).find(Boolean);
    const urlMatch = product.supplierUrl && /cjdropshipping\.com/i.test(product.supplierUrl)
      ? (product.supplierUrl.match(/[?&]id=([\w-]+)/) || product.supplierUrl.match(/-p-(\w+)\.html/i))
      : null;
    const pidOverride = urlMatch ? urlMatch[1] : null;

    const result = await getProductImages(vid, product.name, credential, pidOverride);

    res.json({
      searchedWith: vid,
      pidOverride,
      supplierUrl: product.supplierUrl || null,
      ourVariantSkus: (product.variants || []).map(v => ({ sku: v.sku, cjVid: v.cjVid || null })),
      cjResult: result ? {
        error: result.error || null,
        supplier: result.supplier || null,
        supplierUrl: result.supplierUrl || null,
        cjVariants: result.cjVariants || [],
      } : null,
    });
  } catch (err) {
    console.error('CJ raw debug error:', err);
    res.status(500).json({ error: err.message || 'Server error' });
  }
});

/* ======================================================
   CORRECT STALE ITEM SHIPPING COST (ADMIN)
   One-off data-correction tool for orders placed before the
   shipIncluded webhook fix, where item.shippingCost was
   incorrectly stamped non-zero even though nothing was actually
   charged for shipping. Logged for audit purposes.
====================================================== */
router.patch('/:id/items/:itemId/correct-shipping-cost', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }
    const { shippingCost } = req.body;
    if (!Number.isFinite(Number(shippingCost)) || Number(shippingCost) < 0) {
      return res.status(400).json({ error: 'Invalid shippingCost' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const before = item.shippingCost;
    item.shippingCost = Number(shippingCost);

    // vendorOrders[].shipping/.total are a separate snapshot taken at order
    // creation (subtotal + sum of that vendor's items' shippingCost, see
    // stripeWebhook.js) — correcting only item.shippingCost silently leaves
    // these stale, which is exactly what produced the "Items: £X + Shipping:
    // £Y = Total: £Z" summary still showing the old, wrong charge even after
    // the item-level fix. Recompute the affected vendor's entry to match.
    const vendorOrder = order.vendorOrders.find((vo) => String(vo.vendorId) === String(item.vendorId));
    if (vendorOrder) {
      const vendorItems = order.items.filter((i) => String(i.vendorId) === String(item.vendorId));
      const vendorSubtotal = vendorItems.reduce((s, i) => s + Number(i.subtotal || 0), 0);
      const vendorShipping = vendorItems.reduce((s, i) => s + Number(i.shippingCost || 0), 0);
      vendorOrder.shipping = vendorShipping;
      vendorOrder.total = vendorSubtotal + vendorShipping;
      order.markModified('vendorOrders');
    }

    order.markModified('items');
    await order.save();

    console.log(`[admin] Corrected shippingCost on order ${order._id} item ${item._id}: ${before} -> ${item.shippingCost} (by ${req.user._id})`);
    res.json({ success: true, itemId: item._id, before, after: item.shippingCost });
  } catch (err) {
    console.error('Correct shipping cost error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   BACKFILL MISSING refundedAmount (ADMIN)
   One-off data-correction tool for items refunded via the old
   full-order refund worker path, which flipped refundStatus to
   'processed' without ever recording refundedAmount/refundedQuantity
   (fixed going forward in jobs/refundWorker.js). Only touches items
   that are actually 'processed' but still show 0 refunded — recomputes
   using the same formula the code now applies automatically.
====================================================== */
router.patch('/:id/items/:itemId/backfill-refunded-amount', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (item.refundStatus !== 'processed') {
      return res.status(400).json({ error: `Item refundStatus is "${item.refundStatus}", not "processed" — nothing to backfill` });
    }
    if (Number(item.refundedAmount || 0) > 0) {
      return res.status(400).json({ error: `refundedAmount is already £${Number(item.refundedAmount).toFixed(2)} — not zero, refusing to overwrite` });
    }

    const qty = Number(item.quantity || 0);
    const amount = calculateItemRefundAmount(item, qty).total;

    item.refundedQuantity = qty;
    item.refundedAmount = amount;
    item.refundedAt = item.refundedAt || new Date();
    order.markModified('items');
    await order.save();

    console.log(`[admin] Backfilled refundedAmount on order ${order._id} item ${item._id}: 0 -> ${amount} (by ${req.user._id})`);
    res.json({ success: true, itemId: item._id, refundedAmount: amount, refundedQuantity: qty });
  } catch (err) {
    console.error('Backfill refunded amount error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   PER-ITEM CANCEL (ADMIN — TOTAL OVERRIDE)
   Unlike the vendor's own cancel action (Pending/Processing only),
   admin can cancel an item from ANY non-cancelled state — full
   override power. Refunds whatever quantity is still unrefunded;
   triggerItemRefund's own safety cap protects against a stale
   shippingCost ever requesting more than Stripe actually holds.
====================================================== */
router.patch('/:id/items/:itemId/cancel', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (item.status === 'Cancelled') {
      return res.status(400).json({ error: 'Item is already cancelled' });
    }

    if (item.status === 'Delivered') {
      return res.status(400).json({ error: 'This item has already been delivered — use Goodwill Refund instead of Cancel' });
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

    item.statusBeforeCancel = item.status;
    item.status = 'Cancelled';
    item.cancelledAt = new Date();

    // Visible confirmation that CJ was actually asked and agreed, for the
    // common case where that happens instantly and would otherwise look
    // identical to "no CJ check ran at all".
    if (item.cjOrderId && cjResult.cjCancelled) {
      pushItemHistory(item, {
        type: 'cj_cancel_confirmed',
        status: 'processed',
        note: 'CJ confirmed the cancellation — nothing was dispatched, refund scheduled',
      });
    }

    const isPaid = ['paid', 'partially_refunded'].includes((order.paymentStatus || '').toLowerCase());
    const outstandingQty = Math.max(0, Number(item.quantity || 0) - Number(item.refundedQuantity || 0));
    const cancelReason = String(req.body?.reason || '').trim().slice(0, 500) || 'Cancelled by admin';

    // Refund held 24h (refundWorker executes it) so a mistaken click can be stopped.
    let scheduled = null;
    if (isPaid && order.paymentIntentId && outstandingQty > 0 && item.refundStatus !== 'processed') {
      scheduled = scheduleItemRefund(order, item, outstandingQty, {
        kind: 'cancel', reason: cancelReason, actorId: req.user._id, actorRole: 'admin',
      });
    }

    pushUniqueHistory(order, 'Cancelled', `Admin cancelled item: "${item.name}" — ${cancelReason}`);
    queueOrderNotice(order, item, `“${item.name}” was cancelled by Sell4Life. Reason: ${cancelReason}`);

    order.markModified('items');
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

    res.json({
      success: true,
      refunded: false,
      refundScheduled: !!scheduled,
      amount: scheduled?.amount,
      scheduledAt: scheduled?.scheduledAt,
    });
  } catch (err) {
    console.error('Admin item cancel error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   RETRY A CJ ORDER CANCEL (ADMIN)
   On-demand version of attemptCjOrderCancel() — mirrors the vendor route.
====================================================== */
router.patch('/:id/items/:itemId/retry-cj-cancel', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (!item.cjOrderId) return res.status(400).json({ error: 'No CJ order on this item' });
    if (item.cjOrderStatus === 'cancelled') return res.status(400).json({ error: 'Already cancelled on CJ' });

    const before = item.cjOrderStatus;
    await attemptCjOrderCancel(item);

    if (item.cjOrderStatus === before) {
      await order.save();
      return res.status(400).json({ error: 'CJ declined the cancellation — check server logs for the exact reason' });
    }

    let refundResult = null;
    const wasHeld = !!item.cjCancelDenied;
    if (wasHeld) {
      ({ refundResult } = await finalizeCjCancelHold(order, item, null, 'CJ confirmed cancellation on retry'));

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
    console.error('Admin retry CJ cancel error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   ABANDON A CJ-CANCEL HOLD (ADMIN)
   Admin decides to let a held item ship after all, instead of continuing
   to retry a cancellation CJ never confirmed. Never touches Stripe — no
   refund has fired at this point, this just clears the hold/retry state.
====================================================== */
router.patch('/:id/items/:itemId/abandon-cj-cancel', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.itemId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (!item.cjCancelDenied) {
      return res.status(400).json({ error: 'No active cancel hold on this item' });
    }

    abandonCjCancelHold(order, item, 'admin kept the item instead of continuing to cancel');

    order.markModified('items');
    await order.save();

    res.json({ success: true });
  } catch (err) {
    console.error('Admin abandon CJ cancel hold error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   UPDATE ORDER STATUS (ADMIN)
====================================================== */
router.patch('/:id/status', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const { status } = req.body;

    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // =====================================================
    // FINANCIAL FINAL STATE PROTECTION
    // =====================================================

    if (order.paymentStatus === 'refunded') {
      return res.status(400).json({
        error: 'Cannot modify a fully refunded order',
      });
    }

    const now = new Date();

    // =====================================================
    // CANCELLED
    // =====================================================

    // True if any item couldn't be confirmed cancelled by CJ (still in
    // transit) — read further down to skip the blunt whole-order refund
    // in that case, since it would refund for an item that might still
    // arrive; genuinely-cancelled items get refunded individually instead.
    let anyHeld = false;

    if (status === 'Cancelled') {
      const heldVendorIds = new Set();

      for (const item of order.items) {
        if (!['Pending', 'Processing', 'Cancel Requested'].includes(item.status)) continue;

        // Ask CJ FIRST — only advance this item to Cancelled once CJ
        // actually confirms nothing will ship (see holdItemForCjCancelDenied).
        const cjResult = await attemptCjOrderCancel(item);

        if (cjResult.attempted && !cjResult.cjCancelled) {
          holdItemForCjCancelDenied(order, item, cjResult.reason);
          heldVendorIds.add(String(item.vendorId));
          anyHeld = true;
          continue;
        }

        item.statusBeforeCancel = item.status;
        item.status = 'Cancelled';
        item.cancelledAt = now;

        if (item.cjOrderId && cjResult.cjCancelled) {
          pushItemHistory(item, {
            type: 'cj_cancel_confirmed',
            status: 'processed',
            note: 'CJ confirmed the cancellation — nothing was dispatched, refund scheduled',
          });
        }
      }

      order.vendorOrders.forEach((vo) => {
        // A vendorOrder with a held item may still have something in
        // transit — leave its status alone rather than marking it Cancelled.
        if (heldVendorIds.has(String(vo.vendorId))) return;
        vo.status = 'Cancelled';
        vo.cancelledAt = now;
      });

      // Mixed outcome: some items held, some genuinely cancelled. The
      // whole-order refund below refunds the ENTIRE remaining Stripe
      // balance with no per-item split — wrong here, since it would also
      // refund for the held item(s). Schedule refunds (24h, stoppable) only
      // for the items CJ actually confirmed (nothing shipped for those).
      if (anyHeld && order.paymentStatus === 'paid' && order.paymentIntentId) {
        for (const item of order.items) {
          if (item.status !== 'Cancelled' || item.refundStatus === 'processed') continue;
          const outstandingQty = Math.max(0, Number(item.quantity || 0) - Number(item.refundedQuantity || 0));
          if (outstandingQty > 0 && !isItemRefundScheduled(item)) {
            scheduleItemRefund(order, item, outstandingQty, {
              kind: 'cancel', reason: 'Order cancelled by admin', actorId: req.user._id, actorRole: 'admin',
            });
          }
        }
      }
    }

    // =====================================================
    // RETURNED
    // =====================================================

    if (status === 'Returned') {
      order.vendorOrders.forEach((vo) => {
        vo.status = 'Returned';
        vo.returnedAt = now;
      });

      order.items.forEach((item) => {
        if (
          item.status === 'Delivered' ||
          item.returnStatus === 'approved' ||
          item.returnStatus === 'requested'
        ) {
          item.status = 'Returned';

          // FORCE FINAL RETURN STATE
          item.returnStatus = 'returned';

          item.returnQuantity = item.quantity;

          item.returnedAt = now;
        }
      });
    }

    // =====================================================
    // RETURN REJECTED
    // =====================================================

    if (status === 'Return Rejected') {
      order.vendorOrders.forEach((vo) => {
        if (vo.status === 'Return Requested') {
          vo.status = 'Delivered';
        }
      });

      order.items.forEach((item) => {
        if (item.returnStatus === 'requested') {
          item.returnStatus = 'rejected';
        }
      });
    }

    // =====================================================
    // ORDER HISTORY
    // =====================================================

    // Skip the generic "Cancelled" entry when some items are held — the
    // per-item "Cancel Held" entries already pushed above tell the real
    // story, and a blanket "Cancelled" right after would contradict them.
    if (!(status === 'Cancelled' && anyHeld)) {
      pushUniqueHistory(order, status);
    }

    // =====================================================
    // AUTO REFUND SCHEDULING
    // =====================================================

    const alreadyScheduled =
      order.refundStatus === 'scheduled' ||
      order.paymentStatus === 'refund_scheduled' ||
      !!order.refundScheduledAt;

    const alreadyRefunded =
      order.paymentStatus === 'refunded' || order.refundStatus === 'processed';

    if (status === 'Cancelled') {
      queueOrderNoticePerVendor(order, () => 'This order was cancelled by Sell4Life.');
    }

    const shouldScheduleRefund = (status === 'Cancelled' && !anyHeld) || status === 'Returned';

    if (
      shouldScheduleRefund &&
      // partially_refunded too: an order where one item was refunded
      // before still owes the rest (the worker refunds per item then).
      ['paid', 'partially_refunded'].includes(order.paymentStatus) &&
      !alreadyScheduled &&
      !alreadyRefunded
    ) {
      scheduleRefund(order);

      order.vendorOrders.forEach((vo) => {
        if (vo.status === 'Cancelled' || vo.status === 'Returned') {
          vo.refundStatus = 'scheduled';
          vo.refundScheduledAt = order.refundScheduledAt;
          vo.status = 'Refund Scheduled';
        }
      });

      order.items.forEach((item) => {
        // Never re-schedule an item already fully refunded, or one with
        // its own schedule (24h item refund, goodwill, CJ hold).
        if (item.refundStatus === 'processed' || item.returnRefundScheduled || item.goodwillRefund || item.cjCancelDenied) return;
        if (item.status === 'Cancelled' || item.returnStatus === 'returned') {
          item.refundStatus = 'scheduled';
          item.refundScheduledAt = order.refundScheduledAt;
        }
      });

      pushUniqueHistory(order, 'Refund Scheduled', 'Automatic refund scheduled');
    }

    // AUTO REFUND SCHEDULING

    // DERIVED STATUS
    order.status = getDerivedOrderStatus(order);

    await order.save();

    if (status === 'Cancelled') {
      const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
      if (buyerEmail) {
        if (anyHeld) {
          mailCancelHeld({
            to: buyerEmail,
            orderRef: order.shortId || order._id,
            holdHours: CJ_CANCEL_HOLD_HOURS,
          }).catch(() => {});
        } else {
          mailOrderCancelled({
            to: buyerEmail,
            orderRef: order.shortId || order._id,
            refundAmount: order.refundScheduledAt ? Number(order.total || 0) : null,
            refundImmediate: false,
          }).catch(() => {});
        }
      }
    }

    res.json({
      success: true,
      status: order.status,
      paymentStatus: order.paymentStatus,
      held: anyHeld,
    });
  } catch (err) {
    console.error('ADMIN STATUS UPDATE ERROR:', err);

    res.status(500).json({
      error: 'Status update failed',
    });
  }
});
/* ======================================================
   CANCEL SCHEDULED REFUND (ADMIN)
====================================================== */
router.patch('/:id/cancel-refund', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const hasScheduledRefund =
      order.paymentStatus === 'refund_scheduled' ||
      order.refundStatus === 'scheduled' ||
      !!order.refundScheduledAt ||
      order.vendorOrders?.some((vo) => !!vo.refundScheduledAt);

    if (!hasScheduledRefund) {
      return res.status(400).json({
        error: 'No scheduled refund to cancel',
      });
    }

    if (order.paymentStatus === 'refunded') {
      return res.status(400).json({
        error: 'Refund already processed',
      });
    }

    const stopReason = String(req.body?.reason || '').trim().slice(0, 500);
    stopOrderRefundSchedule(order, { who: 'admin', reason: stopReason });

    await order.save();

    const buyer = await order.populate('user', 'email').then(o => o.user).catch(() => null);
    if (buyer?.email) {
      mailCancellationReversed({
        to: buyer.email,
        orderRef: order.shortId || order._id,
      }).catch(() => {});
    }

    res.json({
      success: true,
      message: 'Scheduled refund cancelled',
      status: order.status,
      paymentStatus: order.paymentStatus,
      refundStatus: order.refundStatus,
    });
  } catch (err) {
    console.error('Cancel scheduled refund error:', err);
    res.status(500).json({ error: 'Failed to cancel scheduled refund' });
  }
});

/* ======================================================
   REFUND ORDER (MANUAL)
====================================================== */
router.post('/:id/items/:itemId/refund', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const { quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    if (!mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ error: 'Invalid item id' });
    }

    const order = await Order.findById(id);

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // canRefund() is for whole-order refunds and blocks once any item is refunded.
    // Per-item validation is handled by validateItemRefund() below.
    const item = findOrderItem(order, itemId);

    if (!item) {
      return res.status(404).json({ error: 'Item not found' });
    }

    const check = validateItemRefund(order, item, quantity);

    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }

    const refundQty = Number(quantity);

    const alreadyRefundedQty = Number(item.refundedQuantity || 0);

    if (alreadyRefundedQty >= item.quantity) {
      return res.status(400).json({
        error: 'Item already fully refunded',
      });
    }

    if (refundQty + alreadyRefundedQty > item.quantity) {
      return res.status(400).json({
        error: 'Refund quantity exceeds remaining refundable quantity',
      });
    }

    const refund = calculateItemRefundAmount(item, refundQty);

    // Money hasn't moved yet → hold it 24h (stoppable) like every other
    // person-triggered refund. Only the "worker already refunded the whole
    // order" bookkeeping case below records instantly (no money moves).
    if (!order.stripeRefundId) {
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (!reason) return res.status(400).json({ error: 'Please give a reason for this refund' });
      const scheduled = scheduleItemRefund(order, item, refundQty, {
        kind: 'manual', reason, actorId: req.user._id, actorRole: 'admin',
      });
      order.markModified('items');
      await order.save();
      return res.json({
        success: true,
        scheduled: true,
        amount: scheduled.amount,
        scheduledAt: scheduled.scheduledAt,
        refundStatus: item.refundStatus,
      });
    }

    let stripeRefundId = null;

    if (order.stripeRefundId) {
      // The automated worker already issued a full Stripe refund for this order.
      // Money is already back with the customer — just record the item in the DB.
      console.log('⚠ Order already refunded by worker, recording item refund without new Stripe call');
      stripeRefundId = order.stripeRefundId;
    } else {
      console.log('🚨 STRIPE REFUND EXECUTING');
      // refund.total is GBP (item.price etc. are always GBP) — convert to
      // whatever this order was actually charged in using its OWN stored
      // rate (never a freshly re-fetched live rate), so this stays
      // mathematically consistent with the original charge.
      const { stripeAmount: refundStripeAmount } = convertRefundToChargeCurrency(order, refund.total);
      const stripeRefund = await stripe.refunds.create({
        payment_intent: order.paymentIntentId,
        amount: refundStripeAmount,
        metadata: {
          orderId: String(order._id),
          itemId: String(item._id),
          productId: String(item.productId),
          vendorId: String(item.vendorId),
          quantity: String(refundQty),
        },
      });
      stripeRefundId = stripeRefund.id;
    }

    item.refundedQuantity = Number(item.refundedQuantity || 0) + refundQty;
    item.refundedAmount   = Number(item.refundedAmount || 0) + refund.total;
    item.refundedAt       = new Date();

    item.refundStatus = item.refundedQuantity >= item.quantity ? 'processed' : 'partially_refunded';

    // Called after the item update above so it sees this item's final
    // refundedAmount — recordStripeFeeLossOnce prorates the lost fee to
    // however much of the order has actually been refunded so far.
    await recordStripeFeeLossOnce(order);

    order.paymentStatus = order.items.every((i) => i.refundStatus === 'processed')
      ? 'refunded'
      : 'partially_refunded';

    order.refundStatus = order.paymentStatus === 'refunded' ? 'processed' : 'partially_refunded';

    pushUniqueHistory(
      order,
      item.refundStatus === 'processed' ? 'Refunded' : 'Partially Refunded',
      `Refunded ${item.name} x${refundQty}`
    );

    pushItemHistory(item, {
      type:          item.refundStatus === 'processed' ? 'refund_processed' : 'partial_refund',
      stripeRefundId,
      status:        item.refundStatus,
      quantity:      refundQty,
      amount:        refund.total,
      note:          `Refund processed for ${item.name}`,
      by:            req.user._id,
    });

    await order.save();

    res.json({
      success:        true,
      refundId:       stripeRefundId,
      refundedAmount: refund.total,
      paymentStatus:  order.paymentStatus,
      refundStatus:   item.refundStatus,
    });
  } catch (err) {
    console.error('ITEM REFUND ERROR:', err);
    res.status(500).json({ error: err.message || 'Item refund failed' });
  }
});

/* ======================================================
   GOODWILL REFUND (ADMIN) — no physical return required.
   Defaults to platform-paid (doesn't hit vendor payout) but admin can
   choose to charge it to the vendor instead. Scheduled 24h out, same
   as the vendor-initiated version, processed by the same refundWorker.
====================================================== */

router.post('/:id/items/:itemId/goodwill-refund', authMiddleware, adminMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  const { amount, reason, paidBy } = req.body;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }
  if (!mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid item id' });
  }
  if (!String(reason || '').trim()) {
    return res.status(400).json({ error: 'Please explain why this goodwill refund is being issued' });
  }
  const payer = paidBy === 'vendor' ? 'vendor' : 'platform';

  try {
    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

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
    item.goodwillPaidBy = payer;
    item.refundReason = String(reason).trim();
    item.refundStatus = 'scheduled';
    item.refundRequestedAt = new Date();
    item.refundScheduledAt = scheduledAt;

    pushItemHistory(item, {
      type: 'goodwill_refund_scheduled',
      status: 'scheduled',
      amount: refundAmount,
      note: `Goodwill refund scheduled by admin, paid by ${payer} (executes in 24h unless cancelled): ${item.refundReason}`,
      by: req.user._id,
    });

    pushUniqueHistory(order, 'Goodwill Refund Scheduled', `Goodwill refund of £${refundAmount.toFixed(2)} scheduled for ${item.name} (paid by ${payer})`);
    queueOrderNotice(order, item,
      `Sell4Life scheduled a goodwill refund of ${noticeMoney(refundAmount)} for “${item.name}” — no return needed. It will be sent on ${noticeDate(item.refundScheduledAt)}.`
    );

    order.markModified('items');
    await order.save();

    res.json({ success: true, scheduledAt, amount: refundAmount, paidBy: payer });
  } catch (err) {
    console.error('Admin goodwill refund schedule error:', err);
    res.status(500).json({ error: 'Failed to schedule goodwill refund' });
  }
});

router.patch('/:id/items/:itemId/return-refund/cancel', authMiddleware, adminMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid order id' });
  if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });
  try {
    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const check = canStopItemRefund(item, 'admin');
    if (!check.ok) return res.status(400).json({ error: check.error });
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'Please give a reason for stopping this refund' });
    const { restored } = stopItemRefund(order, item, { reason, actorId: req.user._id, actorRole: 'admin' });
    order.markModified('items');
    order.markModified('vendorOrders');
    await order.save();
    res.json({ success: true, restored });
  } catch (err) {
    console.error('Cancel scheduled return refund error:', err);
    res.status(500).json({ error: 'Failed to cancel scheduled refund' });
  }
});

router.patch('/:id/items/:itemId/goodwill-refund/cancel', authMiddleware, adminMiddleware, async (req, res) => {
  const { id, itemId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }
  if (!mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid item id' });
  }

  try {
    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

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
      note: 'Goodwill refund cancelled by admin before it was processed',
      by: req.user._id,
    });

    pushUniqueHistory(order, 'Goodwill Refund Cancelled', `Goodwill refund cancelled for ${item.name}`);
    queueOrderNotice(order, item, `The scheduled goodwill refund for “${item.name}” was cancelled by Sell4Life.`);

    order.markModified('items');
    await order.save();

    res.json({ success: true });
  } catch (err) {
    console.error('Admin goodwill refund cancel error:', err);
    res.status(500).json({ error: 'Failed to cancel goodwill refund' });
  }
});

/* ======================================================
   APPROVE ITEM RETURN (ADMIN)
====================================================== */
router.patch('/:id/items/:itemId/approve-return', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const { quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const check = validateReturnApproval(order, item, quantity);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const approvedQty = Number(quantity || item.returnRequestedQuantity || 0);
    applyReturnApproval(order, item, quantity, req.user._id);
    await order.save();

    // Email buyer
    const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
    if (buyerEmail) {
      mailReturnStatusChange({ to: buyerEmail, orderRef: order.shortId || order._id, itemName: item.name, approved: true, isCjFulfilled: !!item.cjOrderId }).catch(() => {});
    }

    // Fire-and-forget — never blocks this response, see returnLogic.js.
    triggerCjReturnDispute(order, item, approvedQty).catch(() => {});

    res.json({ success: true, returnStatus: item.returnStatus });
  } catch (err) {
    console.error('Admin approve return error:', err);
    res.status(500).json({ error: 'Failed to approve return' });
  }
});

/* ======================================================
   REJECT ITEM RETURN (ADMIN)
====================================================== */
router.patch('/:id/items/:itemId/reject-return', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const { reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const check = validateReturnRejection(order, item);
    if (!check.ok) return res.status(400).json({ error: check.error });

    applyReturnRejection(order, item, reason, req.user._id);
    await order.save();

    // Email buyer
    const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
    if (buyerEmail) {
      mailReturnStatusChange({ to: buyerEmail, orderRef: order.shortId || order._id, itemName: item.name, approved: false, reason }).catch(() => {});
    }

    res.json({ success: true, returnStatus: item.returnStatus });
  } catch (err) {
    console.error('Admin reject return error:', err);
    res.status(500).json({ error: 'Failed to reject return' });
  }
});

/* ======================================================
   WRONG-ITEM REVIEW (ADMIN) — decide a seller's "wrong item came back"
   report. { decision: 'refund' | 'uphold', note }
     refund → marked returned, the usual 24h-held return refund
     uphold → return refused (no refund), both sides told
====================================================== */
router.patch('/:id/items/:itemId/return-issue', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid id' });
    const decision = req.body?.decision;
    if (!['refund', 'uphold'].includes(decision)) return res.status(400).json({ error: 'Choose refund or uphold' });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (note.length < 3) return res.status(400).json({ error: 'Please give a short reason — it is shown to the buyer and seller' });

    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (item.returnIssue?.status !== 'open') return res.status(400).json({ error: 'There is no open wrong-item report on this item' });

    const now = new Date();
    if (decision === 'refund') {
      const qty = Number(item.returnApprovedQuantity || 0) - Number(item.returnQuantity || 0);
      const check = validateMarkItemReturned(order, item, qty);
      if (!check.ok) return res.status(400).json({ error: check.error });
      if (['scheduled', 'processing'].includes(item.refundStatus)) return res.status(400).json({ error: 'A refund is already scheduled or processing for this item' });
      applyMarkItemReturned(order, item, qty, 'used', req.user._id);
      scheduleItemRefund(order, item, qty, {
        kind: 'return', reason: `Wrong-item report reviewed: buyer refunded (${note})`, actorId: req.user._id, actorRole: 'admin',
      });
      queueOrderNotice(order, item, `Sell4Life reviewed the return of “${item.name}” and the buyer will be refunded. Note: ${note}`);
    } else {
      applyReturnRejection(order, item, `The item returned doesn't match the one the seller sent. ${note}`, req.user._id);
      const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email).catch(() => null));
      if (buyerEmail) {
        mailReturnStatusChange({ to: buyerEmail, orderRef: order.shortId || order._id, itemName: item.name, approved: false, reason: `The item returned doesn't match the one the seller sent. ${note}` }).catch(() => {});
      }
    }

    item.returnIssue.status = decision === 'refund' ? 'refunded' : 'upheld';
    item.returnIssue.resolvedAt = now;
    item.returnIssue.resolvedBy = req.user._id;
    item.returnIssue.resolutionNote = note;
    pushItemHistory(item, {
      type: 'return_issue_resolved',
      status: item.returnStatus,
      note: decision === 'refund' ? `Admin reviewed the wrong-item report: buyer refunded (${note})` : `Admin upheld the seller's wrong-item report: return refused (${note})`,
      by: req.user._id,
      at: now,
    });
    order.vendorOrders.forEach((vo) => { vo.status = getDerivedVendorStatus(vo, order.items); });
    order.status = getDerivedOrderStatus(order);
    order.markModified('items');
    await order.save();
    res.json({ success: true, returnStatus: item.returnStatus, refundStatus: item.refundStatus, returnIssue: item.returnIssue });
  } catch (err) {
    console.error('Admin wrong-item review error:', err);
    res.status(500).json({ error: 'Failed to save the decision' });
  }
});

// Serial photos (seller's label, buyer's return, seller's "what arrived") for review.
router.get('/:id/items/:itemId/serial/photo/:photoId', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId, photoId } = req.params;
    if (![id, itemId, photoId].every((x) => mongoose.Types.ObjectId.isValid(x))) return res.status(400).json({ error: 'Invalid id' });
    const photo = await SerialPhoto.findOne({ _id: photoId, order: id, itemId }).select('+data mime');
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    res.set('Content-Type', photo.mime);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(photo.data);
  } catch (err) {
    console.error('Admin serial photo error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   MARK ITEM RETURNED (ADMIN)
====================================================== */
router.patch('/:id/items/:itemId/mark-returned', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const { quantity, condition } = req.body;
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'Please give a reason for marking this item returned' });

    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const check = validateMarkItemReturned(order, item, quantity);
    if (!check.ok) return res.status(400).json({ error: check.error });

    if (item.returnIssue?.status === 'open') {
      return res.status(400).json({ error: 'The seller reported the wrong item came back. Use Review wrong item to decide.' });
    }

    if (['scheduled', 'processing'].includes(item.refundStatus)) {
      return res.status(400).json({ error: 'A refund is already scheduled or processing for this item' });
    }

    const returnedQty = Number(quantity || item.returnApprovedQuantity || 0);
    applyMarkItemReturned(order, item, quantity, condition, req.user._id);

    // Refund is held 24h (refundWorker executes it) so a mistaken click
    // can still be stopped — it used to go to Stripe immediately.
    const { amount, scheduledAt } = scheduleItemRefund(order, item, returnedQty, {
      kind: 'return', reason, actorId: req.user._id, actorRole: 'admin',
    });
    order.status = getDerivedOrderStatus(order);

    order.markModified('items');
    await order.save();

    res.json({ success: true, returnStatus: item.returnStatus, refundStatus: item.refundStatus, scheduledAt, amount });
  } catch (err) {
    console.error('Admin mark returned error:', err);
    res.status(500).json({ error: 'Failed to mark item returned' });
  }
});

// Temporary — one-off correction for order items snapshotted with the
// product's generic main image instead of the purchased variant's own
// image (bug fixed in orders.js/cart.js/stripeWebhook.js; this repairs
// items that were saved before that fix went live).
router.post('/:id/items/:itemId/fix-image', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id, itemId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid order id' });
    if (!mongoose.Types.ObjectId.isValid(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const product = await Product.findById(item.productId);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const variantSku = item.variantSku || '';
    const matchedVariant = variantSku
      ? (product.variants || []).find(v => v.sku && v.sku.trim() === variantSku.trim())
      : null;

    const oldImage = item.image;
    item.image = matchedVariant?.image || product.images?.[0] || '/assets/images/products/sell4life-placeholder.png';

    order.markModified('items');
    await order.save();

    res.json({ orderId: order._id, itemId: item._id, oldImage, newImage: item.image });
  } catch (err) {
    console.error('Fix item image error:', err);
    res.status(500).json({ error: 'Server error', message: err.message });
  }
});

export default router;
