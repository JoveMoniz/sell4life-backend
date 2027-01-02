// ======================================================
// RETURN LOGIC
// ITEM-LEVEL PARTIAL RETURNS / PARTIAL REFUNDS FOUNDATION
// ======================================================

import { pushUniqueHistory, pushItemHistory } from './historyLogic.js';
import { getDerivedOrderStatus } from './orderLogic.js';
import { queueOrderNotice } from './orderNotices.js';
import cjProvider from './shippingProviders/cjdropshipping.js';
import { decryptCredential } from './shippingProviders/registry.js';
import Vendor from '../models/vendor.js';
import Product from '../models/product.js';

// ======================================================
// FIND HELPERS
// ======================================================

export function findOrderItem(order, itemId) {
  if (!order || !Array.isArray(order.items)) return null;

  return (
    order.items.find((item) => String(item._id) === String(itemId)) ||
    order.items.find((item) => String(item.productId) === String(itemId))
  );
}

export function findVendorItems(order, vendorId) {
  if (!order || !Array.isArray(order.items)) return [];

  return order.items.filter((item) => String(item.vendorId) === String(vendorId));
}

// ======================================================
// RETURN REQUEST VALIDATION
// ======================================================

// Change-of-mind returns must be requested within this many days of delivery
// (matches the 14-day window advertised on the product/returns/FAQ pages).
// Faulty/damaged/wrong/misdescribed items are exempt — those are a statutory
// consumer-rights matter, not the distance-selling cooling-off period, and
// have no fixed cutoff here.
export const CHANGE_OF_MIND_RETURN_DAYS = 14;

export function validateReturnRequest(order, item, quantity, reasonCategory) {
  if (!order) {
    return { ok: false, error: 'Order not found' };
  }

  if (!item) {
    return { ok: false, error: 'Item not found' };
  }

  if (!['paid', 'partially_refunded', 'refund_scheduled', 'refunded'].includes(order.paymentStatus)) {
    return { ok: false, error: 'Only paid orders can be returned' };
  }

  if (item.status !== 'Delivered') {
    return { ok: false, error: 'Item can only be returned after delivery' };
  }

  if (reasonCategory === 'change_of_mind') {
    const deliveredAt = item.deliveredAt ? new Date(item.deliveredAt) : new Date(order.createdAt || 0);
    const daysSinceDelivery = (Date.now() - deliveredAt.getTime()) / (24 * 60 * 60 * 1000);
    if (daysSinceDelivery > CHANGE_OF_MIND_RETURN_DAYS) {
      return {
        ok: false,
        error: `Change-of-mind returns must be requested within ${CHANGE_OF_MIND_RETURN_DAYS} days of delivery. If the item is faulty, damaged, or not as described, please select that reason instead.`,
      };
    }
  }

  const requestedQty = Number(quantity);

  if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
    return { ok: false, error: 'Return quantity must be a positive whole number' };
  }

  const purchasedQty = Number(item.quantity || 0);
  const alreadyReturnedQty = Number(item.returnQuantity || 0);
  const alreadyRequestedQty = Number(item.returnRequestedQuantity || 0);
  const alreadyRefundedQty = Number(item.refundedQuantity || 0);

  if (requestedQty > purchasedQty) {
    return { ok: false, error: 'Return quantity cannot exceed purchased quantity' };
  }

  if (alreadyRefundedQty >= purchasedQty) {
    return { ok: false, error: 'Item already refunded' };
  }

  if (item.refundStatus === 'processed') {
    return { ok: false, error: 'Refund already processed for this item' };
  }

  if (['requested', 'approved'].includes(item.returnStatus)) {
    return { ok: false, error: 'Return already in progress for this item' };
  }

  const availableQty = purchasedQty - alreadyReturnedQty - alreadyRequestedQty;

  if (requestedQty > availableQty) {
    return {
      ok: false,
      error: `Only ${availableQty} item(s) available to return`,
    };
  }

  return { ok: true };
}

// ======================================================
// APPLY RETURN REQUEST
// ======================================================

