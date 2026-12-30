import { requireApprovedVendor, stripTierFields, requireTier } from '../middleware/vendorMiddleware.js';
import { Router } from 'express';
import mongoose from 'mongoose';

import Product from '../models/product.js';
import Vendor from '../models/vendor.js';
import Order from '../models/order.js'; // 🔥 needed for hard delete

import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js'; // 🔥 THIS WAS MISSING
import { decryptCredential } from '../utils/shippingProviders/registry.js';
import { syncProductFromCj, looksCjSourced, deriveBasePriceFromVariants, scaleVariantPricesToTarget } from '../utils/cjProductSync.js';
import { lookupGeo } from '../utils/geoip.js';
import { isCountryAllowedByScope } from '../utils/shippingScope.js';
import { escapeRegex } from '../utils/searchRegex.js';

const router = Router();

/* ======================================================
   MEDIA URL VALIDATION
   Without a check here, a vendor (or anyone hitting this API directly,
   bypassing the upload UI entirely) could set a product's image/video to
   something like a `javascript:`/`data:`/`file:` URI instead of a real
   link, or a malformed string.

   NOT restricted to Cloudinary's own domain: every media field on a
   product legitimately accepts an arbitrary external URL by design, not
   just an upload — the product/variant/add-on image fields all let a
   vendor paste an image URL directly ("Paste URL or upload…" in
   vendor-add-product.js), the video fields explicitly invite a YouTube or
   Vimeo link ("Or paste YouTube / Vimeo URL" in add-product.html), and a
   CJ-sourced product's images/variant images come directly from CJ's own
   CDN (cjProductSync.js writes those URLs straight in, and the
   edit-product form resends the current images array on every save). A
   single-host allowlist would have broken all of those real, existing
   features. What this DOES still close off: non-https schemes and
   malformed URLs — the realistic part of this class of risk that has no
   legitimate use case here.
====================================================== */

function isSafeHttpsUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

// Returns an error string if any media field present in `fields` is
// invalid, otherwise null. Only checks fields that are actually present
// (undefined is skipped) so this works for both a full create payload
// and a partial update payload.
function validateMediaFields(fields) {
  const { images, videoUrl, videoUrl2, videoUrl3, videoUrl4, videoUrl5, variants, addOns } = fields;

  if (images !== undefined) {
    if (!Array.isArray(images) || images.some((img) => !isSafeHttpsUrl(img))) {
      return 'One or more product images are not valid — please re-upload them.';
    }
  }

  for (const v of [videoUrl, videoUrl2, videoUrl3, videoUrl4, videoUrl5]) {
    if (v && !isSafeHttpsUrl(v)) {
      return 'One or more video links are not valid.';
    }
  }

  if (Array.isArray(variants)) {
    for (const variant of variants) {
      if (variant?.image && !isSafeHttpsUrl(variant.image)) {
        return 'One or more variant images are not valid — please re-upload them.';
      }
    }
  }

  if (Array.isArray(addOns)) {
    for (const addOn of addOns) {
      if (addOn?.image && !isSafeHttpsUrl(addOn.image)) {
        return 'One or more add-on images are not valid — please re-upload them.';
      }
    }
  }

  return null;
}

/* ======================================================
   🔥 SLUG GENERATOR (NEW)
====================================================== */

export function generateSlug(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-');
}

/* ======================================================
   REFURBISHED: WARRANTY NEEDED TO PUBLISH
   A refurbished seller must say what warranty they give (it can be
   "No warranty") before a listing goes live. Drafts may leave it empty.
====================================================== */
const GRADE_VALUES = ['Excellent', 'Good', 'Fair', 'For Parts', ''];
const TESTED_VALUES = ['Fully Tested', 'Partially Tested', 'Untested', ''];
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const WARRANTY_REQUIRED = {
  error: 'Add a Warranty Period before publishing, for example "90 days", "1 year" or "No warranty". You can save it as a draft without one.',
  field: 'warrantyPeriod',
  code: 'WARRANTY_REQUIRED',
};
const needsWarranty = (vendor, active, warranty) =>
  vendor?.type === 'refurbished' && !!active && !String(warranty || '').trim();

/* ======================================================
   CREATE PRODUCT
====================================================== */

const tierFieldGuard = stripTierFields({
  variants:           'refurbished',
  addOns:             'professional',
  seoTitle:           'professional',
  seoDescription:     'professional',
  conditionGrade:     'refurbished',
  warrantyPeriod:     'refurbished',
  testedStatus:       'refurbished',
  refurbishmentNotes: 'refurbished',
  videoUrl3:          'casual',
  videoUrl4:          'professional',
  videoUrl5:          'professional',
});

