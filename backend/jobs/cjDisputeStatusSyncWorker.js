// ======================================================
// CJ DISPUTE STATUS SYNC WORKER
// createReturnDispute() (cjdropshipping.js) only ever opens a case — CJ
// support reviews and resolves disputes manually on their own timeline, so
// item.cjDisputeStatus sits at 'opened' forever unless something polls CJ's
// own dispute list for an update. This mirrors cjOrderStatusSyncWorker.js's
// pattern exactly: periodic interval + an on-demand route for testing, and
// writes resolution data onto the same order item fields the vendor/admin
// order-details pages already render from.
// ======================================================
import Vendor from '../models/vendor.js';
import Order from '../models/order.js';
import { decryptCredential } from '../utils/shippingProviders/registry.js';
import cjProvider from '../utils/shippingProviders/cjdropshipping.js';

// CJ's docs show both a numeric code (600 = Completed) and, in at least one
// real example on the same page, a plain string like "Processing" for this
// same field — checked both forms rather than trusting one representation.
function isResolvedStatus(status) {
  const s = String(status || '').trim();
  return s === '600' || /complete/i.test(s);
}

function outcomeFromFinallyDeal(finallyDeal) {
  const n = Number(finallyDeal);
  if (n === 1) return 'refund';
  if (n === 2) return 'reissue';
  if (n === 3) return 'reject';
  return '';
}

export async function processCjDisputeStatusSync() {
  const summary = { vendorsChecked: 0, disputesChecked: 0, updated: 0, errors: 0, details: [] };

  const vendors = await Vendor.find({
    type: 'professional',
    'supplierCredentials.cjdropshipping': { $exists: true, $ne: null },
  });

  for (const vendor of vendors) {
    let credential;
    try {
      credential = decryptCredential(vendor.supplierCredentials.cjdropshipping);
    } catch (err) {
      summary.errors++;
      summary.details.push({ vendorId: String(vendor._id), storeName: vendor.storeName, error: 'Bad CJ credential: ' + err.message });
      continue;
    }
    summary.vendorsChecked++;

    // Orders with at least one of this vendor's items still awaiting a CJ
    // dispute outcome — already-resolved or never-disputed items are
    // excluded at the query level so this worker never has to reason about
    // them.
    const orders = await Order.find({
      'items.vendorId': vendor._id,
      'items.cjDisputeStatus': 'opened',
    });

    // Grouped by distinct cjOrderId — a vendor's single CJ order can carry
    // more than one disputed item, and getDisputeList is queried per order
    // (not per item), so this avoids asking CJ about the same order twice.
    const byOrderId = new Map(); // cjOrderId -> [{ order, item }]
    for (const order of orders) {
      for (const item of order.items) {
        if (String(item.vendorId) !== String(vendor._id)) continue;
        if (item.cjDisputeStatus !== 'opened' || !item.cjOrderId) continue;
        if (!byOrderId.has(item.cjOrderId)) byOrderId.set(item.cjOrderId, []);
        byOrderId.get(item.cjOrderId).push({ order, item });
      }
    }
    if (!byOrderId.size) continue;

    const touchedOrders = new Set();

    for (const [cjOrderId, pairs] of byOrderId) {
      let result;
      try {
        result = await cjProvider.getDisputeListForOrder(cjOrderId, credential);
      } catch (err) {
        summary.errors++;
        summary.details.push({ vendorId: String(vendor._id), storeName: vendor.storeName, cjOrderId, error: 'getDisputeListForOrder failed: ' + err.message });
        continue;
      }
      if (result?.error) {
        summary.errors++;
        summary.details.push({ vendorId: String(vendor._id), storeName: vendor.storeName, cjOrderId, error: result.error });
        continue;
      }
      const list = result.list || [];
      summary.disputesChecked += pairs.length;

      // Matched by lineItemId — CJ never echoes businessDisputeId back on
      // anything, so this is the only reliable handle available when an
      // order carries more than one disputed line item.
      for (const { order, item } of pairs) {
        const entry = list.find(d =>
          (d.productInfoList || []).some(p => String(p.lineItemId) === String(item.cjDisputeLineItemId))
        );
        if (!entry) continue; // CJ hasn't indexed it yet, or no lineItemId to match on — leave as 'opened'
        if (!isResolvedStatus(entry.status)) continue; // still under review

        item.cjDisputeStatus = 'resolved';
        item.cjDisputeOutcome = outcomeFromFinallyDeal(entry.finallyDeal);
        item.cjDisputeRefundAmount = Number(entry.refundMoney || 0);
        item.cjDisputeResolvedAt = new Date();
        touchedOrders.add(order);
        summary.updated++;
      }
    }

    for (const order of touchedOrders) {
      try {
        order.markModified('items');
        await order.save();
      } catch (err) {
        summary.errors++;
        summary.details.push({ vendorId: String(vendor._id), orderId: String(order._id), error: 'order.save failed: ' + err.message });
      }
    }
  }

  return summary;
}

export function startCjDisputeStatusSyncWorker() {
  const INTERVAL_MS = 2 * 60 * 60 * 1000; // every 2 hours — same cadence as cjOrderStatusSyncWorker

  setInterval(async () => {
    console.log('⏱ CJ dispute status sync worker tick:', new Date().toISOString());
    try {
      const summary = await processCjDisputeStatusSync();
      if (summary.updated > 0) {
        console.log(`⚖ CJ dispute status sync: ${summary.updated} item(s) resolved across ${summary.vendorsChecked} vendor(s)`);
      }
      if (summary.errors > 0) {
        console.warn(`⚠ CJ dispute status sync: ${summary.errors} error(s)`, summary.details.filter(d => d.error));
      }
    } catch (err) {
      console.error('💥 CJ DISPUTE STATUS SYNC WORKER ERROR:', err.message);
    }
  }, INTERVAL_MS);
}
