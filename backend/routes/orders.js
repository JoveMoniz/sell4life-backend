// ======================================================
// SELL4LIFE – ORDERS ROUTES
// CLEAN + CONSISTENT + ITEM-LEVEL RETURN FOUNDATION
// ======================================================

import express from 'express';
import mongoose from 'mongoose';
import crypto from 'crypto';
import bcrypt from 'bcrypt';

import {
  canRequestCancel,
  getDerivedOrderStatus,
  getDerivedVendorStatus,
  getDerivedPaymentStatus,
} from '../utils/orderLogic.js';

import { pushUniqueHistory, pushItemHistory } from '../utils/historyLogic.js';
import { mailVendorCancelRequest } from '../utils/email.js';

import { findOrderItem, validateReturnRequest, applyReturnRequest } from '../utils/returnLogic.js';

import Vendor from '../models/vendor.js';
import Order from '../models/order.js';
import SerialPhoto from '../models/serialPhoto.js';
import { decodeImage } from './vendorSerial.js';
import { readSerialFromImage, cleanSerial, serialsMatch } from '../utils/serialRead.js';
import Product from '../models/product.js';
import User from '../models/user.js';

import stripe from '../config/stripe.js';

import authMiddleware from '../middleware/authMiddleware.js';
import { resolveAcceptedOffer } from '../utils/offerLogic.js';
import { isCountryAllowedByScope } from '../utils/shippingScope.js';
import { getShippingCostDiagnostic } from '../utils/shippingProviders/cjdropshipping.js';
import { decryptCredential } from '../utils/shippingProviders/registry.js';
import { getPlatformConfig } from '../models/platformConfig.js';
import { COOKIE_OPTS, createUniqueUsername, createToken, verifyToken } from '../utils/authTokens.js';
import { buildRegistrationAttribution } from './auth.js';
import { resolveChargeCurrency, convertGbpToCharge } from '../utils/chargeCurrency.js';
import { queueOrderNotice, queueOrderNoticePerVendor } from '../utils/orderNotices.js';

const router = express.Router();

/* ======================================================
   NORMALIZE ORDER
====================================================== */

// Strip vendor-internal/private fields before an item ever reaches the buyer
// (supplier sourcing info must never leak to the customer who bought it).
function sanitizeItemForBuyer(item) {
  const obj = typeof item.toObject === 'function' ? item.toObject() : { ...item };
  delete obj.supplier;
  delete obj.supplierUrl;
  // The serial of the unit sent stays private: a returning buyer must read
  // it off the device itself, so it can't be copied from here.
  // The buyer only learns THAT a serial is needed for a return.
  obj.serialRequired = !!obj.shippedSerial?.number;
  delete obj.shippedSerial;
  if (obj.returnSerial) {
    obj.returnSerial = obj.returnSerial.number
      ? { number: obj.returnSerial.number, recordedAt: obj.returnSerial.recordedAt }
      : undefined;
    if (!obj.returnSerial) delete obj.returnSerial;
  }
  // Only the state of a wrong-item report, not the seller's serials/notes.
  if (obj.returnIssue) {
    obj.returnIssue = obj.returnIssue.status
      ? { kind: obj.returnIssue.kind, status: obj.returnIssue.status, reportedAt: obj.returnIssue.reportedAt, resolvedAt: obj.returnIssue.resolvedAt }
      : undefined;
    if (!obj.returnIssue) delete obj.returnIssue;
  }
  return obj;
}

