// ======================================================
// ORDER NOTICES — in-app "Sell4Life" messages for order events
// (cancellations, returns, refunds…) posted into the buyer<->seller
// conversation for the item's product, so both people see what happened
// inside Sell4Life, not only by email.
//
// Event code calls queueOrderNotice() while it changes the order; the
// notices are only posted once order.save() succeeds (post-save hook in
// models/order.js), so nobody is told about a change that didn't stick.
// Guest orders (no order.user) have no inbox — they rely on email.
// ======================================================

const fmtGbp = (n) => `£${Number(n || 0).toFixed(2)}`;

export function noticeMoney(n) {
  return fmtGbp(n);
}

export function noticeDate(d) {
  try {
    return new Date(d).toLocaleString('en-GB', {
      day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London',
    });
  } catch {
    return String(d);
  }
}

// audience: who gets an unread badge. Both always see it in the thread.
export function queueOrderNotice(order, item, body, { toBuyer = true, toVendor = true } = {}) {
  if (!order || !item || !body || !order.$locals) return;
  if (!order.$locals.s4lNotices) order.$locals.s4lNotices = [];
  order.$locals.s4lNotices.push({
    vendorId: item.vendorId,
    productId: item.productId,
    itemName: item.name,
    body,
    toBuyer,
    toVendor,
  });
}

// One notice per seller in the order (order-level events), threaded on
// that seller's first item.
export function queueOrderNoticePerVendor(order, makeBody, opts) {
  const seen = new Set();
  for (const item of order?.items || []) {
    const v = String(item.vendorId);
    if (seen.has(v)) continue;
    seen.add(v);
    const vendorItems = order.items.filter((i) => String(i.vendorId) === v);
    queueOrderNotice(order, item, makeBody(vendorItems), opts);
  }
}

export async function flushOrderNotices(order, notices) {
  if (!order?.user || !notices?.length) return;

  const { default: Conversation } = await import('../models/conversation.js');
  const { default: Vendor } = await import('../models/vendor.js');
  const { default: Product } = await import('../models/product.js');
  const { default: User } = await import('../models/user.js');

  const buyerId = order.user?._id || order.user;
  const ref = order.shortId
    ? (String(order.shortId).startsWith('S4L-') ? order.shortId : `S4L-${order.shortId}`)
    : String(order._id).slice(-8).toUpperCase();

  for (const n of notices) {
    try {
      if (!n.vendorId || !n.productId) continue;
      let convo = await Conversation.findOne({ buyer: buyerId, vendor: n.vendorId, product: n.productId });
      if (!convo) {
        const [product, buyerUser, vendor] = await Promise.all([
          Product.findById(n.productId).select('name slug').lean(),
          User.findById(buyerId).select('name username').lean(),
          Vendor.findById(n.vendorId).select('storeName').lean(),
        ]);
        convo = new Conversation({
          product:     n.productId,
          productName: product?.name || n.itemName || 'Product',
          productSlug: product?.slug || '',
          buyer:       buyerId,
          buyerName:   buyerUser?.name || buyerUser?.username || 'Buyer',
          vendor:      n.vendorId,
          vendorName:  vendor?.storeName || 'Seller',
        });
      }
      convo.messages.push({
        senderRole: 'system',
        type:       'system',
        body:       `Order ${ref} — ${n.body}`.slice(0, 2000),
      });
      if (n.toBuyer) convo.unreadBuyer += 1;
      if (n.toVendor) convo.unreadVendor += 1;
      convo.lastMessageAt = new Date();
      await convo.save();
    } catch (err) {
      console.error('[order-notice] failed:', err.message);
    }
  }
}
