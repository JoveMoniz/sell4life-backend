// ======================================================
// SHIPPED SERIAL NUMBERS (seller side)
// The seller records the serial of the exact unit they ship, optionally with
// a photo of the label that the system reads automatically. It's what a
// return gets checked against later. Never sent to the buyer (see
// sanitizeItemForBuyer in orders.js) so a buyer can only get it from the
// device itself.
//   POST /api/vendor/orders/:orderId/items/:itemId/serial/photo   { image: dataURL, read?: bool }
//   PUT  /api/vendor/orders/:orderId/items/:itemId/serial         { number, source, photoId? }
//   GET  /api/vendor/orders/:orderId/items/:itemId/serial/photo/:photoId
// ======================================================
import express from 'express';
import mongoose from 'mongoose';
import authMiddleware from '../middleware/authMiddleware.js';
import { requireApprovedVendor } from '../middleware/vendorMiddleware.js';
import Order from '../models/order.js';
import SerialPhoto from '../models/serialPhoto.js';
import { findOrderItem } from '../utils/returnLogic.js';
import { readSerialFromImage, cleanSerial, serialsMatch } from '../utils/serialRead.js';
import { pushItemHistory, pushUniqueHistory } from '../utils/historyLogic.js';
import { queueOrderNotice } from '../utils/orderNotices.js';
import { getDerivedOrderStatus, getDerivedVendorStatus } from '../utils/orderLogic.js';
import { mailAdminReturnIssue } from '../utils/email.js';
import User from '../models/user.js';

const router = express.Router();

export const MAX_SERIAL_PHOTO_BYTES = 2.5 * 1024 * 1024;
// Statuses where the seller has (or had) the unit in hand and it hasn't come back.
const SERIAL_STATUSES = ['Processing', 'Shipped', 'Delivered'];

