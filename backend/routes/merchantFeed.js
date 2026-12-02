// ======================================================
// PUBLIC GOOGLE MERCHANT CENTER FEED  –  no auth required
// Generates a live Google Shopping XML feed (RSS 2.0 + the
// Google "g:" namespace) so Merchant Center can pull it on a
// scheduled fetch — no manual re-upload ever needed.
// Same freshness pattern as sitemap.js: built fresh on every
// request straight from live product/vendor data.
// ======================================================

import express from 'express';
import Product from '../models/product.js';
import Vendor from '../models/vendor.js';

const router = express.Router();
const SITE = 'https://sell4life.com';
const IMAGE_BASE = `${SITE}/assets/images/products/`;

const escapeXml = (s) =>
  String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

// Mirrors the same "is this a real, usable image" check product.js uses on
// the frontend — CJ-sourced images are already full URLs, vendor-uploaded
// ones are filenames relative to IMAGE_BASE.
function resolveImage(img) {
  if (!img) return '';
  return /^https?:\/\//i.test(img) ? img : IMAGE_BASE + img;
}

// Google Shopping only accepts 'new' | 'refurbished' | 'used'. Our own
// `condition` field only gets set by casual sellers grading a real
// secondhand item — the bulk of the catalog is professional/enterprise
// vendors' brand-new CJ dropship stock, which never has `condition` set at
// all. So a blank condition means different things depending on who's
// selling: brand new for a dropshipping vendor, secondhand for a casual
// or refurbished one — collapsing every blank to 'used' would mislabel
// almost the entire catalog.
function resolveCondition(condition, vendorType) {
  if (condition === 'New') return 'new';
  if (condition) return 'used'; // any other real casual grade (Good, Fair, etc.)
  return vendorType === 'casual' || vendorType === 'refurbished' ? 'used' : 'new';
}

router.get('/merchant-feed.xml', async (req, res) => {
  try {
    const approvedVendors = await Vendor.find({ status: 'approved' }).select('_id type').lean();
    const vendorTypeById = new Map(approvedVendors.map((v) => [String(v._id), v.type]));

    const products = await Product.find({
      active: true,
      archived: { $ne: true },
      deletedAt: null,
      adminSuspended: { $ne: true },
      stock: { $gt: 0 },
    })
      .select('name description price images stock condition slug vendor')
      .lean();

    const items = products
      .filter((p) => p.slug && p.price > 0 && vendorTypeById.has(String(p.vendor)))
      .map((p) => {
        const image = resolveImage((p.images || [])[0]);
        if (!image) return null; // Google rejects entries with no image at all

        const vendorType = vendorTypeById.get(String(p.vendor));

        const description = (p.description || p.name || '')
          .replace(/<[^>]+>/g, '')
          .slice(0, 5000); // Google's documented description length ceiling

        return [
          '    <item>',
          `      <g:id>${escapeXml(p._id)}</g:id>`,
          `      <title>${escapeXml(p.name)}</title>`,
          `      <description>${escapeXml(description)}</description>`,
          `      <link>${escapeXml(`${SITE}/product/${encodeURIComponent(p.slug)}`)}</link>`,
          `      <g:image_link>${escapeXml(image)}</g:image_link>`,
          `      <g:availability>in stock</g:availability>`,
          `      <g:price>${Number(p.price).toFixed(2)} GBP</g:price>`,
          `      <g:condition>${resolveCondition(p.condition, vendorType)}</g:condition>`,
          // No manufacturer brand/GTIN/MPN data exists for marketplace
          // listings — this tells Google that's expected, not missing data,
          // so the feed isn't penalised/rejected over it.
          `      <g:identifier_exists>no</g:identifier_exists>`,
          '    </item>',
        ].join('\n');
      })
      .filter(Boolean);

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">\n` +
      `  <channel>\n` +
      `    <title>Sell4Life product feed</title>\n` +
      `    <link>${SITE}</link>\n` +
      `    <description>Live product feed for Google Merchant Center</description>\n` +
      items.join('\n') + '\n' +
      `  </channel>\n` +
      `</rss>\n`;

    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    console.error('Merchant feed generation failed:', err);
    res.status(500).send('Merchant feed generation failed');
  }
});

export default router;