export function applyReturnRequest(order, item, quantity, reason, userId, reasonCategory) {
  const requestedQty = Number(quantity);

  item.returnStatus = 'requested';

  item.returnRequestedQuantity = Number(item.returnRequestedQuantity || 0) + requestedQty;

  item.returnReason = reason || '';
  item.returnReasonCategory = ['change_of_mind', 'faulty_damaged_wrong_misdescribed'].includes(reasonCategory)
    ? reasonCategory
    : '';
  item.returnRequestedAt = new Date();

  pushItemHistory(item, {
    type: 'return_requested',
    status: 'requested',
    quantity: requestedQty,
    amount: Number(item.price || 0) * requestedQty,
    note: reason || 'Return requested',
    by: userId,
    at: new Date(),
  });

  order.returnRequestedAt = new Date();

  pushUniqueHistory(
    order,
    'Return Requested',
    `Return requested for ${item.name} x${requestedQty}`
  );

  queueOrderNotice(order, item,
    `The buyer requested a return of “${item.name}” ×${requestedQty}${reason ? ` — reason: ${reason}` : ''}. The seller will review it.`,
    { toBuyer: false, toVendor: true }
  );

  order.status = getDerivedOrderStatus(order);

  return order;
}

// ======================================================
// RETURN APPROVAL VALIDATION
// ======================================================

export function validateReturnApproval(order, item, quantity) {
  if (!order) {
    return { ok: false, error: 'Order not found' };
  }

  if (!item) {
    return { ok: false, error: 'Item not found' };
  }

  if (item.returnStatus !== 'requested') {
    return { ok: false, error: 'No active return request for this item' };
  }

  const approvedQty = Number(quantity || item.returnRequestedQuantity || 0);

  if (!Number.isInteger(approvedQty) || approvedQty <= 0) {
    return { ok: false, error: 'Approved quantity must be a positive whole number' };
  }

  if (approvedQty > item.returnRequestedQuantity) {
    return {
      ok: false,
      error: 'Approved quantity cannot exceed requested quantity',
    };
  }

  return { ok: true };
}

// ======================================================
// APPLY RETURN APPROVAL
// ======================================================

export function applyReturnApproval(order, item, quantity, adminOrVendorId) {
  const approvedQty = Number(quantity || item.returnRequestedQuantity || 0);

  item.returnStatus = 'approved';

  item.returnApprovedQuantity = Number(item.returnApprovedQuantity || 0) + approvedQty;

  item.returnApprovedAt = new Date();
  item.returnApprovedBy = adminOrVendorId;

  pushItemHistory(item, {
    type: 'return_approved',
    status: 'approved',
    quantity: approvedQty,
    amount: Number(item.price || 0) * approvedQty,
    note: `Return approved for ${approvedQty} item(s)`,
    by: adminOrVendorId,
    at: new Date(),
  });

  order.returnApprovedAt = new Date();

  pushUniqueHistory(order, 'Return Approved', `Return approved for ${item.name} x${approvedQty}`);

  queueOrderNotice(order, item,
    `The return of “${item.name}” ×${approvedQty} has been approved. Please send the item back — the refund is scheduled once the seller receives it.`
  );

  order.status = getDerivedOrderStatus(order);

  return order;
}

// ======================================================
// AUTO-TRIGGER CJ RETURN DISPUTE
// Called (fire-and-forget, never awaited by the response) by both the admin
// and vendor approve-return routes, right after their own order.save() —
// CJ has no plain "create return" endpoint, only a dispute/ticket flow that
// CJ support reviews and decides manually (refund/reissue/reject), so this
// only ever auto-OPENS the case, it can never auto-complete a refund. Any
// problem along the way (not CJ-sourced, no credentials connected, auth
// failure, unmatched line item) is recorded on the item so the vendor falls
// back to opening it manually in their own CJ dashboard — same fail-open
// convention as the CJ auto-order-creation path in stripeWebhook.js. This
// must never block or fail the buyer-facing return approval itself.
// ======================================================