function normalizeOrder(order) {
  return {
    id: order._id.toString(),
    shortId: order.shortId,

    user: order.user,
    email: order.email,

    items: (order.items || []).map(sanitizeItemForBuyer),
    vendorOrders: (order.vendorOrders || []).map((vo) => ({
      vendorId:       String(vo.vendorId),
      vendorStoreName: vo.vendorStoreName || vo.vendorName || '',
      // Worked out from the items (like the admin view) — the stored value
      // isn't updated by every action (e.g. a seller approving a return).
      status:         getDerivedVendorStatus(vo, order.items || []),
      trackingNumber: vo.trackingNumber || '',
      carrier:        vo.carrier || '',
    })),

    subtotal: order.subtotal,
    shipping: order.shipping,
    tax: order.tax,
    discount: order.discount,
    platformFee: order.platformFee,
    total: order.total,

    currency: order.currency,

    displayCurrencyCode: order.displayCurrencyCode || 'GBP',
    displayCurrencySymbol: order.displayCurrencySymbol || '£',
    displayCurrencyRate: order.displayCurrencyRate || 1,

    chargeCurrency: order.chargeCurrency || 'GBP',
    chargeAmount: order.chargeAmount || 0,
    chargeToGbpRate: order.chargeToGbpRate || 1,

    status: getDerivedOrderStatus(order),

    paymentStatus: getDerivedPaymentStatus(order),

    refundStatus: order.refundStatus,
    paymentIntentId: order.paymentIntentId,

    statusHistory: order.statusHistory || [],

    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

/* ======================================================
   CREATE PAYMENT INTENT
====================================================== */

// Shared by the authenticated and guest checkout routes — item validation,
// pricing, the EU-selling gate, and PaymentIntent creation are identical
// either way, the only difference is where buyerId/vendor come from.
async function createOrderPaymentIntent({ items, buyerId, vendor, analyticsSessionId, displayCurrency, country }) {
  if (!Array.isArray(items) || !items.length) {
    const err = new Error('Invalid cart data');
    err.status = 400;
    throw err;
  }

  const normalizedItems = await Promise.all(
    items.map(async (item) => {
      if (!mongoose.Types.ObjectId.isValid(item.productId)) {
        throw new Error('Invalid productId');
      }

      const product = await Product.findById(item.productId);

      if (!product) throw new Error('Product not found');
      if (!product.vendor) throw new Error('Product has no vendor');
      if (!product.active || product.archived) {
        throw new Error('Product not available');
      }

      if (vendor && String(product.vendor) === String(vendor._id)) {
        throw new Error('You cannot buy your own product');
      }

      const quantity = Math.min(99, Math.max(1, parseInt(item.quantity, 10) || 1));
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100) {
        throw new Error('Invalid quantity');
      }

      // Resolve the selected variant (if any) so price/stock reflect what
      // the buyer actually saw and added to cart, not just the base
      // product — variants can have their own price and stock, independent
      // of the base product fields, and the charge must match the display.
      const variantSku = item.variantSku || '';
      const matchedVariant = variantSku
        ? (product.variants || []).find(v => v.sku && v.sku.trim() === variantSku.trim())
        : null;

      const effectiveStock = (matchedVariant?.stock != null) ? matchedVariant.stock : product.stock;
      if (product.trackInventory && effectiveStock < quantity) {
        throw new Error(`${product.name} is out of stock`);
      }

      // An accepted offer always wins over listed/variant price — it's a
      // single-unit agreement, re-verified against our own stored message,
      // never taken from the client. Offered items ignore variants (offers
      // are only ever possible on casual/refurbished listings, which can't
      // have variants at all). Guests can't have a pending offer (offers
      // require an account), so item.offerMessageId is simply absent for them.
      let price = Number((matchedVariant?.price != null) ? matchedVariant.price : product.price);
      let offerMessageId = null;
      if (item.offerMessageId) {
        const offer = await resolveAcceptedOffer({
          offerMessageId: item.offerMessageId,
          buyerId,
          productId: product._id,
        });
        if (!offer) throw new Error('This offer is no longer valid.');
        price = offer.amount;
        offerMessageId = String(offer.msg._id);
      }

      const shippingCost = product.shipIncluded ? 0 : Number(product.shippingCost || 0);
      const subtotal = Number((price * quantity).toFixed(2));
      return {
        productId: product._id,
        vendorId: product.vendor,

        variantSku,
        sku: product.sku || '',

        name: product.name,
        price,
        quantity,
        subtotal,
        shippingCost,

        image: matchedVariant?.image || product.images?.[0] || '/assets/images/products/sell4life-placeholder.png',

        attributes: item.attributes || {},
        offerMessageId,
      };
    })
  );

  // A completed sale is what starts the clock on DAC7 (EU digital
  // platform reporting) registration for the platform, which isn't
  // sorted yet — so real checkout stays blocked for any non-GB, non-US
  // vendor until an admin flips euSellingEnabled on. US vendors have
  // their own separate usSellingEnabled flag — DAC7 doesn't apply to
  // them, so they were never meant to be gated by this one. Listing/
  // browsing a blocked vendor's products is unaffected, only completing
  // a real purchase.
  const cfg = await getPlatformConfig();
  if (!cfg.euSellingEnabled || !cfg.usSellingEnabled) {
    const vendorIds = [...new Set(normalizedItems.map((item) => String(item.vendorId)))];
    const sellingVendors = await Vendor.find({ _id: { $in: vendorIds } }).select('country storeName');
    const blockedVendor = sellingVendors.find((v) => {
      if (!v.country || v.country === 'GB') return false;
      if (v.country === 'US') return !cfg.usSellingEnabled;
      return !cfg.euSellingEnabled;
    });
    if (blockedVendor) {
      const err = new Error(`"${blockedVendor.storeName}" isn't available for purchase yet — international seller payouts are still being finalized. Please check back soon.`);
      err.status = 400;
      throw err;
    }
  }

  const subtotal = Number(normalizedItems.reduce((sum, item) => sum + item.subtotal, 0).toFixed(2));
  const shippingAmount = Number(normalizedItems.reduce((sum, item) => sum + item.shippingCost, 0).toFixed(2));
  const total = Number((subtotal + shippingAmount).toFixed(2));

  // The buyer's REAL charge currency — resolved from their validated
  // shipping country (never a client-supplied currency code). Mirrors the
  // display-only "GB=GBP, Europe=EUR, rest of world=USD" policy, except
  // Europe/EUR is deliberately held back to GBP here until VAT/OSS
  // registration is sorted (see utils/chargeCurrency.js) — GB and Europe
  // keep charging GBP, byte-for-byte identical to before this existed;
  // the US and everywhere else outside Europe now charge in real USD.
  // Stripe's currency is fixed forever at PaymentIntent creation, so this
  // must be resolved and correct right here, before the create() call below.
  const charge = await resolveChargeCurrency(country);
  const { amount: chargeAmount, stripeAmount } = convertGbpToCharge(total, charge.currency, charge.rate);

  // For a converted order, the confirmation email/thank-you page should
  // show the figure that was actually charged, not a separately-computed
  // display estimate that could technically drift from it — override
  // whatever GeoIP-based displayCurrency the frontend sent with the real
  // charge currency in that case. A GBP order (still the vast majority)
  // keeps using the buyer's own displayed currency exactly as before.
  const effectiveDisplayCurrency = charge.currency !== 'GBP'
    ? { currency: charge.currency, symbol: charge.symbol, rate: charge.rate }
    : displayCurrency;

  const paymentIntent = await stripe.paymentIntents.create({
    amount: stripeAmount,
    currency: charge.currency.toLowerCase(),
    automatic_payment_methods: { enabled: true },
    metadata: {
      userId: String(buyerId),
      shipping: String(shippingAmount),
      // The webhook used to set order.total straight from
      // paymentIntent.amount/100 — correct back when every charge was
      // GBP, but that's now the CHARGED currency's amount (e.g. USD
      // dollars for a US order), not GBP. order.total must stay GBP always
      // (vendor balance/HMRC/every other GBP figure on this document
      // assumes it is), so the original GBP total is passed through
      // explicitly here rather than reverse-derived from the charge.
      gbpTotal: String(total),
      // The browser-tab analytics session id (client-info.js) that led to
      // this checkout — copied onto the Order at webhook time so the admin
      // analytics page can link a session to its order directly instead of
      // guessing by "same logged-in account, paid within ~2h", which breaks
      // across devices/guest-checkout account creation. Purely a reporting
      // aid — never used for anything order-critical.
      analyticsSessionId: String(analyticsSessionId || '').slice(0, 100),
      // What was ACTUALLY charged — copied onto the Order at webhook time.
      // Every refund against this order must reuse chargeToGbpRate (never
      // a freshly re-fetched live rate) so it stays mathematically
      // consistent with this exact charge. subtotal/total/platformFee
      // elsewhere on the order stay GBP always, unaffected.
      chargeCurrency: charge.currency,
      chargeAmount: String(chargeAmount),
      chargeToGbpRate: String(charge.rate),
      // The currency/rate/symbol shown to the buyer at checkout — for a
      // converted (non-GBP) order this now IS the real charge, see above;
      // for a GBP order it's still just the buyer's displayed estimate.
      // Never trusted for anything financial — just display text.
      displayCurrency: JSON.stringify({
        code: /^[A-Z]{3}$/.test(effectiveDisplayCurrency?.currency) ? effectiveDisplayCurrency.currency : 'GBP',
        symbol: String(effectiveDisplayCurrency?.symbol || '£').slice(0, 5),
        rate: Number.isFinite(Number(effectiveDisplayCurrency?.rate)) && Number(effectiveDisplayCurrency?.rate) > 0
          ? Number(effectiveDisplayCurrency.rate)
          : 1,
      }),
      items: JSON.stringify(
        normalizedItems.map((item) => ({
          productId: String(item.productId),
          quantity: item.quantity,
          variantSku: item.variantSku || '',
          offerMessageId: item.offerMessageId || '',
        }))
      ),
    },
  });

  return {
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
    shipping: shippingAmount,
  };
}

router.post('/create-payment-intent', authMiddleware, async (req, res) => {
  try {
    const vendor = await Vendor.findOne({ userId: req.user._id });
    const result = await createOrderPaymentIntent({ items: req.body.items, buyerId: req.user._id, vendor, analyticsSessionId: req.body.analyticsSessionId, displayCurrency: req.body.displayCurrency, country: req.body.country });
    res.json(result);
  } catch (err) {
    console.error('PAYMENT ERROR:', err);
    res.status(err.status || 500).json({
      error: err.message || 'Payment error',
    });
  }
});

/* ======================================================
   GUEST CHECKOUT — no account required. Auto-creates a lightweight
   User (unusable placeholder password, passwordSet: false) so every
   later step (shipping-address, the Stripe webhook, viewing the order,
   messaging) reuses the exact same authenticated pipeline a real
   account uses — the only thing deferred is the buyer ever choosing
   their own password. See middleware/authMiddleware.js for the
   passwordSet-based email-verify exemption this relies on.
====================================================== */
router.post('/guest-checkout', async (req, res) => {
  try {
    const email = String(req.body?.email || '').toLowerCase().trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }

    let user = await User.findOne({ email });
    // A real, already-claimed account owns this email — the order still
    // goes through (attached to that account so it shows up once they sign
    // in), but this request never proved it's actually that person, so it
    // must NOT come back with a login session for their account. See
    // '/shipping-address' below, which accepts proof of possessing this
    // specific PaymentIntent's clientSecret instead of a token in that case.
    const isExistingClaimedAccount = !!(user && user.passwordSet !== false);

    if (!user) {
      const namePart = email.split('@')[0].replace(/[^a-zA-Z]/g, '') || 'Guest';
      const name = namePart.charAt(0).toUpperCase() + namePart.slice(1);
      // Not generateBaseUsername() — that concatenates first+last name for
      // a real "First Last" signup, which duplicates a single machine-
      // derived word onto itself (e.g. "guesttest" -> "guesttestguesttest")
      // and can overflow the 20-char username limit. Guests get a plain
      // slug from the email's local part instead.
      const baseUsername = namePart.toLowerCase().slice(0, 15) || 'guest';
      const username = await createUniqueUsername(baseUsername);
      // Unusable placeholder — nobody can log in with it; passwordSet:false
      // is what actually marks this as an unclaimed guest account.
      const placeholderPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);

      user = await User.create({
        name,
        username,
        email,
        password: placeholderPassword,
        role: 'user',
        emailVerified: false,
        passwordSet: false,
        guestOrigin: true,
        registrationAttribution: buildRegistrationAttribution(req.body),
      });
    }

    // Same self-purchase guard the logged-in path uses (createOrderPaymentIntent
    // throws if any item's product belongs to this vendor) — guest checkout
    // used to hardcode vendor: null here, skipping it entirely. That's correct
    // for a genuinely brand-new guest (no Vendor doc exists yet, so this still
    // resolves to null), but wrong whenever the email matches an existing
    // account that happens to be a real vendor — e.g. a seller checking out
    // without being logged in could buy their own product with no guard at all.
    const vendor = await Vendor.findOne({ userId: user._id });
    const result = await createOrderPaymentIntent({ items: req.body.items, buyerId: user._id, vendor, analyticsSessionId: req.body.analyticsSessionId, displayCurrency: req.body.displayCurrency, country: req.body.country });

    if (isExistingClaimedAccount) {
      // No token/cookie here — this request never proved it's the real
      // account holder. The order is placed and attached to their account
      // either way; they sign in (or the thank-you page prompts them to)
      // to see it, same message shown for a new guest who hasn't set a
      // password yet.
      return res.json({ ...result, accountExists: true });
    }

    const token = createToken(user);

    res.cookie('s4l_token', token, COOKIE_OPTS).json({
      ...result,
      token,
      user: {
        id: user._id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
      },
    });
  } catch (err) {
    console.error('GUEST CHECKOUT ERROR:', err);
    res.status(err.status || 500).json({
      error: err.message || 'Payment error',
    });
  }
});

