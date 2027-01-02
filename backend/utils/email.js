// ======================================================
// EMAIL UTILITY  –  Resend HTTP API
// Env vars required:
//   RESEND_API_KEY  (from resend.com)
//   EMAIL_FROM      (e.g. "Sell4Life <noreply@sell4life.com>")
// ======================================================

import { Resend } from 'resend';
import { getEmailTemplate } from '../models/emailTemplate.js';

let _client = null;

function getClient() {
  if (_client) return _client;
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn('[email] RESEND_API_KEY not configured — emails disabled');
    return null;
  }
  _client = new Resend(key);
  return _client;
}

// Gmail's mobile app "font boosting" auto-scales text in any email that
// lacks a viewport meta tag — since our templates are plain HTML fragments
// with no <head>, Gmail was inflating text past what the fixed-padding CTA
// buttons were sized for, wrapping them onto two lines (Yahoo doesn't do
// this, which is why the same email looked fine there). text-size-adjust
// tells Gmail not to touch it.
function wrapEmailDocument(bodyHtml) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>body{-webkit-text-size-adjust:100%;text-size-adjust:100%;margin:0;padding:0}</style>
</head>
<body style="margin:0;padding:0">
${bodyHtml}
</body>
</html>`;
}

// Returns { ok: true } or { ok: false, error } so a caller that actually
// needs to know whether the send worked (e.g. an admin "resend" action) can
// surface the real result, instead of every caller being fire-and-forget —
// existing callers that ignore the return value are unaffected.
export async function sendMail({ to, subject, html }) {
  const client = getClient();
  if (!client) return { ok: false, error: 'Email not configured (no RESEND_API_KEY)' };

  try {
    const from = process.env.EMAIL_FROM || 'Sell4Life <noreply@sell4life.com>';
    const { error } = await client.emails.send({ from, to, subject, html: wrapEmailDocument(html) });
    if (error) {
      console.error('[email] Send failed:', error.message);
      return { ok: false, error: error.message };
    }
    console.log('[email] Sent to:', to);
    return { ok: true };
  } catch (err) {
    console.error('[email] Exception:', err.message);
    return { ok: false, error: err.message };
  }
}

// ---- Shared logo header ----
const logoHeader = `
  <div style="margin-bottom:18px">
    <span style="display:inline-block;background:#0b6b6a;padding:8px 14px;border-radius:6px;font-family:Arial,sans-serif;font-size:16px;font-weight:700;letter-spacing:2px;color:#fff">
      <span style="color:#f28c28">$</span>ell<span style="color:#f28c28">4</span>Life
    </span>
  </div>`;

// Names get stored however someone typed them at signup ("JOVELINO VAZ
// MONIZ", "jovelino vaz moniz") — title-case for greetings so emails don't
// read as shouty regardless of how the account itself has it stored.
function titleCase(name) {
  if (!name) return '';
  return name
    .toLowerCase()
    .split(' ')
    .map(w => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

// ---- Pre-built templates ----

// currencySymbol/currencyRate: the display currency the buyer actually saw
// at checkout (GBP/£/1 by default) — the real Stripe charge is always GBP,
// this just keeps the email consistent with what was shown on-screen
// instead of always showing £ regardless of what the buyer paid in.
export function mailOrderConfirmation({ to, orderRef, items, total, shippingAddress, currencySymbol = '£', currencyRate = 1 }) {
  const fmt = (gbpAmount) => `${currencySymbol}${(Number(gbpAmount) * currencyRate).toFixed(2)}`;

  const itemRows = items.map(i =>
    `<tr><td style="padding:4px 0;font-size:13px">${i.name}</td><td style="padding:4px 8px;font-size:13px" align="right">x${i.qty}</td><td style="padding:4px 0;font-size:13px" align="right">${fmt(i.price)}</td></tr>`
  ).join('');

  return sendMail({
    to,
    subject: `Order confirmed – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Order confirmed</p>
      <p style="margin:0 0 10px;color:#374151">Thank you for your purchase. Reference: <strong>${orderRef}</strong></p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;margin-top:10px;font-size:13px">
        ${itemRows}
        <tr><td colspan="2" style="padding-top:8px;font-weight:600">Total</td><td style="padding-top:8px;font-weight:600" align="right">${fmt(total)}</td></tr>
      </table>
      ${shippingAddress ? `<p style="margin-top:12px;color:#6b7280;font-size:12px">Shipping to: ${shippingAddress}</p>` : ''}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · You're receiving this because you placed an order.</p>
    </div>`,
  });
}

export function mailNewOrderVendor({ to, storeName, orderRef, items }) {
  const itemRows = items.map(i =>
    `<tr><td style="padding:4px 0;font-size:13px">${i.name}</td><td style="padding:4px 8px;font-size:13px" align="right">x${i.qty}</td></tr>`
  ).join('');

  return sendMail({
    to,
    subject: `New order received – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">New order for ${storeName}</p>
      <p style="margin:0 0 10px;color:#374151">Order reference: <strong>${orderRef}</strong></p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;margin-top:10px;font-size:13px">
        ${itemRows}
      </table>
      <p style="margin-top:16px"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}/account/vendor/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View Order</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Vendor Notifications</p>
    </div>`,
  });
}

export function mailVendorCancelRequest({ to, storeName, orderRef, items }) {
  const itemRows = items.map(i =>
    `<tr><td style="padding:4px 0;font-size:13px">${i.name}</td><td style="padding:4px 8px;font-size:13px" align="right">x${i.qty}</td></tr>`
  ).join('');

  return sendMail({
    to,
    subject: `Cancellation requested – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#b45309;margin:0 0 8px">Buyer requested a cancellation</p>
      <p style="margin:0 0 10px;color:#374151">The buyer has asked to cancel part of order <strong>${orderRef}</strong> from ${storeName}, before it has shipped:</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;margin-top:10px;font-size:13px">
        ${itemRows}
      </table>
      <p style="margin-top:16px"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}/account/vendor/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">Review Request</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Vendor Notifications</p>
    </div>`,
  });
}

export function mailAdminDisputeOpened({ to, orderRef, orderId, amount, currency, reason, evidenceDueBy }) {
  const deadline = evidenceDueBy
    ? new Date(evidenceDueBy).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : 'not provided by Stripe';

  return sendMail({
    to,
    subject: `⚠ Dispute opened — ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#b91c1c;margin:0 0 8px">A customer has disputed a charge</p>
      <p style="margin:0 0 10px;color:#374151">Order <strong>${orderRef}</strong> — <strong>${(currency || 'GBP').toUpperCase()} ${Number(amount || 0).toFixed(2)}</strong></p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;margin-top:10px;font-size:13px">
        <tr><td style="padding:4px 0;color:#6b7280">Reason</td><td style="padding:4px 0" align="right">${reason || 'unknown'}</td></tr>
        <tr><td style="padding:4px 0;color:#6b7280">Evidence due by</td><td style="padding:4px 0;font-weight:700;color:#b91c1c" align="right">${deadline}</td></tr>
      </table>
      <p style="margin:0 0 10px;color:#991b1b;font-size:12px">Missing the evidence deadline is an automatic loss of the dispute — submit evidence directly in the Stripe dashboard.</p>
      <p style="margin-top:16px"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}/account/admin/order-details.html?id=${orderId}" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View Order</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Admin Alerts</p>
    </div>`,
  });
}

export function mailAdminReturnIssue({ to, orderRef, orderId, itemName, storeName, note }) {
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return sendMail({
    to,
    subject: `⚠ Return on hold: wrong item reported — ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#b91c1c;margin:0 0 8px">A seller says the wrong item came back</p>
      <p style="margin:0 0 10px;color:#374151">Order <strong>${esc(orderRef)}</strong> · ${esc(itemName)} · seller <strong>${esc(storeName)}</strong></p>
      <p style="margin:0 0 10px;color:#374151">Seller's note: ${esc(note)}</p>
      <p style="margin:0 0 10px;color:#374151">The buyer's refund is on hold until you decide: refund the buyer anyway, or uphold the seller.</p>
      <p style="margin-top:16px"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}/account/admin/order-details.html?id=${orderId}" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">Review the order</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Admin Alerts</p>
    </div>`,
  });
}

export function mailVendorDisputeOpened({ to, storeName, orderRef }) {
  return sendMail({
    to,
    subject: `A dispute was opened on order ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#b45309;margin:0 0 8px">A buyer has disputed a charge</p>
      <p style="margin:0 0 10px;color:#374151">The buyer on order <strong>${orderRef}</strong> (${storeName}) has opened a dispute with their bank. Sell4Life is handling the response on your behalf — no action is needed from you.</p>
      <p style="margin:0 0 10px;color:#374151">Any amount owed to you from this order will be held until the dispute is resolved. If it's resolved in the buyer's favour, that amount will be deducted from your balance.</p>
      <p style="margin:10px 0"><a href="/account/vendor/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View Order</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Vendor Notifications</p>
    </div>`,
  });
}

export function mailVendorDisputeResolved({ to, storeName, orderRef, won }) {
  return sendMail({
    to,
    subject: `Dispute ${won ? 'resolved in your favour' : 'resolved against you'} — ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:${won ? '#0b6b6a' : '#b91c1c'};margin:0 0 8px">Dispute ${won ? 'won' : 'lost'} — ${storeName}</p>
      <p style="margin:0 0 10px;color:#374151">The dispute on order <strong>${orderRef}</strong> has been resolved${won ? ' in your favour — the held funds remain in your balance as normal.' : '. The buyer\'s bank sided with them, so the disputed amount has been deducted from your balance.'}</p>
      <p style="margin:10px 0"><a href="/account/vendor/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View Order</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life Vendor Notifications</p>
    </div>`,
  });
}

export function mailPayoutProcessed({ to, storeName, amount, reference }) {
  return sendMail({
    to,
    subject: 'Your payout has been processed',
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#0b6b6a">Payout processed – ${storeName}</h2>
      <p>Your payout of <strong>£${Number(amount).toFixed(2)}</strong> has been marked as paid.</p>
      ${reference ? `<p style="color:#6b7280;font-size:13px">Reference: ${reference}</p>` : ''}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">
      <p style="font-size:12px;color:#9ca3af">Sell4Life Vendor Notifications</p>
    </div>`,
  });
}