export async function triggerCjReturnDispute(order, item, approvedQty) {
  // Not a real CJ order (never auto-created, or auto-order creation itself
  // already failed) — nothing on CJ's side to dispute.
  if (!item.cjOrderId || item.cjOrderStatus === 'failed') return;

  try {
    const vendor = await Vendor.findById(item.vendorId).select('type supplierCredentials').lean();
    const rawCred = vendor?.supplierCredentials?.cjdropshipping;
    if (!vendor || vendor.type !== 'professional' || !rawCred) return; // not CJ-connected

    const product = await Product.findById(item.productId).select('variants').lean();
    const variants = product?.variants || [];
    // Same matching caution as createOrder()/the CJ auto-order creation in
    // stripeWebhook.js — only guess the variant when there's genuinely no
    // other choice (0 or 1 variants total).
    const matched = item.variantSku
      ? variants.find(v => v.sku && v.sku.trim() === String(item.variantSku).trim())
      : null;
    const cjVid = matched?.cjVid || (variants.length <= 1 ? variants.find(v => v.cjVid)?.cjVid : null);

    const credential = decryptCredential(rawCred);
    // The only handle we're ever given back for this case — CJ's own
    // create response is just success:true, no dispute id of its own.
    const businessDisputeId = `${item.cjOrderId}-${item._id}-${Date.now()}`;

    const result = await cjProvider.createReturnDispute({
      cjOrderId: item.cjOrderId,
      cjVid,
      quantity: approvedQty,
      gbpPrice: item.price,
      reasonCategory: item.returnReasonCategory,
      reasonText: item.returnReason,
      businessDisputeId,
    }, credential);

    if (result?.error) {
      item.cjDisputeStatus = 'failed';
      item.cjDisputeError = result.error;
      console.warn(`[cj-return-dispute] failed for item ${item._id}:`, result.error);
    } else {
      item.cjDisputeBusinessId = businessDisputeId;
      item.cjDisputeLineItemId = result.lineItemId || '';
      item.cjDisputeStatus = 'opened';
      item.cjDisputeOpenedAt = new Date();
      console.log(`[cj-return-dispute] opened for item ${item._id}: ${businessDisputeId}`);
    }

    order.markModified('items');
    await order.save();
  } catch (err) {
    console.warn('[cj-return-dispute] unexpected error:', err.message);
    try {
      item.cjDisputeStatus = 'failed';
      item.cjDisputeError = `Unexpected error opening CJ dispute — handle manually (${err.message})`;
      order.markModified('items');
      await order.save();
    } catch (_) { /* nothing more we can do */ }
  }
}

// ======================================================
// RETURN REJECTION VALIDATION
// ======================================================

export function validateReturnRejection(order, item) {
  if (!order) {
    return { ok: false, error: 'Order not found' };
  }

  if (!item) {
    return { ok: false, error: 'Item not found' };
  }

  if (item.returnStatus !== 'requested') {
    return { ok: false, error: 'No active return request to reject' };
  }

  return { ok: true };
}

// ======================================================
// APPLY RETURN REJECTION
// ======================================================

export function applyReturnRejection(order, item, reason, adminOrVendorId) {
  item.returnStatus = 'rejected';
  item.returnRejectedBy = adminOrVendorId;
  item.returnRejectionReason = reason || 'Return rejected';

  pushItemHistory(item, {
    type: 'return_rejected',
    status: 'rejected',
    quantity: Number(item.returnRequestedQuantity || 0),
    amount: 0,
    note: reason || 'Return rejected',
    by: adminOrVendorId,
    at: new Date(),
  });

  item.returnRequestedQuantity = 0;

  pushUniqueHistory(order, 'Return Rejected', `Return rejected for ${item.name}`);

  queueOrderNotice(order, item,
    `The return request for “${item.name}” was declined.${reason ? ` Reason: ${reason}` : ''}`
  );

  order.status = getDerivedOrderStatus(order);

  return order;
}

// ======================================================
// MARK ITEM AS RETURNED VALIDATION
// ======================================================

export function validateMarkItemReturned(order, item, quantity) {
  if (!order) {
    return { ok: false, error: 'Order not found' };
  }

  if (!item) {
    return { ok: false, error: 'Item not found' };
  }

  if (item.returnStatus !== 'approved') {
    return { ok: false, error: 'Return must be approved first' };
  }

  const returnedQty = Number(quantity || item.returnApprovedQuantity || 0);

  if (!Number.isInteger(returnedQty) || returnedQty <= 0) {
    return { ok: false, error: 'Returned quantity must be a positive whole number' };
  }

  if (returnedQty > item.returnApprovedQuantity) {
    return {
      ok: false,
      error: 'Returned quantity cannot exceed approved quantity',
    };
  }

  return { ok: true };
}

