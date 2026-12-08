// Per-order, per-vendor classification shared by /vendor/dashboard and
// /vendor/performance/* — kept in one place so the two can never drift
// out of sync with each other (see past shipping-label duplication
// incident for why this matters).

const ACTIVE_ITEM_STATES = new Set(['Pending', 'Processing', 'Shipped', 'Cancel Requested']);

// Monday-start calendar week for the "This Week" period filter — shared so
// admin pages (adminAnalytics.js, adminVendors.js) and vendor-facing ones
// (vendor.js) can never disagree about when a week starts. Previously each
// of these computed "This Week" as a rolling 7-days-back window instead,
// which silently meant something different from "This Month" (a real
// calendar month) and confused anyone comparing the two.
export function startOfWeek(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay(); // 0 = Sunday .. 6 = Saturday
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
  return d;
}

// Shared by /vendor/performance/timeseries and /admin/vendors/:id/performance/timeseries
// so a vendor's own chart and the admin drill-down bucket identically.
export function bucketKeyFor(date, granularity) {
  const iso = new Date(date).toISOString();
  if (granularity === 'hour') return iso.slice(0, 13) + ':00';
  if (granularity === 'month') return iso.slice(0, 7);
  return iso.slice(0, 10);
}

// Daily buckets over a long range (a year+) make a chart unreadable —
// coarser granularity for the longer filter periods keeps bar counts sane.
export function granularityForPeriod(period) {
  if (period === 'today') return 'hour';
  if (period === 'quarter' || period === 'year' || period === 'rolling12' || !period) return 'month';
  return 'day';
}

// Zero-fills every bucket across [rangeStart, rangeEnd] so a low-volume
// period gets a continuous, honest timeline instead of gaps. A fixed
// millisecond step breaks for 'month' (months aren't a fixed length), so
// that case walks via setMonth/setDate instead.
//
// `makeRow` builds the zero-value fields for a bucket — defaults to the
// order-metrics shape used by the vendor/admin Performance charts, but any
// caller bucketing a different kind of time-series (e.g. admin Analytics'
// visits/page views) can pass its own shape instead of duplicating this
// walk logic — see [[feedback_centralize_shared_logic]].
export function walkBuckets(rangeStart, rangeEnd, granularity, makeRow = () => ({ orders: 0, unitsSold: 0, grossRevenue: 0, netRevenue: 0, refundedAmount: 0 })) {
  const rows = [];
  if (granularity === 'month') {
    const d = new Date(Date.UTC(new Date(rangeStart).getUTCFullYear(), new Date(rangeStart).getUTCMonth(), 1));
    const end = new Date(rangeEnd);
    while (d <= end) {
      const key = bucketKeyFor(d, granularity);
      rows.push({ bucket: key, ...makeRow() });
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
    return rows;
  }

  const stepMs = granularity === 'hour' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  for (let t = new Date(rangeStart).getTime(); t <= new Date(rangeEnd).getTime(); t += stepMs) {
    rows.push({ bucket: bucketKeyFor(new Date(t), granularity), ...makeRow() });
  }
  return rows;
}

export function computeVendorOrderMetrics(order, vendorId) {
  const vendorOrder = order.vendorOrders.find((vo) => String(vo.vendorId) === String(vendorId));
  if (!vendorOrder) return null;

  const paymentStatus = (order.paymentStatus || '').toLowerCase();

  const vendorItems = (order.items || []).filter(
    (item) => String(item.vendorId) === String(vendorId)
  );

  // Gross revenue = original full item prices × quantities (before any deductions)
  const itemsTotal = vendorItems.reduce(
    (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0
  );

  const hasActiveItems = vendorItems.some(
    (item) => !item.status || ACTIVE_ITEM_STATES.has(item.status)
  );
  const hasDeliveredItems = vendorItems.some((item) => item.status === 'Delivered');

  const isPaid =
    paymentStatus === 'paid' ||
    paymentStatus === 'refunded' ||
    paymentStatus === 'refund_scheduled' ||
    paymentStatus === 'partially_refunded';

  const grossRevenue = isPaid ? itemsTotal : 0;

  let refundedAmount = 0;
  let refundedQuantity = 0;
  vendorItems.forEach((item) => {
    const price = Number(item.price || 0);
    let qty = 0;
    let amount = 0;

    if (item.status === 'Cancelled') {
      qty = Number(item.quantity || 0);
      amount = price * qty;
    } else {
      if (Number(item.refundedQuantity) > 0) {
        qty = Number(item.refundedQuantity);
        amount = Number(item.refundedAmount) || price * qty;
      } else if (Number(item.returnQuantity) > 0) {
        qty = Number(item.returnQuantity);
        amount = price * qty;
      }
      // returnApprovedQuantity excluded — return approved but not yet
      // received, so no money has moved yet.
    }

    refundedAmount += amount;
    refundedQuantity += qty;
  });

  const unitsSold = vendorItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);

  return {
    vendorItems,
    itemsTotal,
    isPaid,
    grossRevenue,
    refundedAmount,
    refundedQuantity,
    unitsSold,
    hasActiveItems,
    hasDeliveredItems,
  };
}