router.post('/', authMiddleware, requireApprovedVendor, tierFieldGuard, async (req, res) => {
  try {
    const vendor = req.vendor;

    const { name, description, shortDescription, bulletPoints, price, images, stock, category, subcategory, tags, shippingCost, shipIncluded, collectionOnly, shippingScope, shippingCountries, videoUrl, videoUrl2, videoUrl3, videoUrl4, videoUrl5, estDeliveryMinDays, estDeliveryMaxDays, active, freeReturns, supplier, supplierUrl, condition, acceptOffers, shippingOriginCountry, itemLocation } = req.body;

    const VALID_SHIPPING_SCOPES = ['worldwide', 'uk', 'uk_eu', 'custom'];

    // Casual/refurbished vendors ship their own stock directly — there's no
    // CJ sync to auto-detect a real warehouse for them, so the schema's
    // 'CN' default (meant for not-yet-synced CJ dropship products) was
    // silently showing "Ships from: China" on a vendor's own local UK item.
    // Professional/enterprise are left alone here: their real origin is
    // set by the CJ sync flow (utils/cjProductSync.js), not this route.
    let resolvedOriginCountry;
    if (!['professional', 'enterprise'].includes(vendor.type)) {
      resolvedOriginCountry = /^[A-Za-z]{2}$/.test(shippingOriginCountry || '')
        ? shippingOriginCountry.toUpperCase()
        : (vendor.country || 'GB');
    }

    if (!name?.trim()) {
      return res.status(400).json({
        error: 'Product name is required',
      });
    }

    if (price == null || Number(price) < 0) {
      return res.status(400).json({
        error: 'Invalid product price',
      });
    }

    const mediaError = validateMediaFields({ images, videoUrl, videoUrl2, videoUrl3, videoUrl4, videoUrl5 });
    if (mediaError) {
      return res.status(400).json({ error: mediaError });
    }

    /* ======================================================
       🔥 SLUG CREATION + UNIQUE CHECK (NEW)
    ====================================================== */

    let baseSlug = generateSlug(name);
    let uniqueSlug = baseSlug;
    let counter = 1;

    while (await Product.findOne({ slug: uniqueSlug })) {
      uniqueSlug = `${baseSlug}-${counter}`;
      counter++;
    }

    /* ======================================================
       CREATE PRODUCT
    ====================================================== */

    const willBeActive = active !== undefined ? !!active : true;
    if (needsWarranty(vendor, willBeActive, req.body.warrantyPeriod)) {
      return res.status(400).json(WARRANTY_REQUIRED);
    }

    // Fields the add form sends that used to be silently dropped here and
    // only saved on a later edit (same plain pass-through the edit route
    // uses; tier-restricted ones were already stripped by tierFieldGuard).
    const CREATE_EXTRA_FIELDS = ['comparePrice', 'costPrice', 'markupPct', 'sku', 'trackInventory', 'allowBackorder',
      'weight', 'dimensions', 'seoTitle', 'seoDescription', 'comingSoon', 'variantDisplay', 'variants', 'addOns'];
    const extra = {};
    for (const f of CREATE_EXTRA_FIELDS) {
      if (req.body[f] !== undefined && req.body[f] !== null) extra[f] = req.body[f];
    }
    if ('variantDisplay' in extra && !['color', 'image'].includes(extra.variantDisplay)) delete extra.variantDisplay;
    if ('comingSoon' in extra) extra.comingSoon = !!extra.comingSoon;
    if ('variants' in extra && !Array.isArray(extra.variants)) delete extra.variants;
    if ('addOns' in extra && !Array.isArray(extra.addOns)) delete extra.addOns;
    // Base price is always the cheapest variant (same rule as editing).
    if (extra.variants?.length) {
      const derived = deriveBasePriceFromVariants(extra.variants);
      if (derived != null) extra.price = derived;
    }

    const product = await Product.create({
      name,
      description,
      shortDescription: shortDescription || '',
      bulletPoints:     bulletPoints     || '',
      price,
      images,
      stock,
      category,
      subcategory,
      tags,
      slug: uniqueSlug,
      vendor: vendor._id,
      shippingCost: Number(shippingCost) >= 0 ? Number(shippingCost) : 0,
      // Single source of truth for whether the buyer pays this at checkout
      // (see create-payment-intent, which zeroes shippingCost when true) —
      // shippingCost above is kept regardless, as the markup calculator's
      // reference figure.
      shipIncluded: !!shipIncluded,
      collectionOnly: !!collectionOnly,
      shippingScope: VALID_SHIPPING_SCOPES.includes(shippingScope) ? shippingScope : 'worldwide',
      shippingCountries: Array.isArray(shippingCountries)
        ? shippingCountries.map(c => String(c).toUpperCase()).filter(c => /^[A-Z]{2}$/.test(c))
        : [],
      videoUrl:  videoUrl  || '',
      videoUrl2: videoUrl2 || '',
      videoUrl3: videoUrl3 || '',
      videoUrl4: videoUrl4 || '',
      videoUrl5: videoUrl5 || '',
      estDeliveryMinDays: Number(estDeliveryMinDays) >= 0 ? Number(estDeliveryMinDays) : 3,
      estDeliveryMaxDays: Number(estDeliveryMaxDays) >= 0 ? Number(estDeliveryMaxDays) : 7,
      active: active !== undefined ? !!active : true,
      // Set the moment this listing first actually goes live — null while
      // it's created as a draft, so recency-sorted sections (e.g. the
      // homepage's "Just Listed") only count a product from when buyers
      // could actually see it, not from whenever the draft was saved.
      publishedAt: (active !== undefined ? !!active : true) ? new Date() : null,
      freeReturns: freeReturns !== undefined ? !!freeReturns : null,
      supplier: supplier || '',
      supplierUrl: supplierUrl || '',
      condition: condition || '',
      acceptOffers: !!acceptOffers,
      itemLocation: typeof itemLocation === 'string' ? itemLocation.trim().slice(0, 60) : '',
      ...(resolvedOriginCountry ? { shippingOriginCountry: resolvedOriginCountry } : {}),
      // Refurbished details (stripped by tierFieldGuard for lower tiers).
      // These used to be dropped here and only saved on a later edit.
      ...('conditionGrade' in req.body && GRADE_VALUES.includes(req.body.conditionGrade) ? { conditionGrade: req.body.conditionGrade } : {}),
      ...('testedStatus' in req.body && TESTED_VALUES.includes(req.body.testedStatus) ? { testedStatus: req.body.testedStatus } : {}),
      ...('warrantyPeriod' in req.body ? { warrantyPeriod: cleanText(req.body.warrantyPeriod, 60) } : {}),
      ...('refurbishmentNotes' in req.body ? { refurbishmentNotes: cleanText(req.body.refurbishmentNotes, 2000) } : {}),
      ...(vendor.type === 'refurbished' && 'serialNumber' in req.body ? { serialNumber: cleanText(req.body.serialNumber, 100) } : {}),
      ...extra,
    });

    res.status(201).json(product);
  } catch (err) {
    console.error('CREATE PRODUCT ERROR:', err);

    res.status(500).json({
      error: 'Failed to create product',
    });
  }
});