function sniffImage(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Shared by seller (and later buyer) routes: decode a data URL / base64 image.
export function decodeImage(input) {
  if (typeof input !== 'string' || !input) return { error: 'No photo received' };
  const b64 = input.replace(/^data:[^;,]+;base64,/, '');
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch { return { error: 'Photo could not be read' }; }
  if (!buf.length) return { error: 'Photo could not be read' };
  if (buf.length > MAX_SERIAL_PHOTO_BYTES) return { error: 'Photo is too large' };
  const mime = sniffImage(buf);
  if (!mime) return { error: 'Please use a JPEG, PNG or WebP photo' };
  return { buf, mime };
}

// Loads the order + item and checks the signed-in seller owns it.
async function loadOwnedItem(req, res) {
  const { orderId, itemId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(itemId)) {
    res.status(400).json({ error: 'Invalid id' });
    return null;
  }
  const order = await Order.findById(orderId);
  if (!order) { res.status(404).json({ error: 'Order not found' }); return null; }
  const item = findOrderItem(order, itemId);
  if (!item || String(item._id) !== String(itemId)) { res.status(404).json({ error: 'Item not found' }); return null; }
  if (String(item.vendorId) !== String(req.vendor._id)) { res.status(403).json({ error: 'Not your item' }); return null; }
  return { order, item };
}

router.post('/orders/:orderId/items/:itemId/serial/photo', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const found = await loadOwnedItem(req, res);
    if (!found) return;
    const { order, item } = found;
    if (!SERIAL_STATUSES.includes(item.status) || item.returnStatus === 'returned') {
      return res.status(400).json({ error: 'A serial number can only be added to an item that is being sent or has been sent' });
    }
    const img = decodeImage(req.body?.image);
    if (img.error) return res.status(400).json({ error: img.error });

    // The phone may already have read a barcode; then skip the AI read.
    const read = req.body?.read === false ? null : await readSerialFromImage(img.buf, img.mime);

    const photo = await SerialPhoto.create({
      order: order._id, itemId: item._id, vendor: req.vendor._id, role: 'seller',
      uploadedBy: req.user._id, mime: img.mime, size: img.buf.length, data: img.buf,
      aiRead: read?.serial || '',
    });
    res.json({ photoId: String(photo._id), read });
  } catch (err) {
    console.error('Serial photo upload error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/orders/:orderId/items/:itemId/serial', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const found = await loadOwnedItem(req, res);
    if (!found) return;
    const { order, item } = found;
    if (!SERIAL_STATUSES.includes(item.status) || item.returnStatus === 'returned') {
      return res.status(400).json({ error: 'A serial number can only be added to an item that is being sent or has been sent' });
    }
    // A serial can't be swapped once the buyer has started a return —
    // the return is checked against what was recorded before it.
    if (item.returnStatus && !['none', ''].includes(item.returnStatus)) {
      return res.status(400).json({ error: 'The serial number can’t be changed after a return has been requested' });
    }
    const number = cleanSerial(req.body?.number);
    if (number.length < 3) return res.status(400).json({ error: 'Enter the serial number (at least 3 letters or digits)' });
    const source = ['barcode', 'photo', 'typed'].includes(req.body?.source) ? req.body.source : 'typed';

    let photoId = null;
    if (req.body?.photoId) {
      if (!mongoose.Types.ObjectId.isValid(req.body.photoId)) return res.status(400).json({ error: 'Invalid photo' });
      const photo = await SerialPhoto.findOne({ _id: req.body.photoId, order: order._id, itemId: item._id, role: 'seller' }).select('_id');
      if (!photo) return res.status(400).json({ error: 'Photo not found for this item' });
      photoId = photo._id;
    }

    item.shippedSerial = {
      number,
      source: photoId && source !== 'typed' ? source : (photoId ? 'photo' : 'typed'),
      photoId,
      recordedAt: new Date(),
      recordedBy: req.user._id,
    };
    order.markModified('items');
    await order.save();
    res.json({ success: true, shippedSerial: item.shippedSerial });
  } catch (err) {
    console.error('Serial save error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/orders/:orderId/items/:itemId/serial/photo/:photoId', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const found = await loadOwnedItem(req, res);
    if (!found) return;
    if (!mongoose.Types.ObjectId.isValid(req.params.photoId)) return res.status(400).json({ error: 'Invalid photo' });
    const photo = await SerialPhoto.findOne({ _id: req.params.photoId, order: found.order._id, itemId: found.item._id }).select('+data mime');
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    res.set('Content-Type', photo.mime);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(photo.data);
  } catch (err) {
    console.error('Serial photo fetch error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   WRONG ITEM RECEIVED (seller) — the approved return came back as a
   different unit. Holds the refund (Mark Returned is blocked) and asks an
   admin to decide. { receivedSerial?, photoId?, note }
====================================================== */
router.patch('/orders/:orderId/items/:itemId/wrong-item', authMiddleware, requireApprovedVendor, async (req, res) => {
  try {
    const found = await loadOwnedItem(req, res);
    if (!found) return;
    const { order, item } = found;
    if (item.returnStatus !== 'approved') return res.status(400).json({ error: 'Only an approved return that is on its way back can be reported' });
    if (item.returnIssue?.status === 'open') return res.status(400).json({ error: 'You have already reported this return. Sell4Life is reviewing it.' });
    if (['scheduled', 'processing', 'processed'].includes(item.refundStatus)) return res.status(400).json({ error: 'A refund is already scheduled or done for this item' });

    const note = String(req.body?.note || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1000);
    if (note.length < 5) return res.status(400).json({ error: 'Please describe what arrived (at least a few words)' });
    const receivedSerial = cleanSerial(req.body?.receivedSerial);
    if (receivedSerial && item.shippedSerial?.number && serialsMatch(receivedSerial, item.shippedSerial.number)) {
      return res.status(400).json({ error: 'That serial matches the one you sent, so it is your unit. If it came back damaged, mark it returned and choose the condition.' });
    }
    let photoId = null;
    if (req.body?.photoId) {
      if (!mongoose.Types.ObjectId.isValid(req.body.photoId)) return res.status(400).json({ error: 'Invalid photo' });
      const photo = await SerialPhoto.findOne({ _id: req.body.photoId, order: order._id, itemId: item._id, role: 'seller' }).select('_id');
      if (!photo) return res.status(400).json({ error: 'Photo not found for this item' });
      photoId = photo._id;
    }

    const now = new Date();
    item.returnIssue = {
      kind: 'wrong_item', status: 'open', receivedSerial, photoId, note,
      reportedAt: now, reportedBy: req.user._id,
    };
    pushItemHistory(item, {
      type: 'return_issue_reported',
      status: 'approved',
      quantity: Number(item.returnApprovedQuantity || 0),
      // History is visible to the buyer: no serials or seller notes here
      // (they stay in returnIssue, seen by the seller and admins).
      note: 'Seller reported the wrong item came back. Refund on hold for Sell4Life review.',
      by: req.user._id,
      at: now,
    });
    pushUniqueHistory(order, 'Return On Hold', `Seller reported the wrong item came back for ${item.name}`);
    queueOrderNotice(order, item,
      `The seller says the item they received back for “${item.name}” isn't the one they sent. Your refund is on hold while Sell4Life reviews it, and we may contact you. If you think this is a mistake, reply here.`,
      { toBuyer: true, toVendor: false });
    order.vendorOrders.forEach((vo) => { vo.status = getDerivedVendorStatus(vo, order.items); });
    order.status = getDerivedOrderStatus(order);
    order.markModified('items');
    await order.save();

    // Tell the admins (best effort).
    try {
      const admins = await User.find({ role: 'admin' }).select('email').lean();
      const orderRef = order.shortId || String(order._id).slice(-8).toUpperCase();
      for (const a of admins) {
        if (a.email) await mailAdminReturnIssue({ to: a.email, orderRef, orderId: String(order._id), itemName: item.name, storeName: req.vendor.storeName, note });
      }
    } catch (mailErr) {
      console.warn('[email] wrong-item admin alert failed:', mailErr.message);
    }

    res.json({ success: true, returnIssue: item.returnIssue });
  } catch (err) {
    console.error('Wrong item report error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