export function mailPasswordReset({ to, name, resetUrl }) {
  return sendMail({
    to,
    subject: 'Reset your Sell4Life password',
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Reset your password</p>
      <p style="margin:0 0 16px;color:#374151">Hi ${titleCase(name) || 'there'},<br><br>We received a request to reset your Sell4Life password. Click the button below — this link expires in <strong>1 hour</strong>.</p>
      <p style="margin:0 0 20px">
        <a href="${resetUrl}" style="display:inline-block;background:#0b6b6a;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600">Reset Password</a>
      </p>
      <p style="color:#6b7280;font-size:12px">If you didn't request this, you can safely ignore this email — your password won't change.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · This link expires in 1 hour.</p>
    </div>`,
  });
}

export function mailOrderShipped({ to, orderRef, trackingNumber, carrier, storeName }) {
  const trackingLine = trackingNumber
    ? `<p style="margin:10px 0;color:#374151">Tracking number: <strong>${trackingNumber}</strong>${carrier ? ` (${carrier})` : ''}</p>`
    : '';

  return sendMail({
    to,
    subject: `Your order has shipped – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Your order is on its way!</p>
      <p style="margin:0 0 10px;color:#374151">Great news — <strong>${storeName || 'your seller'}</strong> has shipped your order <strong>${orderRef}</strong>.</p>
      ${trackingLine}
      <p style="margin:10px 0"><a href="/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailOrderDelivered({ to, orderRef, storeName }) {
  return sendMail({
    to,
    subject: `Your order has been delivered – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Your order has arrived!</p>
      <p style="margin:0 0 10px;color:#374151"><strong>${storeName || 'Your seller'}</strong>'s order <strong>${orderRef}</strong> has been marked as delivered.</p>
      <p style="margin:10px 0"><a href="/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailEmailVerification({ to, name, verifyUrl }) {
  return sendMail({
    to,
    subject: 'Verify your Sell4Life email',
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Verify your email address</p>
      <p style="margin:0 0 16px;color:#374151">Hi ${titleCase(name) || 'there'},<br><br>Thanks for joining Sell4Life! Click the button below to verify your email address. This link expires in <strong>24 hours</strong>.</p>
      <p style="margin:0 0 20px">
        <a href="${verifyUrl}" style="display:inline-block;background:#0b6b6a;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600">Verify Email</a>
      </p>
      <p style="color:#6b7280;font-size:12px">If you didn't create an account, you can safely ignore this email.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · This link expires in 24 hours.</p>
    </div>`,
  });
}

export function mailVendorStatusChange({ to, storeName, status, reason }) {
  const messages = {
    approved:    { heading: `Welcome, ${storeName}!`,       body: 'Your vendor account has been approved. You can now list products and start selling.' },
    suspended:   { heading: 'Account suspended',             body: 'Your vendor account has been suspended. Please contact support if you believe this is an error.' },
    reactivated: { heading: 'Account reactivated',           body: 'Your vendor account has been reactivated. You can now list products again.' },
    rejected:    { heading: 'Application not approved',      body: 'Unfortunately your vendor application was not approved at this time. If you believe this is an error or would like more information, please contact support.' },
  };
  const { heading, body } = messages[status] || { heading: `Account status: ${status}`, body: '' };

  return sendMail({
    to,
    subject: heading,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#0b6b6a">${heading}</h2>
      <p>${body}</p>
      ${reason ? `<p><strong>Reason:</strong> ${String(reason).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])).replace(/\n/g, '<br>')}</p>` : ''}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">
      <p style="font-size:12px;color:#9ca3af">Sell4Life</p>
    </div>`,
  });
}

export function mailReturnStatusChange({ to, orderRef, itemName, approved, reason, isCjFulfilled }) {
  const heading = approved ? 'Return approved' : 'Return request update';
  const intro   = approved
    ? `Good news — your return request for <strong>${itemName}</strong> on order <strong>${orderRef}</strong> has been approved.`
    : `We've reviewed your return request for <strong>${itemName}</strong> on order <strong>${orderRef}</strong>.`;
  // CJ-fulfilled items go through a supplier dispute before we know whether
  // the item needs to be physically sent back (and if so, where) — telling
  // the buyer to post it immediately, before that's decided, has them
  // shipping to an address we don't have yet. Non-CJ (vendor's own stock)
  // returns go straight back to the vendor, so the original instruction
  // still applies there.
  const detail  = approved
    ? (isCjFulfilled
        ? `<p style="margin:10px 0;color:#374151">We're confirming the return process with our supplier — please hold on to the item for now. We'll email you separately once we know whether you need to send it back, and where, or if your refund can go ahead without a return.</p>`
        : `<p style="margin:10px 0;color:#374151">Please send the item back using a tracked service. A refund will be processed once the item is received and inspected.</p>`)
    : `<p style="margin:10px 0;color:#374151">Unfortunately your return request was not approved.</p>${reason ? `<p style="margin:6px 0;color:#6b7280;font-size:13px">Reason: ${reason}</p>` : ''}`;

  return sendMail({
    to,
    subject: `${heading} – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">${heading}</p>
      <p style="margin:0 0 10px;color:#374151">${intro}</p>
      ${detail}
      <p style="margin:16px 0"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailNewMessage({ to, senderName, productName, role, convoId }) {
  const base = process.env.FRONTEND_URL || 'https://staging.sell4life.com';
  const link = role === 'vendor'
    ? `${base}/account/vendor/messages.html?id=${convoId}`
    : `${base}/account/messages.html?id=${convoId}`;

  return sendMail({
    to,
    subject: `New message about "${productName}"`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">You have a new message</p>
      <p style="margin:0 0 10px;color:#374151"><strong>${senderName}</strong> sent you a message about <strong>${productName}</strong>.</p>
      <p style="margin:16px 0"><a href="${link}" style="background:#0b6b6a;color:#fff;padding:8px 16px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:600">View Message</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Reply directly in your account.</p>
    </div>`,
  });
}

export function mailRefundConfirmed({ to, orderRef, amount }) {
  return sendMail({
    to,
    subject: `Refund confirmed – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Refund on its way</p>
      <p style="margin:0 0 10px;color:#374151">Your refund of <strong>£${Number(amount).toFixed(2)}</strong> for order <strong>${orderRef}</strong> has been confirmed by Stripe and is on its way back to your original payment method.</p>
      <p style="margin:0;color:#6b7280;font-size:12px">Refunds typically take 5–10 business days to appear depending on your bank.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailOrderCancelled({ to, orderRef, itemName, refundAmount, refundImmediate = false, refundPending = false }) {
  const what = itemName ? `<strong>${itemName}</strong> on order <strong>${orderRef}</strong>` : `order <strong>${orderRef}</strong>`;
  const refundLine = refundAmount != null
    ? `<p style="margin:0 0 10px;color:#374151">A refund of <strong>£${Number(refundAmount).toFixed(2)}</strong> ${refundImmediate ? 'has been processed and is on its way' : 'has been scheduled and will be on its way'} back to your original payment method${refundImmediate ? '' : ' shortly'}.</p>`
    : refundPending
      ? `<p style="margin:0 0 10px;color:#374151">We're processing your refund and will confirm by email once it's been issued.</p>`
      : '';

  return sendMail({
    to,
    subject: `Order cancelled – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Your order has been cancelled</p>
      <p style="margin:0 0 10px;color:#374151">${what} has been cancelled.</p>
      ${refundLine}
      <p style="margin:10px 0"><a href="/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailCancelHeld({ to, orderRef, itemName, holdHours = 48 }) {
  const what = itemName ? `<strong>${itemName}</strong> on order <strong>${orderRef}</strong>` : `order <strong>${orderRef}</strong>`;

  return sendMail({
    to,
    subject: `Cancellation update – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">We're looking into your cancellation</p>
      <p style="margin:0 0 10px;color:#374151">You asked to cancel ${what}, but our shipping partner wasn't able to stop it in time — it may already be on its way to you.</p>
      <p style="margin:0 0 10px;color:#374151">We're checking with them now and will refund you automatically the moment they confirm the cancellation. If we haven't heard back within <strong>${holdHours} hours</strong>, we'll follow up manually to sort this out — no need to do anything further in the meantime.</p>
      <p style="margin:10px 0"><a href="/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

export function mailCancellationReversed({ to, orderRef, itemName }) {
  const what = itemName ? `<strong>${itemName}</strong> on order <strong>${orderRef}</strong>` : `order <strong>${orderRef}</strong>`;

  return sendMail({
    to,
    subject: `Good news — your order is back on track – ${orderRef}`,
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Your order is back on track</p>
      <p style="margin:0 0 10px;color:#374151">${what} was briefly marked as cancelled, but this has now been reversed — your order is being processed as normal and no refund will be issued for it.</p>
      <p style="margin:0 0 10px;color:#6b7280;font-size:12px">Sorry for any confusion — if you have any questions, just reply to this email or reach out via Ask Seller.</p>
      <p style="margin:10px 0"><a href="/account/orders.html" style="background:#0b6b6a;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px">View My Orders</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · Order ${orderRef}</p>
    </div>`,
  });
}

// Renders a marketing-email template (structured, admin-editable fields —
// see models/emailTemplate.js) into the same visual shell every other
// email here uses. {{name}} in heading/body is substituted with the
// recipient's title-cased name; a blank name falls back to "there".
export function renderMarketingEmail(tpl, { name, ctaColor = '#0b6b6a' } = {}) {
  const displayName = titleCase(name) || 'there';
  const sub = (s) => (s || '').replace(/\{\{name\}\}/g, displayName);
  const bodyParas = sub(tpl.body).split(/\n\s*\n/).map(p =>
    `<p style="margin:0 0 10px;color:#374151">${p}</p>`
  ).join('');
  // A ctaText like "Start Selling — It's Free" gets the part after the dash
  // rendered smaller/lighter, so the button reads as one main label with a
  // secondary note rather than two words of equal visual weight.
  const [ctaMain, ...ctaRest] = (tpl.ctaText || '').split(/\s*—\s*/);
  const ctaSub = ctaRest.join(' — ');
  const ctaLabel = ctaSub
    ? `${ctaMain}<span style="font-size:7px;font-weight:400;opacity:.85"> — ${ctaSub}</span>`
    : ctaMain;
  const cta = tpl.ctaText && tpl.ctaUrl
    ? `<p style="margin:16px 0"><a href="${process.env.FRONTEND_URL || 'https://sell4life.com'}${tpl.ctaUrl}" style="display:inline-block;background:${ctaColor};color:#fff;padding:6px 10px;border-radius:5px;text-decoration:none;font-size:9px;font-weight:600;white-space:nowrap">${ctaLabel}</a></p>`
    : '';

  return `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
    ${logoHeader}
    <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">${sub(tpl.heading)}</p>
    ${bodyParas}
    ${cta}
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
    <p style="font-size:11px;color:#9ca3af">Sell4Life</p>
  </div>`;
}

export async function mailWelcome({ to, name }) {
  const tpl = await getEmailTemplate('welcome');
  return sendMail({
    to,
    subject: tpl.subject,
    html: renderMarketingEmail(tpl, { name, ctaColor: '#0b6b6a' }),
  });
}

export async function mailSellerInvite({ to, name }) {
  const tpl = await getEmailTemplate('seller_invite');
  return sendMail({
    to,
    subject: tpl.subject,
    html: renderMarketingEmail(tpl, { name, ctaColor: '#f28c28' }),
  });
}

const escMail = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Invitation to join the Sell4Life admin team. */
export function mailStaffInvite({ to, inviterName, levelLabel, inviteUrl, expiresHours = 48 }) {
  return sendMail({
    to,
    subject: 'You\'ve been invited to the Sell4Life team',
    html: `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">Join the Sell4Life team</p>
      <p style="margin:0 0 16px;color:#374151">Hi,<br><br>${escMail(inviterName || 'The Sell4Life team')} has invited you to join the Sell4Life admin team with <strong>${escMail(levelLabel)}</strong> access.</p>
      <p style="margin:0 0 16px;color:#374151">Click the button to set up your staff account. You'll choose a password and confirm a few details. This link works once and expires in <strong>${expiresHours} hours</strong>.</p>
      <p style="margin:0 0 20px">
        <a href="${inviteUrl}" style="display:inline-block;background:#0b6b6a;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600">Set up my staff account</a>
      </p>
      <p style="color:#6b7280;font-size:12px">This is a staff account only. Staff can't open a store or sell on Sell4Life. If you weren't expecting this, you can ignore this email.</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">Sell4Life · This link expires in ${expiresHours} hours.</p>
    </div>`,
  });
}

const acctMailWrap = (title, body, footer) => `<div style="font-family:sans-serif;font-size:13px;max-width:560px;margin:0 auto;color:#111827">
      ${logoHeader}
      <p style="font-size:15px;font-weight:700;color:#0b6b6a;margin:0 0 8px">${title}</p>
      ${body}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <p style="font-size:11px;color:#9ca3af">${footer}</p>
    </div>`;
const acctBtn = (href, label, bg = '#0b6b6a') => `<p style="margin:0 0 20px"><a href="${href}" style="display:inline-block;background:${bg};color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600">${label}</a></p>`;

/** Sent to the NEW address: the change only happens when this is clicked. */
export function mailConfirmEmailChange({ to, name, confirmUrl, oldEmail, expiresHours = 24 }) {
  return sendMail({
    to,
    subject: 'Confirm your new Sell4Life email',
    html: acctMailWrap('Confirm your new email address',
      `<p style="margin:0 0 16px;color:#374151">Hi ${escMail(titleCase(name) || 'there')},<br><br>You asked to change the email on your Sell4Life account from <strong>${escMail(oldEmail)}</strong> to this address. Click the button to confirm. Until you do, nothing changes.</p>
      ${acctBtn(confirmUrl, 'Confirm new email')}
      <p style="color:#6b7280;font-size:12px">If you didn't ask for this, ignore this email.</p>`,
      `Sell4Life · This link expires in ${expiresHours} hours.`),
  });
}

/** Sent to the OLD address when a change is requested, and again when it happens. */
export function mailEmailChangeAlert({ to, name, newEmail, undoUrl, stage = 'requested' }) {
  const changed = stage === 'changed';
  return sendMail({
    to,
    subject: changed ? 'Your Sell4Life email was changed' : 'Someone asked to change your Sell4Life email',
    html: acctMailWrap(changed ? 'Your email was changed' : 'Email change requested',
      `<p style="margin:0 0 16px;color:#374151">Hi ${escMail(titleCase(name) || 'there')},<br><br>${changed
        ? `The email on your Sell4Life account was changed to <strong>${escMail(newEmail)}</strong>. You'll no longer get account emails at this address.`
        : `Someone signed in to your Sell4Life account asked to change its email to <strong>${escMail(newEmail)}</strong>. It changes only if that address confirms.`}</p>
      <p style="margin:0 0 16px;color:#374151"><strong>Was this you?</strong> Then you don't need to do anything.</p>
      <p style="margin:0 0 12px;color:#374151"><strong>Not you?</strong> Click below. We'll keep (or put back) this email, sign out every device and let you choose a new password.</p>
      ${acctBtn(undoUrl, "This wasn't me: secure my account", '#b91c1c')}`,
      'Sell4Life · This link works for 7 days.'),
  });
}

/** Sent to the account email after the password is changed in Account Settings. */
export function mailPasswordChanged({ to, name, resetUrl }) {
  return sendMail({
    to,
    subject: 'Your Sell4Life password was changed',
    html: acctMailWrap('Your password was changed',
      `<p style="margin:0 0 16px;color:#374151">Hi ${escMail(titleCase(name) || 'there')},<br><br>The password for your Sell4Life account was just changed, and every other device was signed out.</p>
      <p style="margin:0 0 12px;color:#374151"><strong>Not you?</strong> Reset your password now. That signs out whoever changed it.</p>
      ${acctBtn(resetUrl, 'Reset my password', '#b91c1c')}
      <p style="color:#6b7280;font-size:12px">If it was you, you can ignore this email.</p>`,
      'Sell4Life · Account security notice'),
  });
}