/* ======================================================
   🔥 GET PRODUCT BY SLUG (NEW - FUTURE READY)
====================================================== */

router.get('/slug/:slug', async (req, res) => {
  try {
    const product = await Product.findOne({ slug: req.params.slug })
      .select('-costPrice -supplier -supplierUrl')
      .populate({
        path: 'vendor',
        select: 'storeName storeLogo storeSlug type refurbishedBadge freeReturns',
        populate: {
          path: 'userId',
          select: 'username',
        },
      });

    if (!product || !product.active || product.archived || product.deletedAt) {
      return res.status(404).json({
        error: 'Product not found',
      });
    }

    // Browse-time availability: the seller's own stated shipping scope only
    // — never a live CJ freight call here (this route gets hit on every
    // product page view; that check belongs at checkout, where the real
    // destination is actually known and CJ calls are already happening).
    const { country: buyerCountry } = lookupGeo(req.ip);
    res.json({
      ...product.toObject(),
      buyerCountry,
      shippableToBuyer: isCountryAllowedByScope(product, buyerCountry),
    });
  } catch (err) {
    console.error('GET PRODUCT BY SLUG ERROR:', err);

    res.status(500).json({
      error: 'Failed to fetch product',
    });
  }
});

/* ======================================================
   GET CATEGORY LIST
====================================================== */

router.get('/category/list', async (req, res) => {
  try {
    const categories = await Product.distinct('category');

    res.json(categories);
  } catch (err) {
    console.error('CATEGORY LIST ERROR:', err);

    res.status(500).json({
      error: 'Failed to fetch categories',
    });
  }
});