// ======================================================
// APPLY MARK ITEM RETURNED
// ======================================================

export function applyMarkItemReturned(order, item, quantity, condition, adminOrVendorId) {
  const returnedQty = Number(quantity || item.returnApprovedQuantity || 0);

  item.returnQuantity = Number(item.returnQuantity || 0) + returnedQty;

  item.returnRequestedQuantity = 0;
  item.returnApprovedQuantity = 0;

  const purchasedQty = Number(item.quantity || 0);

  if (item.returnQuantity >= purchasedQty) {
    item.returnStatus = 'returned';
  } else {
    item.returnStatus = 'partially_returned';
  }

  // Pages offer Used / Good / New / Damaged; the schema stores "opened" for Good.
  const cond = condition === 'good' ? 'opened' : condition;
  item.returnedCondition = ['new', 'opened', 'used', 'damaged', 'not_returned'].includes(cond) ? cond : (condition ? 'used' : 'not_returned');
  item.returnedAt = new Date();

  pushItemHistory(item, {
    type: 'returned',
    status: item.returnStatus,
    quantity: returnedQty,
    amount: Number(item.price || 0) * returnedQty,
    note: `Item returned in condition: ${item.returnedCondition}`,
    by: adminOrVendorId,
    at: new Date(),
  });

  order.returnedAt = new Date();

  pushUniqueHistory(
    order,
    item.returnStatus === 'returned' ? 'Returned' : 'Partially Returned',

    `${item.name} returned x${returnedQty}`
  );

  order.status = getDerivedOrderStatus(order);

  return order;
}

// ======================================================
// REFUND AMOUNT CALCULATION FOUNDATION
// ======================================================

export function calculateItemRefundAmount(item, quantity) {
  const qty = Number(quantity || 0);
  const price = Number(item.price || 0);

  const itemSubtotal = price * qty;

  const tax = Number(item.taxAmount || 0);
  // item.shippingAmount is a separate, never-populated field (always 0) —
  // item.shippingCost is what's actually set at order-creation time.
  const shipping = Number(item.shippingCost || 0);
  const discount = Number(item.discountAmount || 0);
  const platformFee = Number(item.platformFeeAmount || 0);

  // Return postage is deducted only for change-of-mind returns where the
  // vendor/product didn't offer free returns. Faulty, damaged, wrong, or
  // misdescribed items are always refunded in full — never deducted.
  const isChangeOfMind = item.returnReasonCategory === 'change_of_mind';
  const postageDeduction = (isChangeOfMind && !item.freeReturns)
    ? Number(item.shippingCost || 0)
    : 0;

  return {
    subtotal: itemSubtotal,
    tax,
    shipping,
    discount,
    platformFee,
    postageDeduction,
    total: Math.max(0, itemSubtotal + tax + shipping - discount - postageDeduction),
  };
}

// ======================================================
// REFUND VALIDATION FOUNDATION
// ======================================================

export function validateItemRefund(order, item, quantity) {
  if (!order) {
    return { ok: false, error: 'Order not found' };
  }

  if (!item) {
    return { ok: false, error: 'Item not found' };
  }

  if (!['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus)) {
    return { ok: false, error: 'Only paid orders can be refunded' };
  }

  if (!['partially_returned', 'returned'].includes(item.returnStatus)) {
    return { ok: false, error: 'Item must be returned before refund' };
  }

  if (['processing', 'processed'].includes(item.refundStatus)) {
    return { ok: false, error: 'Refund already processing or processed' };
  }

  if (item.refundStatus === 'scheduled') {
    return { ok: false, error: 'A refund is already scheduled for this item — cancel it first' };
  }

  const refundQty = Number(quantity || 0);

  if (!Number.isInteger(refundQty) || refundQty <= 0) {
    return { ok: false, error: 'Refund quantity must be a positive whole number' };
  }

  const refundableQty = Number(item.returnQuantity || 0) - Number(item.refundedQuantity || 0);

  if (refundQty > refundableQty) {
    return {
      ok: false,
      error: `Only ${refundableQty} item(s) available to refund`,
    };
  }

  return { ok: true };
}
