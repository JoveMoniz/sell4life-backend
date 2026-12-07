// Per-order, per-vendor classification shared by /vendor/dashboard and
// /vendor/performance/* — kept in one place so the two can never drift
// out of sync with each other (see past shipping-label duplication
// incident for why this matters).

const ACTIVE_ITEM_STATES = new Set(['Pending', 'Processing', 'Shipped', 'Cancel Requested']);

// Shared by /vendor/performance/timeseries and /admin/vendors/:id/performance/timeseries
// so a vendor's own chart and the admin drill-down bucket identically.
export function bucketKeyFor(date, granularity) {
  const iso = new Date(date).toISOString();
  return granularity === 'hour' ? iso.slice(0, 13) + ':00' : iso.slice(0, 10);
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