router.get('/category/counts', async (req, res) => {
  try {
    const result = await Product.aggregate([
      { $match: { active: true, archived: { $ne: true }, deletedAt: null } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const counts = {};
    result.forEach(({ _id, count }) => { if (_id) counts[_id] = count; });
    res.json(counts);
  } catch (err) {
    console.error('CATEGORY COUNTS ERROR:', err);
    res.status(500).json({ error: 'Failed to fetch category counts' });
  }
});

/* ======================================================
   GET ALL PRODUCTS
====================================================== */

router.get('/', async (req, res) => {
  try {
    const { vendor, page = 1, limit = 20 } = req.query;
    // Every field below must be a plain string before it can touch a Mongo
    // filter — a crafted query like ?category[$ne]=x parses (via Express's
    // qs middleware) into an object, which Mongo reads as a real operator
    // instead of a literal value, on this PUBLIC unauthenticated endpoint.
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const subcategory = typeof req.query.subcategory === 'string' ? req.query.subcategory : undefined;
    const searchTerm =
      typeof req.query.search === 'string' ? req.query.search :
      typeof req.query.q === 'string' ? req.query.q : undefined;

    const query = {
      active: true,
      archived: { $ne: true },
      deletedAt: null,
    };

    if (category) query.category = category;
    if (subcategory) query.subcategory = subcategory;

    if (vendor && mongoose.Types.ObjectId.isValid(vendor)) {
      query.vendor = new mongoose.Types.ObjectId(vendor);
    }

    /* 🔥 FIXED SEARCH (q + search support) */
    if (searchTerm) {
      // Escape regex metacharacters FIRST (closes a ReDoS/regex-injection
      // hole — this is public and unauthenticated, so a crafted
      // catastrophic-backtracking pattern in ?q= was attacker-reachable
      // with no login) — quote characters aren't in escapeRegex's
      // metacharacter set, so the quote-equivalence substitution below
      // still runs correctly on the escaped string.
      // Treat straight and curly quotes as equivalent — product names sometimes
      // pick up smart quotes (’ “ ”) from autocorrect, which would otherwise
      // silently fail to match a customer typing a plain ' or ".
      const normalizedTerm = escapeRegex(searchTerm)
        .replace(/['‘’]/g, "['‘’]")
        .replace(/["“”]/g, '["“”]');
      query.$or = [
        { name: { $regex: normalizedTerm, $options: 'i' } },
        { category: { $regex: normalizedTerm, $options: 'i' } },
        { subcategory: { $regex: normalizedTerm, $options: 'i' } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);

    const rawProducts = await Product.find(query)
      .select('-costPrice -supplier -supplierUrl')
      .populate({
        path: 'vendor',
        select: 'storeName storeLogo type',
        populate: {
          path: 'userId',
          select: 'username',
        },
      })
      /* 🔥 SMART SORT (text relevance OR newest) */
      // publishedAt (when a listing actually went live) ranks above
      // createdAt (when the document was first saved) so a product
      // reactivated from Draft today outranks one merely created earlier —
      // createdAt stays as the tiebreak for the many existing products that
      // predate publishedAt and so have it null.
      .sort({ featured: -1, publishedAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Same browse-time-only check as the single-product routes below — the
    // seller's stated shipping scope, never a live CJ call here. Card-level
    // Add to Basket (product-card.js/quick-add.js) reads this the same way
    // the product page's Buy button already does.
    const { country: buyerCountry } = lookupGeo(req.ip);

    const products = rawProducts.map((p) => {
      const obj = p.toObject();

      return {
        ...obj,
        image:
          Array.isArray(obj.images) && obj.images.length
            ? obj.images[0]
            : '/assets/images/products/sell4life-placeholder.png',
        shippableToBuyer: isCountryAllowedByScope(p, buyerCountry),
      };
    });

    const total = await Product.countDocuments(query);

    res.json({
      products,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error('GET PRODUCTS ERROR:', err);

    res.status(500).json({
      error: 'Failed to fetch products',
    });
  }
});
/* ======================================================
   GET SINGLE PRODUCT BY ID
====================================================== */

router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        error: 'Invalid product ID',
      });
    }

    const product = await Product.findById(id)
      .select('-costPrice -supplier -supplierUrl')
      .populate({
        path: 'vendor',
        select: 'storeName storeLogo storeSlug type refurbishedBadge freeReturns',
        populate: {
          path: 'userId',
          select: 'username',
        },
      });

    if (!product || !product.active || product.archived || product.deletedAt) {
      return res.status(404).json({
        error: 'Product not found',
      });
    }

    const { country: buyerCountry } = lookupGeo(req.ip);
    res.json({
      ...product.toObject(),
      buyerCountry,
      shippableToBuyer: isCountryAllowedByScope(product, buyerCountry),
    });
  } catch (err) {
    console.error('GET PRODUCT BY ID ERROR:', err);

    res.status(500).json({
      error: 'Failed to fetch product',
    });
  }
});

/* ======================================================
   BULK EDIT (Professional+)
   PATCH /products/bulk { ids: [...], price?, stock?, active? }
====================================================== */
router.patch('/bulk', authMiddleware, requireApprovedVendor, requireTier('refurbished'), async (req, res) => {
  try {
    const { ids, price, stock, active, shippingCost, shipIncluded, markupPct, estDeliveryMinDays, estDeliveryMaxDays, shippingScope, shippingCountries } = req.body;

    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ error: 'ids array required' });
    }
    if (!ids.every(id => mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ error: 'Invalid product ID in ids' });
    }

    const VALID_SHIPPING_SCOPES = ['worldwide', 'uk', 'uk_eu', 'custom'];

    const update = {};
    if (stock        !== undefined && stock        !== null && Number.isFinite(Number(stock)))        update.stock        = Math.max(0, Math.round(Number(stock)));
    if (shippingCost !== undefined && shippingCost !== null && Number.isFinite(Number(shippingCost))) update.shippingCost = Math.max(0, Number(shippingCost));
    if (shipIncluded !== undefined) update.shipIncluded = !!shipIncluded;
    if (markupPct    !== undefined && markupPct    !== null && Number.isFinite(Number(markupPct)) && Number(markupPct) >= 0) update.markupPct = Number(markupPct);
    if (active !== undefined) update.active = !!active;
    if (estDeliveryMinDays !== undefined && estDeliveryMinDays !== null && Number.isFinite(Number(estDeliveryMinDays))) update.estDeliveryMinDays = Math.max(0, Math.round(Number(estDeliveryMinDays)));
    if (estDeliveryMaxDays !== undefined && estDeliveryMaxDays !== null && Number.isFinite(Number(estDeliveryMaxDays))) update.estDeliveryMaxDays = Math.max(0, Math.round(Number(estDeliveryMaxDays)));
    if (shippingScope !== undefined && VALID_SHIPPING_SCOPES.includes(shippingScope)) {
      update.shippingScope = shippingScope;
      update.shippingCountries = shippingScope === 'custom' && Array.isArray(shippingCountries)
        ? shippingCountries.map(c => String(c).toUpperCase()).filter(c => /^[A-Z]{2}$/.test(c))
        : [];
    }

    // No schema-level cross-field validation exists for these two (see
    // product.js — each is just `min: 0` independently), and the only place
    // that ever checks max >= min is a silent buyer-facing display guard in
    // frontend/assets/js/product.js. A bulk write is exactly the kind of
    // one-shot action worth actually rejecting here rather than silently
    // producing a product page that just hides its delivery estimate.
    if (
      update.estDeliveryMinDays !== undefined &&
      update.estDeliveryMaxDays !== undefined &&
      update.estDeliveryMaxDays < update.estDeliveryMinDays
    ) {
      return res.status(400).json({ error: 'Max delivery days must be greater than or equal to min' });
    }

    if (update.active === true && req.vendor?.type === 'refurbished') {
      const missing = await Product.countDocuments({
        _id: { $in: ids }, vendor: req.vendor._id, active: { $ne: true },
        $or: [{ warrantyPeriod: { $exists: false } }, { warrantyPeriod: { $regex: /^\s*$/ } }],
      });
      if (missing) {
        return res.status(400).json({
          ...WARRANTY_REQUIRED,
          error: `${missing} of the selected listing${missing === 1 ? ' has' : 's have'} no Warranty Period. Add one to each (for example "90 days" or "No warranty") before publishing.`,
          missing,
        });
      }
    }

    const hasPriceUpdate = price !== undefined && price !== null && Number.isFinite(Number(price));

    if (!Object.keys(update).length && !hasPriceUpdate) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    let modifiedCount = 0;

    if (hasPriceUpdate) {
      // Price can't be a blanket $set here — for a product with variants,
      // price must stay derived from variant prices (the same invariant the
      // single-product edit route enforces), so each variant's price needs
      // to be scaled proportionally rather than overwritten only at the top
      // level. Bulk-setting price alone used to leave variants untouched,
      // so the very next save/CJ-sync would re-derive the base price back
      // to the old (unscaled) variant prices — the bulk edit "not applying."
      const newPrice = Number(price);
      const products = await Product.find({ _id: { $in: ids }, vendor: req.vendor._id });
      await Promise.all(products.map(async (p) => {
        Object.assign(p, update);
        p.price = (Array.isArray(p.variants) && p.variants.length > 0)
          ? scaleVariantPricesToTarget(p.variants, newPrice)
          : newPrice;
        await p.save();
        modifiedCount++;
      }));
    } else {
      const result = await Product.updateMany(
        { _id: { $in: ids }, vendor: req.vendor._id },
        { $set: update }
      );
      modifiedCount = result.modifiedCount;
    }

    res.json({ success: true, updated: modifiedCount });
  } catch (err) {
    console.error('Bulk edit error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   UPDATE PRODUCT
====================================================== */

router.patch('/:id', authMiddleware, requireApprovedVendor, tierFieldGuard, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({
        error: 'Product not found',
      });
    }

    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({
        error: 'Not allowed',
      });
    }

    if (product.adminSuspended) {
      return res.status(403).json({
        error: 'This listing was suspended by an admin and can’t be edited until it’s reinstated.',
      });
    }

    const updates = req.body;

    if ('price' in updates && Number(updates.price) < 0) {
      return res.status(400).json({
        error: 'Invalid product price',
      });
    }

    const mediaError = validateMediaFields(updates);
    if (mediaError) {
      return res.status(400).json({ error: mediaError });
    }

    /* ======================================================
       🔥 REGENERATE SLUG IF NAME CHANGED (NEW)
    ====================================================== */

    if (updates.name && updates.name !== product.name) {
      let baseSlug = generateSlug(updates.name);
      let uniqueSlug = baseSlug;
      let counter = 1;

      // Exclude this product's own current slug from the collision check —
      // otherwise a trivial name tweak that regenerates to the same slug
      // it already has gets needlessly bumped to "-1".
      while (await Product.findOne({ slug: uniqueSlug, _id: { $ne: product._id } })) {
        uniqueSlug = `${baseSlug}-${counter}`;
        counter++;
      }

      // Assigned directly on the product, not via `updates` — slug is a
      // server-derived field and must never be settable through the generic
      // allowedFields pass-through below (that would let a client submit an
      // arbitrary/colliding slug directly, bypassing the uniqueness check
      // above entirely).
      product.slug = uniqueSlug;
    }

    const wasActive = product.active;

    const allowedFields = [
      'name',
      'shortDescription',
      'bulletPoints',
      'description',
      'price',
      'comparePrice',
      'costPrice',
      'markupPct',
      'images',
      'stock',
      'sku',
      'trackInventory',
      'allowBackorder',
      'weight',
      'dimensions',
      'category',
      'subcategory',
      'tags',
      'shippingCost',
      'shipIncluded',
      'collectionOnly',
      'shippingScope',
      'shippingCountries',
      'condition',
      'acceptOffers',
      'itemLocation',
      'variants',
      'addOns',
      'videoUrl',
      'videoUrl2',
      'videoUrl3',
      'videoUrl4',
      'videoUrl5',
      'variantDisplay',
      'comingSoon',
      'estDeliveryMinDays',
      'estDeliveryMaxDays',
      'active',
      'freeReturns',
      'supplier',
      'supplierUrl',
      'seoTitle',
      'seoDescription',
      'conditionGrade',
      'testedStatus',
      'warrantyPeriod',
      'serialNumber',
      'refurbishmentNotes',
    ];

    allowedFields.forEach((field) => {
      if (!(field in updates)) return;

      if (field === 'itemLocation') {
        product.itemLocation = typeof updates.itemLocation === 'string' ? updates.itemLocation.trim().slice(0, 60) : '';
      } else if (field === 'variants') {
        // The edit form never sends cjVid back (it's not a vendor-editable
        // field), so a plain overwrite here would silently erase CJ's
        // internal variant id on every save — breaking CJ auto-ordering
        // until the background re-sync below happens to repair it (which
        // isn't guaranteed: it can fail silently, e.g. rate limit or SKU
        // mismatch). Carry the existing cjVid forward by matching on SKU,
        // falling back to position for newly-added/unmatched rows.
        const existingVariants = product.variants || [];
        product.variants = (updates.variants || []).map((incoming, idx) => {
          const sku = (incoming.sku || '').trim();
          const existing = (sku && existingVariants.find(v => (v.sku || '').trim() === sku))
            || existingVariants[idx];
          return { ...incoming, cjVid: incoming.cjVid || existing?.cjVid || '' };
        });
      } else {
        product[field] = updates[field];
      }
    });

    // Same reasoning as the create route: only casual/refurbished vendors
    // (who ship their own stock, with no CJ sync to auto-detect a real
    // warehouse) can set this directly — professional/enterprise origin is
    // managed by the CJ sync flow instead.
    if ('shippingOriginCountry' in updates
      && !['professional', 'enterprise'].includes(vendor.type)
      && /^[A-Za-z]{2}$/.test(updates.shippingOriginCountry || '')
    ) {
      product.shippingOriginCountry = updates.shippingOriginCountry.toUpperCase();
    }

    // A Draft product going live for the first time (or going live again
    // after being unpublished) should read as newly published, not as
    // whenever it was originally created — see publishedAt's schema comment.
    if (('warrantyPeriod' in updates || (!wasActive && product.active))
      && needsWarranty(vendor, product.active, product.warrantyPeriod)) {
      return res.status(400).json(WARRANTY_REQUIRED);
    }

    if (!wasActive && product.active) {
      product.publishedAt = new Date();
    }

    // Keep the base "from £X" price honest — always the cheapest variant,
    // never an independently-maintained number that can silently drift away
    // from what the variants actually cost (that drift caused a real
    // mispricing bug: checkout charged one price, the page showed another).
    // Deliberately NOT gated on `'variants' in updates` — a save that only
    // touches pricing fields (e.g. editing Cost Price and hitting Save from
    // the Pricing section) must still be forced to match the variants that
    // already exist in the DB.
    //
    // If the vendor explicitly submitted a new `price` this request (e.g.
    // typing directly into the Price field and hitting Save, rather than
    // using the "Apply to Price" calculator, which already scales variant
    // inputs client-side before submitting), scale the variants to match it
    // instead of silently discarding their edit — same shared logic the
    // bulk price-edit route uses.
    if (Array.isArray(product.variants) && product.variants.length > 0) {
      if ('price' in updates && Number.isFinite(Number(updates.price))) {
        product.price = scaleVariantPricesToTarget(product.variants, Number(updates.price));
      } else {
        const derivedBase = deriveBasePriceFromVariants(product.variants);
        if (derivedBase != null) product.price = derivedBase;
      }
    }

    await product.save();

    // Auto-sync with CJ in the background if this update touched variants and
    // the product looks CJ-sourced — keeps cjVid current without the vendor
    // needing to remember a separate manual "sync" step. Never blocks the
    // response; failures are logged only.
    if ('variants' in updates && vendor.type === 'professional' && looksCjSourced(product)) {
      const rawCred = vendor.supplierCredentials?.cjdropshipping;
      if (rawCred) {
        (async () => {
          try {
            const credential = decryptCredential(rawCred);
            await syncProductFromCj(product, credential);
          } catch (err) {
            console.warn('[auto-cj-sync] failed for product', product._id.toString(), err.message);
          }
        })();
      }
    }

    res.json(product);
  } catch (err) {
    console.error('UPDATE PRODUCT ERROR:', err);

    res.status(500).json({
      error: 'Failed to update product',
    });
  }
});

/* ======================================================
   DUPLICATE PRODUCT (Professional+)
====================================================== */

router.post('/:id/duplicate', authMiddleware, requireApprovedVendor, requireTier('refurbished'), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const original = await Product.findOne({ _id: req.params.id, vendor: req.vendor._id });
    if (!original) return res.status(404).json({ error: 'Product not found' });

    const data = original.toObject();
    delete data._id;
    delete data.createdAt;
    delete data.updatedAt;
    delete data.views;
    delete data.salesCount;
    data.active = false; // duplicate starts as draft
    data.name = `${data.name} (Copy)`;

    // Generate unique slug
    let baseSlug = data.slug + '-copy';
    let slug = baseSlug;
    let n = 1;
    while (await Product.findOne({ slug })) { slug = `${baseSlug}-${n++}`; }
    data.slug = slug;

    const copy = await Product.create(data);
    res.json({ success: true, product: copy });
  } catch (err) {
    console.error('Duplicate product error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   ARCHIVE PRODUCT
====================================================== */

router.patch('/:id/archive', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({
        error: 'Product not found',
      });
    }

    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({
        error: 'Not allowed',
      });
    }

    // Archive hides the product regardless of its Active/Draft state;
    // that state is preserved so unarchiving restores it correctly.
    product.archived = true;

    await product.save();

    res.json({
      success: true,
    });
  } catch (err) {
    console.error('ARCHIVE PRODUCT ERROR:', err);

    res.status(500).json({
      error: 'Failed to archive product',
    });
  }
});

