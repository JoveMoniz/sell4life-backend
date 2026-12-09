// ======================================================
// SELL4LIFE – STRIPE WEBHOOK (HARDENED VERSION)
// ======================================================
import { pushUniqueHistory } from '../utils/historyLogic.js';
import { mailOrderConfirmation, mailNewOrderVendor, mailRefundConfirmed, mailAdminDisputeOpened, mailVendorDisputeOpened, mailVendorDisputeResolved } from '../utils/email.js';
import express from 'express';
import stripe from '../config/stripe.js';
import Order from '../models/order.js';
import User from '../models/user.js';
import Product from '../models/product.js';
import Vendor from '../models/vendor.js';
import cjProvider from '../utils/shippingProviders/cjdropshipping.js';
import { decryptCredential } from '../utils/shippingProviders/registry.js';
import { resolveAcceptedOffer, markOfferCompleted } from '../utils/offerLogic.js';
import { recordDisputeFeeOnce } from '../utils/platformExpense.js';

const router = express.Router();

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

if (!WEBHOOK_SECRET) {
  console.warn('⚠ STRIPE_WEBHOOK_SECRET is missing (dev mode)');
}

/* ======================================================
   STRIPE WEBHOOK
====================================================== */

router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!WEBHOOK_SECRET) {
    console.error('❌ Refusing webhook: STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(503).send('Webhook not configured');
  }

  const signature = req.headers['stripe-signature'];

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, signature, WEBHOOK_SECRET);
  } catch (err) {
    console.error('❌ Webhook verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    console.log('🔥 Stripe event:', event.type);

    /* ======================================================
       PAYMENT SUCCESS
    ====================================================== */

    if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object;

      console.log('📦 FULL METADATA:', paymentIntent.metadata);

      // -----------------------------
      // SAFE METADATA PARSING
      // -----------------------------
      let rawItems = [];

      try {
        rawItems = JSON.parse(paymentIntent.metadata.items || '[]');
      } catch (e) {
        console.error('❌ Invalid metadata JSON:', paymentIntent.metadata.items);
        throw new Error('Invalid metadata format');
      }

      const userId = paymentIntent.metadata.userId;

      if (!userId) {
        throw new Error('Missing userId in metadata');
      }

      if (!rawItems.length) {
        console.error('❌ CRITICAL: No items in metadata');
        throw new Error('Missing items metadata');
      }

      const items = [];
      const vendorFreeReturnsCache = {};
      const acceptedOffersToComplete = [];

      // -----------------------------
      // BUILD ITEMS FROM DATABASE
      // -----------------------------
      for (const raw of rawItems) {
        const product = await Product.findOne({
          _id: raw.productId,
          active: true,
          archived: { $ne: true },
        });

        if (!product) {
          throw new Error(`Product not found: ${raw.productId}`);
        }

        const quantity = Number(raw.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw new Error('Invalid quantity');
        }
        // Resolve the actual variant sub-document the buyer selected (if any),
        // so its own price/attributes (not just the base product's) land on
        // the order item — the same match is reused below for the CJ
        // auto-order vid lookup.
        const matchedVariant = raw.variantSku
          ? (product.variants || []).find(v => v.sku && v.sku.trim() === String(raw.variantSku).trim())
          : null;

        // Re-verify an accepted offer the same way orders.js did when the
        // PaymentIntent amount was calculated — never trust the metadata
        // price, only the amount stored on our own message record.
        let price = Number((matchedVariant?.price != null) ? matchedVariant.price : product.price);
        if (raw.offerMessageId) {
          const offer = await resolveAcceptedOffer({
            offerMessageId: raw.offerMessageId,
            buyerId: userId,
            productId: product._id,
          });
          if (offer) {
            price = offer.amount;
            acceptedOffersToComplete.push(offer);
          }
        }
        // Must match the same check used when the PaymentIntent amount was
        // calculated (orders.js) — otherwise a shipIncluded product ends up
        // with a non-zero shippingCost stamped on the order even though
        // nothing was actually charged for shipping.
        const shippingCost = product.shipIncluded ? 0 : Number(product.shippingCost || 0);
        const subtotal = price * quantity;

        // Resolve free-returns: product-level override wins, else the vendor's store default
        let freeReturns;
        if (typeof product.freeReturns === 'boolean') {
          freeReturns = product.freeReturns;
        } else {
          const vendorIdStr = String(product.vendor);
          if (!(vendorIdStr in vendorFreeReturnsCache)) {
            const v = await Vendor.findById(product.vendor).select('freeReturns');
            vendorFreeReturnsCache[vendorIdStr] = !!v?.freeReturns;
          }
          freeReturns = vendorFreeReturnsCache[vendorIdStr];
        }

        items.push({
          productId: product._id,
          vendorId: product.vendor,
          variantSku: raw.variantSku || '',
          attributes: matchedVariant?.attributes || {},
          name: product.name || 'Unknown Product',
          price,
          quantity,
          subtotal,
          shippingCost,
          freeReturns,
          supplier: product.supplier || '',
          supplierUrl: product.supplierUrl || '',
          image: matchedVariant?.image || product.images?.[0] || '/assets/images/products/sell4life-placeholder.png',
        });
      }

      // -----------------------------
      // PREVENT DUPLICATES
      // -----------------------------
      const existingOrder = await Order.findOne({
        paymentIntentId: paymentIntent.id,
      });

      if (existingOrder) {
        console.log('⚠ Order already exists:', existingOrder._id);
        return res.json({ received: true });
      }

      // -----------------------------
      // UPDATE INVENTORY
      // -----------------------------
      for (const item of items) {
        const product = await Product.findById(item.productId);

        if (product.trackInventory) {
          if (product.stock < item.quantity) {
            throw new Error(`${product.name} out of stock`);
          }
          product.stock -= item.quantity;
        }

        product.salesCount = (product.salesCount || 0) + item.quantity;
        await product.save();
      }

      // -----------------------------
      // VENDOR SPLIT
      // -----------------------------
      const vendorMap = {};

      for (const item of items) {
        const v = item.vendorId.toString();
        if (!vendorMap[v]) vendorMap[v] = [];
        vendorMap[v].push(item);
      }

      const vendorOrders = Object.keys(vendorMap).map((vendorId) => {
        const list = vendorMap[vendorId];
        const subtotal  = list.reduce((s, i) => s + i.subtotal, 0);
        const shipping  = list.reduce((s, i) => s + Number(i.shippingCost || 0), 0);

        return {
          vendorId,
          items: list,
          subtotal,
          shipping,
          tax: 0,
          total: subtotal + shipping,
          status: 'Pending',
        };
      });

      // -----------------------------
      // CREATE ORDER
      // -----------------------------
      const orderSubtotal = items.reduce((s, i) => s + i.subtotal, 0);
      const orderShipping = Number(paymentIntent.metadata.shipping || 0);

      let shippingAddress;
      try {
        shippingAddress = paymentIntent.metadata.shippingAddress
          ? JSON.parse(paymentIntent.metadata.shippingAddress)
          : undefined;
      } catch (_) {
        shippingAddress = undefined;
      }

      let displayCurrency;
      try {
        displayCurrency = paymentIntent.metadata.displayCurrency
          ? JSON.parse(paymentIntent.metadata.displayCurrency)
          : undefined;
      } catch (_) {
        displayCurrency = undefined;
      }

      // What was actually charged (see utils/chargeCurrency.js) — GBP/1
      // for every order that predates this or wasn't converted. order.total
      // itself must stay GBP always; see the gbpTotal metadata comment in
      // orders.js for why it can't be reverse-derived from paymentIntent.amount.
      const chargeCurrency = paymentIntent.metadata.chargeCurrency || 'GBP';
      const chargeAmount = Number(paymentIntent.metadata.chargeAmount || 0);
      const chargeToGbpRate = Number(paymentIntent.metadata.chargeToGbpRate || 1);
      const gbpTotal = paymentIntent.metadata.gbpTotal
        ? Number(paymentIntent.metadata.gbpTotal)
        : paymentIntent.amount / 100; // pre-existing PaymentIntents created before this field existed

      // Order.email was defined on the schema but never actually populated
      // here — every order in the system had it blank. Needed so pages that
      // can't rely on a login session (e.g. the thank-you page after a
      // guest checkout that matched an existing account) can still show
      // whose order this is / pre-fill a sign-in email.
      const buyerForEmail = await User.findById(userId).select('email').lean();

      let order;
      try {
        order = await Order.create({
          user: userId,
          email: buyerForEmail?.email,
          items,
          vendorOrders,
          subtotal: orderSubtotal,
          shippingAmount: orderShipping,
          total: gbpTotal,
          status: 'Pending',
          paymentStatus: 'paid',
          paymentIntentId: paymentIntent.id,
          shippingAddress,
          analyticsSessionId: paymentIntent.metadata?.analyticsSessionId || '',
          displayCurrencyCode: displayCurrency?.code || 'GBP',
          displayCurrencySymbol: displayCurrency?.symbol || '£',
          displayCurrencyRate: displayCurrency?.rate || 1,
          chargeCurrency,
          chargeAmount,
          chargeToGbpRate,
          statusHistory: [],
        });
      } catch (createErr) {
        // The existingOrder check above is check-then-act, not atomic — if Stripe
        // redelivers this webhook while an earlier delivery's Order.create() is
        // still in flight, both can pass that check. The unique index on
        // paymentIntentId is the real guard: the loser hits a duplicate-key error
        // here instead of creating a second Order (and a second CJ auto-order).
        if (createErr?.code === 11000 && 'paymentIntentId' in (createErr?.keyPattern || {})) {
          console.log('⚠ Duplicate order creation prevented for PaymentIntent:', paymentIntent.id);
          return res.json({ received: true });
        }
        throw createErr;
      }

      // Only mark offers consumed once the order genuinely exists — an
      // earlier throw (or the duplicate-order branch above) must leave them
      // untouched so a retried webhook delivery can still complete safely.
      for (const offer of acceptedOffersToComplete) {
        try { await markOfferCompleted(offer.convo, offer.msg); }
        catch (e) { console.error('Failed to mark offer completed:', e.message); }
      }

      pushUniqueHistory(order, 'Pending', 'Payment successful');

      // Fetch actual Stripe fee from balance transaction
      try {
        const chargeId = paymentIntent.latest_charge;
        if (chargeId) {
          const charge = await stripe.charges.retrieve(chargeId);
          if (charge.balance_transaction) {
            const balanceTxn = await stripe.balanceTransactions.retrieve(charge.balance_transaction);
            order.stripeFeeAmount = Number((balanceTxn.fee / 100).toFixed(2));
          }
        }
      } catch (feeErr) {
        // Non-fatal — fall back to estimate at display time
        console.warn('Could not retrieve Stripe fee:', feeErr.message);
      }

      await order.save();

      console.log('🎉 Order created:', order._id);

      // Recalculate HMRC threshold for each vendor in this order (non-blocking)
      (async () => {
        try {
          const { recalcHmrcStatus } = await import('../utils/hmrcThreshold.js');
          const vendorIds = [...new Set(items.map(i => String(i.vendorId)))];
          for (const vid of vendorIds) {
            await recalcHmrcStatus(vid);
          }
        } catch (err) {
          console.warn('[hmrc] Threshold recalc failed:', err.message);
        }
      })();

      // Auto-create matching orders on CJ (unpaid — payType "3") for any
      // CJ-sourced item belonging to a professional vendor with CJ
      // credentials connected. Never blocks order confirmation — failures
      // are recorded on the item so the vendor can place it manually.
      (async () => {
        if (!shippingAddress) return;
        try {
          const vendorCache = {};
          let changed = false;

          for (const item of order.items) {
            try {
              const vendorIdStr = String(item.vendorId);
              if (!(vendorIdStr in vendorCache)) {
                vendorCache[vendorIdStr] = await Vendor.findById(item.vendorId).lean();
              }
              const vendor = vendorCache[vendorIdStr];
              if (!vendor || vendor.type !== 'professional') continue;

              const rawCred = vendor.supplierCredentials?.cjdropshipping;
              if (!rawCred) continue;

              const product = await Product.findById(item.productId).select('variants shippingOriginCountry').lean();
              const variants = product?.variants || [];
              const matched = variants.find(v => v.sku && item.variantSku && v.sku.trim() === item.variantSku.trim());
              // Only fall back to "any variant with a cjVid" when there's genuinely
              // no choice to get wrong (0 or 1 variants total). For a real
              // multi-variant product, guessing risks shipping the wrong
              // color/size — skip and flag it for manual ordering instead.
              const vid = matched?.cjVid || (variants.length <= 1 ? variants.find(v => v.cjVid)?.cjVid : null);
              if (!vid) {
                // This vendor is already confirmed professional with CJ credentials
                // connected, so ANY item that looks CJ-sourced (has a real sku on at
                // least one variant) but couldn't resolve a vid is worth surfacing —
                // this used to only fire for multi-variant products, which silently
                // dropped single-variant failures with no signal to the vendor at all.
                const looksCjSourced = variants.some(v => v.sku);
                if (looksCjSourced) {
                  item.cjOrderStatus = 'failed';
                  item.cjOrderError = matched
                    ? 'Ordered variant has no CJ product mapping — place this order manually'
                    : 'Could not match the ordered variant to a CJ product — place this order manually';
                  changed = true;
                }
                continue; // not a CJ-sourced item, or ambiguous/unmapped variant
              }

              const credential = decryptCredential(rawCred);
              const result = await cjProvider.createOrder({
                orderNumber: `${order.shortId || order._id}-${item._id}`,
                vid,
                quantity: item.quantity,
                destinationCountry: shippingAddress.country || 'GB',
                // Book from the same warehouse the buyer was quoted at
                // checkout (product.shippingOriginCountry, set by CJ sync),
                // not always China.
                startCountryCode: product?.shippingOriginCountry || 'CN',
                address: shippingAddress,
              }, credential);

              if (result?.error) {
                item.cjOrderStatus = 'failed';
                item.cjOrderError = result.error;
                console.warn(`[cj-auto-order] failed for item ${item._id}:`, result.error);
              } else {
                item.cjOrderId = result.orderId || '';
                item.cjOrderNumber = result.orderNumber || '';
                item.cjOrderStatus = result.status || 'CREATED';
                item.cjOrderCreatedAt = new Date();
                console.log(`[cj-auto-order] created for item ${item._id}: ${result.orderId}`);
              }
              changed = true;
            } catch (itemErr) {
              console.warn('[cj-auto-order] item error:', itemErr.message);
              // A thrown error (bad credentials, DB hiccup, etc.) used to leave the
              // item with no status at all — same invisible failure as an unresolved
              // vid. Surface it the same way so it's never silently unfulfilled.
              try {
                item.cjOrderStatus = 'failed';
                item.cjOrderError = `Unexpected error creating CJ order — place this order manually (${itemErr.message})`;
                changed = true;
              } catch (_) { /* item itself unusable — nothing more we can do */ }
            }
          }

          if (changed) {
            order.markModified('items');
            await order.save();
          }
        } catch (err) {
          console.warn('[cj-auto-order] failed:', err.message);
        }
      })();

      // Fire emails (non-blocking) — buyer and each vendor's notification are
      // deliberately independent try/catches now: this used to be one shared
      // try block, so a failed/guest-order buyer lookup could silently abort
      // the vendor-notification loop right after it, losing both emails for
      // what looked like one small lookup issue.
      (async () => {
        console.log('[email] Starting email dispatch for order:', order._id);

        try {
          // order.email is always populated at checkout (guest or logged-in
          // buyer alike) — prefer it over User.findById(userId), which
          // resolves to nothing for a guest order (no account exists) and
          // previously left guest buyers with no confirmation email at all.
          const buyerEmail = order.email || (userId ? (await User.findById(userId).lean())?.email : null);
          console.log('[email] Buyer email resolved to:', buyerEmail || 'NOT FOUND');
          if (buyerEmail) {
            await mailOrderConfirmation({
              to: buyerEmail,
              orderRef: order.shortId || String(order._id).slice(-8).toUpperCase(),
              items: items.map(i => ({ name: i.name, qty: i.quantity, price: i.subtotal })),
              total: order.total,
              currencySymbol: order.displayCurrencySymbol,
              currencyRate: order.displayCurrencyRate,
              shippingAddress: shippingAddress
                ? [shippingAddress.name, shippingAddress.address1, shippingAddress.address2, shippingAddress.city, shippingAddress.county, shippingAddress.postcode]
                    .filter(Boolean).join(', ')
                : '',
            });
            console.log('[email] Buyer confirmation sent to:', buyerEmail);
          }
        } catch (buyerEmailErr) {
          console.warn('[email] Buyer confirmation failed:', buyerEmailErr.message, buyerEmailErr.stack);
        }

        const vendorIds = [...new Set(items.map(i => String(i.vendorId)))];
        for (const vid of vendorIds) {
          try {
            const vendor = await Vendor.findById(vid).populate('userId', 'email').lean();
            const vendorEmail = vendor?.userId?.email;
            console.log('[email] Vendor email for', vid, ':', vendorEmail || 'NOT FOUND');
            if (vendorEmail) {
              const vendorItems = items.filter(i => String(i.vendorId) === vid);
              await mailNewOrderVendor({
                to: vendorEmail,
                storeName: vendor.storeName || 'Your Store',
                orderRef: order.shortId || String(order._id).slice(-8).toUpperCase(),
                items: vendorItems.map(i => ({ name: i.name, qty: i.quantity })),
              });
              console.log('[email] Vendor notification sent to:', vendorEmail);
            }
          } catch (vendorEmailErr) {
            console.warn(`[email] Vendor notification failed for ${vid}:`, vendorEmailErr.message, vendorEmailErr.stack);
          }
        }
      })();
    }

    /* ======================================================
   REFUND EVENT
====================================================== */
    if (event.type === 'charge.refunded' || event.type === 'charge.refund.updated') {
      const refund = event.data.object;

      const paymentIntentId = refund.payment_intent;

      console.log('💰 Refund event:', paymentIntentId);

      const order = await Order.findOne({
        paymentIntentId,
      });

      if (!order) {
        console.log('⚠ No order found for refund');
        return res.json({ received: true });
      }

      // =====================================================
      // PREVENT DUPLICATE PROCESSING
      // =====================================================

      if (order.stripeRefundId === refund.id) {
        console.log('⚠ Refund already processed');
        return res.json({ received: true });
      }

      // =====================================================
      // REFUND TOTALS
      // =====================================================

      const refundedAmount = Number(refund.amount || 0) / 100;

      order.refundAmount = Number(order.refundAmount || 0) + refundedAmount;

      const fullyRefunded = Number(order.refundAmount || 0) >= Number(order.total || 0);

      // =====================================================
      // PAYMENT STATE
      // =====================================================

      order.paymentStatus = fullyRefunded ? 'refunded' : 'partially_refunded';

      order.refundStatus = fullyRefunded ? 'processed' : 'partially_refunded';

      order.refundScheduledAt = null;

      order.refundedAt = new Date();

      // =====================================================
      // CLEAR VENDOR REFUND SCHEDULES
      // =====================================================

      order.vendorOrders.forEach((vo) => {
        vo.refundScheduledAt = null;

        if (vo.refundStatus === 'scheduled') {
          vo.refundStatus = fullyRefunded ? 'processed' : 'partially_refunded';
        }

        if (vo.status === 'Refund Scheduled') {
          vo.status = fullyRefunded ? 'Refunded' : 'Partially Refunded';
        }
      });

      // =====================================================
      // CLEAR ITEM REFUND SCHEDULES
      // =====================================================

      order.items.forEach((item) => {
        item.refundScheduledAt = null;

        if (item.refundStatus === 'scheduled') {
          item.refundStatus = fullyRefunded ? 'processed' : 'partially_refunded';
        }
      });

      // =====================================================
      // MARK ARRAYS AS MODIFIED
      // =====================================================

      order.markModified('vendorOrders');
      order.markModified('items');

      // =====================================================
      // HISTORY
      // =====================================================

      const alreadyRefunded = order.statusHistory.some((h) => h.status === 'Refunded');

      if (!alreadyRefunded) {
        pushUniqueHistory(
          order,
          fullyRefunded ? 'Refunded' : 'Partially Refunded',
          'Refund confirmed by Stripe'
        );
      }

      // =====================================================
      // SAVE STRIPE REFUND ID
      // =====================================================

      order.stripeRefundId = refund.id;

      await order.save();

      // Email buyer refund confirmation — order.email (always populated at
      // checkout, guest or not) preferred over the linked user account,
      // which is empty for a guest order and previously left guest buyers
      // with no refund confirmation at all, same bug as the order-placed
      // email fixed above.
      try {
        const buyerEmail = order.email || (await order.populate('user', 'email').then(o => o.user?.email));
        if (buyerEmail) {
          await mailRefundConfirmed({ to: buyerEmail, orderRef: order.shortId || order._id, amount: refundedAmount });
        }
      } catch (emailErr) {
        console.warn('[email] Refund email failed:', emailErr.message);
      }

      console.log('↩ Order refunded:', order._id);
    }
    /* ======================================================
       DISPUTE OPENED
    ====================================================== */
    if (event.type === 'charge.dispute.created') {
      const dispute = event.data.object;
      const paymentIntentId = dispute.payment_intent;

      if (!paymentIntentId) {
        console.warn('⚠ Dispute has no payment_intent:', dispute.id);
      } else {
        const order = await Order.findOne({ paymentIntentId });

        if (!order) {
          console.warn('⚠ No order found for dispute:', dispute.id);
        } else {
          const alreadyRecorded = order.disputes.some(d => d.stripeDisputeId === dispute.id);

          if (!alreadyRecorded) {
            order.disputes.push({
              stripeDisputeId: dispute.id,
              amount:          dispute.amount / 100,
              currency:        (dispute.currency || 'gbp').toUpperCase(),
              reason:          dispute.reason || 'unknown',
              status:          dispute.status,
              evidenceDueBy:   dispute.evidence_details?.due_by
                ? new Date(dispute.evidence_details.due_by * 1000) : null,
              createdAt:       new Date(dispute.created * 1000),
            });
            order.markModified('disputes');
            pushUniqueHistory(order, 'Disputed', `Chargeback opened: ${dispute.reason}`);
            await order.save();
            console.log('⚠ Dispute recorded on order:', order._id);

            await recordDisputeFeeOnce({
              orderId: order._id,
              stripeDisputeId: dispute.id,
              amount: order.disputes.find(d => d.stripeDisputeId === dispute.id)?.stripeFee ?? 15,
              occurredAt: new Date(dispute.created * 1000),
            });

            const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();

            try {
              const admins = await User.find({ role: 'admin' }).select('email').lean();
              for (const admin of admins) {
                if (!admin.email) continue;
                await mailAdminDisputeOpened({
                  to: admin.email,
                  orderRef,
                  orderId: String(order._id),
                  amount: dispute.amount / 100,
                  currency: dispute.currency,
                  reason: dispute.reason,
                  evidenceDueBy: dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000) : null,
                });
              }
            } catch (alertErr) {
              console.warn('[email] Dispute admin alert failed:', alertErr.message);
            }

            // Every vendor on the order is potentially affected — a dispute
            // is on the whole charge, not one item, and vendorBalance.js
            // already prorates a lost dispute's deduction across all of them.
            try {
              const vendorIds = [...new Set(order.items.map(i => String(i.vendorId)))];
              for (const vid of vendorIds) {
                const vendor = await Vendor.findById(vid).populate('userId', 'email').lean();
                const vendorEmail = vendor?.userId?.email;
                if (!vendorEmail) continue;
                await mailVendorDisputeOpened({ to: vendorEmail, storeName: vendor.storeName || 'Your Store', orderRef });
              }
            } catch (vendorAlertErr) {
              console.warn('[email] Dispute vendor alert failed:', vendorAlertErr.message);
            }
          }
        }
      }
    }

    /* ======================================================
       DISPUTE UPDATED / CLOSED
    ====================================================== */
    if (event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
      const dispute = event.data.object;
      const paymentIntentId = dispute.payment_intent;

      if (paymentIntentId) {
        const order = await Order.findOne({ paymentIntentId });

        if (order) {
          const existing = order.disputes.find(d => d.stripeDisputeId === dispute.id);

          if (existing) {
            existing.status    = dispute.status;
            existing.updatedAt = new Date();

            if (dispute.status === 'lost' || dispute.status === 'won') {
              existing.resolvedAt = new Date();
            }
            order.markModified('disputes');

            if (dispute.status === 'won') {
              pushUniqueHistory(order, 'Dispute Won', 'Chargeback resolved in your favour');
            } else if (dispute.status === 'lost') {
              pushUniqueHistory(order, 'Dispute Lost', 'Chargeback resolved — funds returned to customer');
            }

            await order.save();
            console.log(`⚡ Dispute ${dispute.status} on order:`, order._id);

            if (dispute.status === 'won' || dispute.status === 'lost') {
              try {
                const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
                const vendorIds = [...new Set(order.items.map(i => String(i.vendorId)))];
                for (const vid of vendorIds) {
                  const vendor = await Vendor.findById(vid).populate('userId', 'email').lean();
                  const vendorEmail = vendor?.userId?.email;
                  if (!vendorEmail) continue;
                  await mailVendorDisputeResolved({ to: vendorEmail, storeName: vendor.storeName || 'Your Store', orderRef, won: dispute.status === 'won' });
                }
              } catch (vendorAlertErr) {
                console.warn('[email] Dispute resolution vendor alert failed:', vendorAlertErr.message);
              }
            }
          }
        }
      }
    }
    /* ======================================================
       CONNECTED ACCOUNT UPDATED (vendor payout status)
    ====================================================== */
    if (event.type === 'account.updated') {
      const account = event.data.object;
      const vendor = await Vendor.findOne({ stripeAccountId: account.id });

      if (vendor) {
        const payoutEnabled = !!account.payouts_enabled;
        if (vendor.payoutEnabled !== payoutEnabled) {
          vendor.payoutEnabled = payoutEnabled;
          await vendor.save();
          console.log(`🏦 Vendor ${vendor._id} payoutEnabled -> ${payoutEnabled}`);
        }
      }
    }
  } catch (err) {
    console.error('❌ Webhook error:', err);
    return res.status(500).json({ error: 'Webhook failed' });
  }

  res.json({ received: true });
});

export default router;