/* ======================================================
   SET SHIPPING ADDRESS ON AN IN-PROGRESS PAYMENT INTENT
   Called from checkout right before confirming payment, so the
   webhook has a real delivery address to snapshot onto the order.
====================================================== */

router.post('/shipping-address', async (req, res) => {
  try {
    const { paymentIntentId, clientSecret, name, phone, address1, address2, city, county, postcode, country, saveAsDefault } = req.body;

    if (!paymentIntentId) {
      return res.status(400).json({ error: 'Missing paymentIntentId' });
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    // Fetched early (not just for the shipping-scope check further down)
    // because whether every item in this order is collection-only decides
    // which fields are actually required below — a buyer collecting an
    // item in person was previously forced through the same "enter a full
    // postal address" flow as a normal shipped order, which is confusing
    // enough that it looks like a real cause of checkout abandonment on at
    // least one collection-only listing.
    let orderProducts = [];
    try {
      const metaItems = JSON.parse(paymentIntent?.metadata?.items || '[]');
      const productIds = [...new Set(metaItems.map(i => i.productId))];
      orderProducts = await Product.find({ _id: { $in: productIds } })
        .select('name shippingScope shippingCountries variants vendor shippingOriginCountry collectionOnly');
    } catch { /* malformed/missing items metadata — treated as not collection-only below */ }
    const allCollectionOnly = orderProducts.length > 0 && orderProducts.every(p => p.collectionOnly);

    if (!name) {
      return res.status(400).json({ error: 'Please fill in your name' });
    }
    if (allCollectionOnly) {
      // Nothing is being posted — the seller still needs a real way to
      // reach the buyer to arrange pickup, so phone stands in for the
      // postal-address fields instead.
      if (!phone) {
        return res.status(400).json({ error: 'Please add a phone number so the seller can arrange collection' });
      }
    } else if (!address1 || !city || !postcode) {
      return res.status(400).json({ error: 'Please fill in name, address, city and postcode' });
    }
    // Country used to silently default to 'GB' below whenever this was
    // missing or malformed, rather than being rejected like every other
    // required field — it drives chargeCurrency, CJ shipping destination,
    // HMRC reporting and shipping-scope enforcement, so a silently-wrong
    // country here is a much bigger problem than a silently-missing one of
    // those other fields would be. Reject it explicitly instead. Still
    // required for a collection-only order too — CJ-sourced/HMRC logic
    // aside, you can't collect an item without Sell4Life or the seller
    // knowing roughly where you are.
    if (!/^[A-Z]{2}$/.test(String(country || '').toUpperCase())) {
      return res.status(400).json({ error: 'Please select a valid country' });
    }

    // Two ways to prove this request is allowed to set the address on this
    // specific order: a normal logged-in session matching the buyer, or —
    // for the "email already had an account, but we never logged this
    // request in as them" guest-checkout path — knowledge of this exact
    // PaymentIntent's clientSecret, which Stripe only ever reveals to the
    // browser that just created it.
    let authorizedBuyerId = null;
    let authedUser = null;

    const authHeader = req.headers.authorization;
    const bearerToken = req.cookies?.s4l_token || (authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null);
    if (bearerToken) {
      try {
        const decoded = verifyToken(bearerToken);
        authedUser = await User.findById(decoded.id).select('_id name email guestOrigin');
        if (authedUser) authorizedBuyerId = String(authedUser._id);
      } catch { /* falls through to the clientSecret check below */ }
    }

    if (!authorizedBuyerId) {
      if (!clientSecret || !paymentIntent || paymentIntent.client_secret !== clientSecret) {
        return res.status(403).json({ error: 'Not allowed' });
      }
      authorizedBuyerId = paymentIntent.metadata?.userId || null;
    }

    if (!paymentIntent || !authorizedBuyerId || paymentIntent.metadata?.userId !== authorizedBuyerId) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const address = {
      name: String(name).trim(),
      phone: String(phone || '').trim(),
      // Empty string, not the literal text "undefined" — these are
      // genuinely optional now for a collection-only order (validated
      // above), so String(address1) alone would stringify a real
      // undefined into "undefined" and store that as if it were a value.
      address1: String(address1 || '').trim(),
      address2: String(address2 || '').trim(),
      city: String(city || '').trim(),
      county: String(county || '').trim(),
      postcode: String(postcode || '').trim(),
      // Already validated as a real 2-letter code above — no silent
      // defaulting here. This used to be unconditionally forced to 'GB'
      // regardless of what the buyer picked, silently mislabeling every
      // non-UK order's real destination (CJ auto-order creation, HMRC
      // reporting, and the shipping-scope check below all read this
      // field) — see project memory for the incident this caused.
      country: String(country).toUpperCase(),
    };

    // Real enforcement of each item's seller-set shipping scope — this is
    // the authoritative check (the product page's own check is browse-time
    // UI only, never trust that alone). Runs here specifically because
    // it's the earliest point the real destination country is known, and
    // it's before stripe.confirmPayment ever runs client-side, so a reject
    // here means no money has moved yet. Skipped entirely for a
    // collection-only order — "can this be posted to that country" isn't a
    // meaningful question when nothing is being posted.
    try {
      const products = orderProducts;
      if (!allCollectionOnly) {
      const blocked = products.find(p => !isCountryAllowedByScope(p, address.country));
      if (blocked) {
        return res.status(400).json({
          error: `"${blocked.name}" isn't available for delivery to the selected country. Please remove it from your cart or choose a different delivery address.`,
        });
      }

      // Live CJ freight-route check — the seller's own scope above is a
      // manual, self-declared setting; this checks what CJ can *actually*
      // fulfil, for CJ-linked items only. Reuses the same getShippingCost
      // 24h cache (registry.js) that sync and the vendor's on-demand UK
      // check already rely on, so only a genuinely new (product, country)
      // pair pays the live-lookup cost — repeat checkouts to a popular
      // destination are instant afterwards. Fails OPEN on any CJ-side
      // problem (auth, account-disabled, network) — a transient CJ hiccup
      // must never block a legitimate sale, matching the same caution
      // already used in checkUkShippingForAllProducts.
      const cjItems = products
        .map(p => ({ p, cjVid: (p.variants || []).map(v => v.cjVid).find(Boolean) }))
        .filter(x => x.cjVid);

      if (cjItems.length) {
        const vendorIds = [...new Set(cjItems.map(x => String(x.p.vendor)))];
        const vendors = await Vendor.find({ _id: { $in: vendorIds } }).select('supplierCredentials');
        const vendorById = new Map(vendors.map(v => [String(v._id), v]));

        for (const { p, cjVid } of cjItems) {
          const vendor = vendorById.get(String(p.vendor));
          const rawCred = vendor?.supplierCredentials?.cjdropshipping;
          if (!rawCred) continue; // not actually CJ-connected — nothing to check

          let credential;
          try { credential = decryptCredential(rawCred); } catch { continue; }

          const diag = await getShippingCostDiagnostic(
            { supplierVariantRef: cjVid, destinationCountry: address.country, startCountryCode: p.shippingOriginCountry || 'CN' },
            credential
          );

          if (diag.code === 200 && diag.optionsCount === 0) {
            return res.status(400).json({
              error: `"${p.name}" can't currently be shipped to the selected country by our supplier. Please remove it from your cart or choose a different delivery address.`,
            });
          }
          // Any other outcome (auth failure, account-disabled code, network
          // error) is "unknown" — never block a sale over it.
        }
      }
      } // !allCollectionOnly
    } catch (err) {
      // A malformed/missing items list shouldn't block a legitimate
      // checkout — this check is a safety net, not the primary validation
      // (create-payment-intent already validated the cart itself).
      console.warn('shipping-scope check skipped:', err.message);
    }

    await stripe.paymentIntents.update(paymentIntentId, {
      metadata: { shippingAddress: JSON.stringify(address) },
    });

    // Only for a real verified session — the clientSecret-possession path
    // above proves the right to complete THIS order, not a full account
    // session to write preferences onto.
    if (saveAsDefault && authedUser) {
      const update = { defaultShippingAddress: address };

      // Guest checkout invents a placeholder name from the email's local
      // part (see /guest-checkout) since it never collects a real one —
      // that synthetic name then sits on the account forever, even after
      // the buyer later types their genuine name right here at checkout.
      // Only overwrite when it still exactly matches what guest-checkout
      // would have generated (i.e. never actually edited since), so this
      // never clobbers a real name the buyer deliberately set later via
      // Account Settings — nor a shipping name for a gift/different
      // recipient on a claimed account.
      if (authedUser.guestOrigin && address.name) {
        const namePart = (authedUser.email || '').split('@')[0].replace(/[^a-zA-Z]/g, '') || 'Guest';
        const syntheticName = namePart.charAt(0).toUpperCase() + namePart.slice(1);
        // Also backfill a genuinely blank name, not just an exact match on
        // the synthetic pattern — some guest accounts ended up with no
        // name at all rather than the synthetic placeholder (e.g. created
        // before that generator existed, or via a slightly different
        // path), and a blank name is just as clearly "never really set by
        // the buyer" as the synthetic one.
        if (!authedUser.name || authedUser.name === syntheticName) {
          update.name = address.name;
        }
      }

      await User.findByIdAndUpdate(authedUser._id, update);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('SHIPPING ADDRESS ERROR:', err);
    res.status(500).json({ error: 'Could not save shipping address' });
  }
});

/* ======================================================
   GET MY ORDERS
====================================================== */

router.get('/', authMiddleware, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user.id }).sort({
      createdAt: -1,
    });

    res.json({
      orders: orders.map(normalizeOrder),
    });
  } catch (err) {
    console.error('GET ORDERS ERROR:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   HAS THE CURRENT USER BOUGHT THIS PRODUCT?
   Lightweight existence check for the product page — lets a buyer
   revisiting a sold-out casual listing see "You bought this item"
   instead of a generic "Sold" state.
====================================================== */

router.get('/purchased/:productId', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.productId)) {
      return res.status(400).json({ error: 'Invalid product id' });
    }
    const exists = await Order.exists({
      user: req.user._id,
      'items.productId': req.params.productId,
      paymentStatus: { $in: ['paid', 'refunded', 'refund_scheduled', 'partially_refunded'] },
    });
    res.json({ purchased: !!exists });
  } catch (err) {
    console.error('CHECK PURCHASED ERROR:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET ORDER BY PAYMENT INTENT
====================================================== */

// No authMiddleware here — the thank-you page needs to show order details
// even for a guest checkout that used an existing account's email (no
// session token issued, by design — see the guest-checkout security fix in
// project memory). Same dual-auth pattern as /shipping-address: a normal
// Bearer token if present, otherwise the PaymentIntent's own clientSecret
// as proof this browser legitimately owns this specific checkout — Stripe
// only ever reveals that secret to the browser that created it.
router.get('/by-payment/:paymentIntentId', async (req, res) => {
  try {
    const order = await Order.findOne({
      paymentIntentId: req.params.paymentIntentId,
    });

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let authorized = false;

    const authHeader = req.headers.authorization;
    const bearerToken = req.cookies?.s4l_token || (authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null);
    if (bearerToken) {
      try {
        const decoded = verifyToken(bearerToken);
        if (String(order.user) === String(decoded.id)) authorized = true;
      } catch { /* falls through to the clientSecret check below */ }
    }

    if (!authorized && req.query.clientSecret) {
      const paymentIntent = await stripe.paymentIntents.retrieve(req.params.paymentIntentId);
      if (paymentIntent?.client_secret === req.query.clientSecret) authorized = true;
    }

    if (!authorized) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('GET ORDER BY PAYMENT ERROR:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET ORDER BY ID
====================================================== */

router.get('/:id', authMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }

  try {
    const order = await Order.findOne({
      _id: req.params.id,
      user: req.user.id,
    });

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('GET ORDER ERROR:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   CUSTOMER CONFIRMS RECEIPT
   Lets the buyer mark an item Delivered themselves — the only other ways
   this happens today are the vendor's own manual "Mark Delivered" click
   (which only reflects the vendor's belief, not verified fact — a vendor
   has no more first-hand knowledge of delivery than we do) or CJ's courier
   tracking sync (which can lag real-world delivery by days). The buyer who
   actually has the item in hand is the one party who genuinely knows.
====================================================== */

router.patch('/:id/items/:itemId/confirm-received', authMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }

  try {
    const order = await Order.findById(req.params.id);

    if (!order || String(order.user) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const item = findOrderItem(order, req.params.itemId);

    if (!item) {
      return res.status(404).json({ error: 'Item not found' });
    }

    // Same single valid transition the vendor's own manual "Mark Delivered"
    // action enforces (vendor.js) — can't confirm receipt of something that
    // was never actually shipped.
    if (item.status !== 'Shipped') {
      return res.status(400).json({ error: `Cannot confirm receipt from status: ${item.status}` });
    }

    item.status = 'Delivered';
    item.deliveredAt = new Date();

    const vendorOrder = order.vendorOrders.find(
      (vo) => String(vo.vendorId) === String(item.vendorId)
    );
    if (vendorOrder) {
      const vendorItems = order.items.filter((i) => String(i.vendorId) === String(item.vendorId));
      vendorOrder.status = getDerivedVendorStatus(vendorOrder, vendorItems);
    }

    pushUniqueHistory(order, 'Delivered', `Buyer confirmed receipt of ${item.name}`);
    order.status = getDerivedOrderStatus(order);

    await order.save();

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('CONFIRM RECEIPT ERROR:', err);
    res.status(500).json({ error: 'Could not confirm receipt' });
  }
});

/* ======================================================
   CUSTOMER REQUEST CANCEL
   ORDER-LEVEL FOR NOW
====================================================== */

router.patch('/:id/request-cancel', authMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }

  try {
    const order = await Order.findById(req.params.id);

    if (!order || String(order.user) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const check = canRequestCancel(order);

    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }

    order.cancelRequestedAt = new Date();

    if (order.paymentStatus === 'refunded') {
      return res.status(400).json({
        error: 'Refunded orders cannot be cancelled',
      });
    }

    order.vendorOrders.forEach((vendorOrder) => {
      vendorOrder.status = 'Cancel Requested';
    });

    order.items.forEach((item) => {
      if (['Pending', 'Processing'].includes(item.status)) {
        item.status = 'Cancel Requested';
      }
    });

    pushUniqueHistory(order, 'Cancel Requested', 'Requested by customer');
    queueOrderNoticePerVendor(order, () => 'The buyer asked to cancel this order. Please approve or contact the buyer.', { toBuyer: false, toVendor: true });
    order.status = getDerivedOrderStatus(order);

    await order.save();

    const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
    const vendorIds = [...new Set(
      order.items
        .filter((i) => i.status === 'Cancel Requested')
        .map((i) => String(i.vendorId))
    )];

    for (const vid of vendorIds) {
      try {
        const vendor = await Vendor.findById(vid).populate('userId', 'email').lean();
        const vendorEmail = vendor?.userId?.email;
        if (!vendorEmail) continue;
        const vendorItems = order.items.filter((i) => String(i.vendorId) === vid && i.status === 'Cancel Requested');
        await mailVendorCancelRequest({
          to: vendorEmail,
          storeName: vendor.storeName || 'Your Store',
          orderRef,
          items: vendorItems.map((i) => ({ name: i.name, qty: i.quantity })),
        });
      } catch (vendorEmailErr) {
        console.warn(`[email] Vendor cancel-request notification failed for ${vid}:`, vendorEmailErr.message);
      }
    }

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('REQUEST CANCEL ERROR:', err);
    res.status(500).json({ error: 'Cancel request failed' });
  }
});

/* ======================================================
   CUSTOMER REQUEST ITEM CANCEL (PER-ITEM)
====================================================== */

router.patch('/:id/items/:itemId/cancel-request', authMiddleware, async (req, res) => {
  const { id, itemId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id))
    return res.status(400).json({ error: 'Invalid order id' });
  if (!mongoose.Types.ObjectId.isValid(itemId))
    return res.status(400).json({ error: 'Invalid item id' });

  try {
    const order = await Order.findById(id);

    if (!order || String(order.user) !== String(req.user.id))
      return res.status(403).json({ error: 'Not allowed' });

    const item = findOrderItem(order, itemId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    if (item.refundStatus === 'processed')
      return res.status(400).json({ error: 'Item already refunded, cannot cancel' });

    if (!['Pending', 'Processing'].includes(item.status))
      return res.status(400).json({ error: `Cannot cancel item with status: ${item.status}` });

    item.status = 'Cancel Requested';

    const vendorOrder = order.vendorOrders.find(
      vo => String(vo.vendorId) === String(item.vendorId)
    );
    if (vendorOrder) {
      const vendorItems = order.items.filter(
        i => String(i.vendorId) === String(item.vendorId)
      );
      vendorOrder.status = getDerivedVendorStatus(vendorOrder, vendorItems);
    }

    pushUniqueHistory(order, 'Cancel Requested', `Cancel requested for ${item.name}`);
    queueOrderNotice(order, item, `The buyer asked to cancel “${item.name}”. Please approve the cancellation or contact the buyer.`, { toBuyer: false, toVendor: true });
    order.status = getDerivedOrderStatus(order);

    await order.save();

    try {
      const vendor = await Vendor.findById(item.vendorId).populate('userId', 'email').lean();
      const vendorEmail = vendor?.userId?.email;
      if (vendorEmail) {
        await mailVendorCancelRequest({
          to: vendorEmail,
          storeName: vendor.storeName || 'Your Store',
          orderRef: order.shortId || String(order._id).slice(-8).toUpperCase(),
          items: [{ name: item.name, qty: item.quantity }],
        });
      }
    } catch (vendorEmailErr) {
      console.warn('[email] Vendor cancel-request notification failed:', vendorEmailErr.message);
    }

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('ITEM CANCEL REQUEST ERROR:', err);
    res.status(500).json({ error: 'Cancel request failed' });
  }
});

/* ======================================================
   CUSTOMER REQUEST ITEM RETURN
   NEW ITEM-LEVEL PARTIAL RETURN ROUTE
====================================================== */

/* ======================================================
   RETURN SERIAL PHOTO (buyer)
   The buyer photographs the serial on the item they're sending back; it's
   read the same way as the seller's (barcode on the phone, else Claude)
   and kept as evidence for the seller.
====================================================== */
const MAX_BUYER_SERIAL_PHOTOS = 10;

router.post('/:id/items/:itemId/serial/photo', authMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  try {
    const order = await Order.findById(id);
    if (!order || String(order.user) !== String(req.user.id)) return res.status(403).json({ error: 'Not allowed' });
    const item = findOrderItem(order, itemId);
    if (!item || String(item._id) !== String(itemId)) return res.status(404).json({ error: 'Item not found' });
    if (!item.shippedSerial?.number) return res.status(400).json({ error: 'No serial number is needed for this item' });
    if (item.status !== 'Delivered' || ['requested', 'approved', 'returned', 'partially_returned'].includes(item.returnStatus)) {
      return res.status(400).json({ error: 'This item can’t be returned right now' });
    }
    const count = await SerialPhoto.countDocuments({ order: order._id, itemId: item._id, role: 'buyer' });
    if (count >= MAX_BUYER_SERIAL_PHOTOS) return res.status(429).json({ error: 'Too many photos for this item. Type the serial number instead.' });

    const img = decodeImage(req.body?.image);
    if (img.error) return res.status(400).json({ error: img.error });
    const read = req.body?.read === false ? null : await readSerialFromImage(img.buf, img.mime);
    const photo = await SerialPhoto.create({
      order: order._id, itemId: item._id, vendor: item.vendorId, role: 'buyer',
      uploadedBy: req.user._id, mime: img.mime, size: img.buf.length, data: img.buf,
      aiRead: read?.serial || '',
    });
    res.json({ photoId: String(photo._id), read });
  } catch (err) {
    console.error('Buyer serial photo error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Instant check while the buyer fills the return form: says only whether
// the number matches, never what the seller's number is.
router.post('/:id/items/:itemId/serial/check', authMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  try {
    const order = await Order.findById(id).select('user items');
    if (!order || String(order.user) !== String(req.user.id)) return res.status(403).json({ error: 'Not allowed' });
    const item = findOrderItem(order, itemId);
    if (!item || !item.shippedSerial?.number) return res.json({ match: null });
    const number = cleanSerial(req.body?.serialNumber);
    if (number.length < 3) return res.json({ match: null });
    res.json({ match: serialsMatch(number, item.shippedSerial.number) });
  } catch (err) {
    console.error('Serial check error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/items/:itemId/return-request', authMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  const { quantity, reason, reasonCategory } = req.body;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }

  if (!mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid item id' });
  }

  if (!['change_of_mind', 'faulty_damaged_wrong_misdescribed'].includes(reasonCategory)) {
    return res.status(400).json({ error: 'Please select a return reason category' });
  }

  try {
    const order = await Order.findById(id);

    if (!order || String(order.user) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const item = findOrderItem(order, itemId);

    if (!item) {
      return res.status(404).json({
        error: 'Item not found',
      });
    }

    if (item.refundStatus === 'processed') {
      return res.status(400).json({
        error: 'Item already refunded',
      });
    }

    const check = validateReturnRequest(order, item, quantity, reasonCategory);

    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }

    // Serial check: only when the seller recorded the serial they sent.
    let returnSerial = null;
    if (item.shippedSerial?.number) {
      const number = cleanSerial(req.body?.serialNumber);
      if (number.length < 3) {
        return res.status(400).json({
          code: 'SERIAL_REQUIRED',
          error: 'Please enter the serial number of the item you’re returning. You’ll find it on the label, the box, or in the device’s settings (About).',
        });
      }
      let photoId = null;
      if (req.body?.serialPhotoId) {
        if (!mongoose.Types.ObjectId.isValid(req.body.serialPhotoId)) return res.status(400).json({ error: 'Invalid photo' });
        const photo = await SerialPhoto.findOne({ _id: req.body.serialPhotoId, order: order._id, itemId: item._id, role: 'buyer' }).select('_id');
        if (!photo) return res.status(400).json({ error: 'Photo not found for this item' });
        photoId = photo._id;
      }
      const match = serialsMatch(number, item.shippedSerial.number);
      if (!match && req.body?.confirmSerialMismatch !== true) {
        return res.status(409).json({
          code: 'SERIAL_MISMATCH',
          error: 'This serial number doesn’t match the item the seller sent. Please check it against the label on the item.',
        });
      }
      const src = req.body?.serialSource;
      returnSerial = {
        number,
        source: photoId && ['barcode', 'photo'].includes(src) ? src : 'typed',
        photoId,
        match,
        recordedAt: new Date(),
      };
    }

    applyReturnRequest(order, item, quantity, reason, req.user._id, reasonCategory);
    if (returnSerial) item.returnSerial = returnSerial;
    // A new return starts with no "posted" record from an earlier one.
    item.returnShipment = { trackingNumber: '', carrier: '' };

    // =====================================================
    // RECALCULATE VENDOR STATUS
    // =====================================================

    order.vendorOrders.forEach((vendorOrder) => {
      vendorOrder.status = getDerivedVendorStatus(vendorOrder, order.items);
    });

    // =====================================================
    // RECALCULATE GLOBAL ORDER STATUS
    // =====================================================

    order.status = getDerivedOrderStatus(order);

    await order.save();

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('ITEM RETURN REQUEST ERROR:', err);
    res.status(500).json({ error: 'Return request failed' });
  }
});

/* ======================================================
   BUYER: "I'VE POSTED IT" — after the seller approves a return, the buyer
   says they've sent it back, optionally with tracking. The seller is told
   in Messages. Can be corrected (e.g. a typo in the tracking) until the
   seller marks the item returned.
====================================================== */
const cleanTracking = (s, max) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

router.patch('/:id/items/:itemId/return-posted', authMiddleware, async (req, res) => {
  const { id, itemId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  try {
    const order = await Order.findById(id);
    if (!order || String(order.user) !== String(req.user.id)) return res.status(403).json({ error: 'Not allowed' });
    const item = findOrderItem(order, itemId);
    if (!item || String(item._id) !== String(itemId)) return res.status(404).json({ error: 'Item not found' });

    const stillToCome = Number(item.returnApprovedQuantity || 0) - Number(item.returnQuantity || 0);
    if (!['approved', 'partially_returned'].includes(item.returnStatus) || stillToCome <= 0) {
      return res.status(400).json({ error: 'This item has no approved return waiting to be posted' });
    }

    const trackingNumber = cleanTracking(req.body?.trackingNumber, 60).toUpperCase();
    const carrier = cleanTracking(req.body?.carrier, 40);
    const now = new Date();
    const first = !item.returnShipment?.postedAt;

    item.returnShipment = {
      trackingNumber,
      carrier,
      postedAt: first ? now : item.returnShipment.postedAt,
      updatedAt: now,
    };

    const trackText = trackingNumber ? `tracking ${trackingNumber}${carrier ? ` via ${carrier}` : ''}` : 'no tracking number given';
    pushItemHistory(item, {
      type: 'return_posted',
      status: item.returnStatus,
      quantity: stillToCome,
      note: first ? `Buyer posted the return (${trackText})` : `Buyer updated the return tracking (${trackText})`,
      by: req.user._id,
      at: now,
    });
    if (first) pushUniqueHistory(order, 'Return Posted', `Buyer posted ${item.name} back (${trackText})`);

    queueOrderNotice(order, item,
      first
        ? `The buyer has posted “${item.name}” back to you (${trackText}). When it arrives, check it${item.shippedSerial?.number ? ' and its serial number' : ''}, then mark it returned.`
        : `The buyer updated the return tracking for “${item.name}”: ${trackText}.`,
      { toBuyer: false, toVendor: true });

    order.markModified('items');
    await order.save();
    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('RETURN POSTED ERROR:', err);
    res.status(500).json({ error: 'Could not save. Please try again.' });
  }
});

/* ======================================================
   LEGACY CUSTOMER REQUEST WHOLE ORDER RETURN
   TEMPORARY SUPPORT
====================================================== */

router.patch('/:id/request-return', authMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid order id' });
  }

  try {
    const order = await Order.findById(req.params.id);

    if (!order || String(order.user) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const deliveredItems = order.items.filter((item) => item.status === 'Delivered');

    if (!deliveredItems.length) {
      return res.status(400).json({
        error: 'No delivered items available for return',
      });
    }

    for (const item of deliveredItems) {
      const availableQty =
        Number(item.quantity || 0) -
        Number(item.returnQuantity || 0) -
        Number(item.returnRequestedQuantity || 0);

      if (availableQty <= 0) continue;
      // Needs the serial check — only through the per-item return form.
      if (item.shippedSerial?.number) continue;

      const check = validateReturnRequest(order, item, availableQty);

      if (check.ok) {
        applyReturnRequest(order, item, availableQty, 'Whole order return requested', req.user._id);
      }
    }

    order.status = getDerivedOrderStatus(order);

    await order.save();

    res.json(normalizeOrder(order));
  } catch (err) {
    console.error('WHOLE ORDER RETURN REQUEST ERROR:', err);
    res.status(500).json({ error: 'Return request failed' });
  }
});

export default router;