/* ======================================================
   UNARCHIVE PRODUCT
====================================================== */

router.patch('/:id/unarchive', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor  = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    // Restore visibility only — keep whatever Active/Draft state it had before archiving
    product.archived = false;
    await product.save();

    res.json({ success: true });
  } catch (err) {
    console.error('UNARCHIVE PRODUCT ERROR:', err);
    res.status(500).json({ error: 'Failed to unarchive product' });
  }
});

/* ======================================================
   DELETE PRODUCT (VENDOR — own products only, no orders)
   Soft delete: moves to Trash. Use /:id/permanent to actually remove it.
====================================================== */

router.delete('/:id', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor  = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({ error: 'Not allowed' });
    }

    const hasOrders = await Order.exists({ 'items.productId': product._id });
    if (hasOrders) {
      return res.status(400).json({ error: 'Cannot delete a product that has orders — archive it instead' });
    }

    product.deletedAt = new Date();
    await product.save();
    res.json({ success: true });
  } catch (err) {
    console.error('VENDOR DELETE PRODUCT ERROR:', err);
    res.status(500).json({ error: 'Failed to delete product' });
  }
});

/* ======================================================
   RESTORE PRODUCT FROM TRASH (VENDOR)
====================================================== */

router.patch('/:id/restore', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor  = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    if (!product.deletedAt) {
      return res.status(400).json({ error: 'Product is not in Trash' });
    }

    product.deletedAt = null;
    await product.save();
    res.json({ success: true });
  } catch (err) {
    console.error('RESTORE PRODUCT ERROR:', err);
    res.status(500).json({ error: 'Failed to restore product' });
  }
});

/* ======================================================
   PERMANENTLY DELETE FROM TRASH (VENDOR — must already be trashed)
====================================================== */

router.delete('/:id/permanent', authMiddleware, requireApprovedVendor, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const vendor  = req.vendor;
    const product = await Product.findById(req.params.id);

    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (product.vendor.toString() !== vendor._id.toString()) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    if (!product.deletedAt) {
      return res.status(400).json({ error: 'Move to Trash first before permanently deleting' });
    }

    const hasOrders = await Order.exists({ 'items.productId': product._id });
    if (hasOrders) {
      return res.status(400).json({ error: 'Cannot delete a product that has orders' });
    }

    await Product.deleteOne({ _id: product._id });
    res.json({ success: true });
  } catch (err) {
    console.error('PERMANENT DELETE PRODUCT ERROR:', err);
    res.status(500).json({ error: 'Failed to permanently delete product' });
  }
});

/* ======================================================
   HARD DELETE PRODUCT (ADMIN ONLY)
====================================================== */

router.delete('/:id/hard', authMiddleware, adminMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({
        error: 'Product not found',
      });
    }

    // 🚫 Prevent deleting products used in orders
    const hasOrders = await Order.findOne({
      'items.productId': product._id,
    });

    if (hasOrders) {
      return res.status(400).json({
        error: 'Cannot delete product used in orders',
      });
    }

    await Product.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
    });
  } catch (err) {
    console.error('HARD DELETE ERROR:', err);

    res.status(500).json({
      error: 'Failed to delete product',
    });
  }
});

/* ======================================================
   SUSPEND / REINSTATE A SINGLE LISTING (ADMIN ONLY)
   Pulls one listing for cause without hard-deleting it (blocked once it
   has orders) or suspending the vendor's whole account over one product.
====================================================== */

router.patch('/:id/suspend', authMiddleware, adminMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    product.active = false;
    product.adminSuspended = true;
    product.adminSuspendedReason = (req.body?.reason || '').trim();
    product.adminSuspendedAt = new Date();
    await product.save();

    res.json({ success: true, product });
  } catch (err) {
    console.error('PRODUCT SUSPEND ERROR:', err);
    res.status(500).json({ error: 'Failed to suspend product' });
  }
});

router.patch('/:id/reinstate', authMiddleware, adminMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid product ID' });
  }
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    product.adminSuspended = false;
    product.adminSuspendedReason = '';
    product.adminSuspendedAt = null;
    product.active = true;
    await product.save();

    res.json({ success: true, product });
  } catch (err) {
    console.error('PRODUCT REINSTATE ERROR:', err);
    res.status(500).json({ error: 'Failed to reinstate product' });
  }
});

export default router;
