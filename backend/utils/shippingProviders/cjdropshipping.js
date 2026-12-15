// ======================================================
// CJDROPSHIPPING SHIPPING COST PROVIDER
// First concrete implementation of ShippingCostProvider.
// All CJ-specific logic stays in this file — the shared
// markup engine and registry never import CJ internals.
// ======================================================

import { registerProvider, getCached, setCached, cacheKey } from './registry.js';
import { getRates } from '../exchangeRates.js';

const CJ_BASE        = 'https://developers.cjdropshipping.com/api2.0/v1';
const CJ_AUTH_URL    = `${CJ_BASE}/authentication/getAccessToken`;
const CJ_FREIGHT_URL = `${CJ_BASE}/logistic/freightCalculate`;

// CJ rate limit: 1 request/second max. Default 1100ms gives a small buffer.
const RATE_LIMIT_MS = Number(process.env.CJ_RATE_LIMIT_MS) || 1100;
let _lastCall = 0;

// Per-vendor access token cache, keyed by CJ account email (CJ tokens last
// ~15 days). MUST be keyed per-vendor — a single shared token would route
// every vendor's shipping quotes and CJ auto-orders through whichever
// vendor's credentials happened to authenticate first.
const _tokenCache = new Map(); // email -> { accessToken, expireAt }

async function getAccessToken(email, apiKey) {
  const cached = _tokenCache.get(email);
  if (cached && Date.now() < cached.expireAt) return cached.accessToken;

  const resp = await fetch(CJ_AUTH_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ email, password: apiKey }),
  });
  if (!resp.ok) {
    console.warn('[cjdropshipping] auth HTTP %s', resp.status);
    return null;
  }
  const data = await resp.json();
  if (data?.code !== 200 || !data?.data?.accessToken) {
    console.warn('[cjdropshipping] auth failed: code=%s msg=%s', data?.code, data?.message);
    return null;
  }
  const accessToken = data.data.accessToken;
  const expiry = data.data.accessTokenExpiryDate
    ? new Date(data.data.accessTokenExpiryDate).getTime()
    : Date.now() + 14 * 24 * 60 * 60 * 1000;
  const expireAt = expiry - 5 * 60 * 1000; // 5-min buffer before true expiry
  _tokenCache.set(email, { accessToken, expireAt });
  console.log('[cjdropshipping] access token obtained for %s, valid until ~%s', email, new Date(expireAt).toISOString());
  return accessToken;
}

// Clears a single vendor's cached token (e.g. after a 401) without
// affecting any other vendor's cache entry.
function invalidateToken(credential) {
  try {
    const creds = JSON.parse(credential);
    if (creds?.email) _tokenCache.delete(creds.email);
  } catch (_) { /* raw legacy token — nothing cached under an email to clear */ }
}

async function throttledPost(url, token, body, extraHeaders = {}) {
  const gap = _lastCall + RATE_LIMIT_MS - Date.now();
  if (gap > 0) await new Promise(r => setTimeout(r, gap));
  _lastCall = Date.now();

  return fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'CJ-Access-Token': token, ...extraHeaders },
    body:    JSON.stringify(body),
  });
}

async function throttledFetch(token, body) {
  return throttledPost(CJ_FREIGHT_URL, token, body);
}

async function rateLimitWait() {
  const gap = _lastCall + RATE_LIMIT_MS - Date.now();
  if (gap > 0) await new Promise(r => setTimeout(r, gap));
  _lastCall = Date.now();
}

const cjProvider = {
  providerName: 'cjdropshipping',
  displayName:  'CJdropshipping',

  // Fields shown in Store Settings → Connect Supplier
  credentialSchema: [
    { key: 'email',  label: 'CJ Account Email', type: 'email',    placeholder: 'your-cj-account@email.com' },
    { key: 'apiKey', label: 'CJ API Key',        type: 'password', placeholder: 'API key from CJ Developer Center' },
  ],

  isConfigured(vendor) {
    return !!(vendor.supplierCredentials?.cjdropshipping);
  },

  // credential: decrypted string — either JSON { email, apiKey } or raw access token (legacy)
  // startCountryCode defaults to 'CN' for full backward compatibility with
  // every existing caller — pass it explicitly to quote from wherever the
  // item is actually stocked (see candidateOrigins() below).
  // Returns: { cost, currency, etaDays, raw } | null
  async getShippingCost(input, credential) {
    const { supplierVariantRef, destinationCountry = 'GB', quantity = 1, startCountryCode = 'CN', noCache = false } = input;
    if (!supplierVariantRef || !credential) {
      console.warn('[cjdropshipping] skipped — supplierVariantRef=%s hasCredential=%s', supplierVariantRef, !!credential);
      return null;
    }

    // Resolve access token — support both { email, apiKey } JSON and raw token string
    let accessToken = credential;
    try {
      const creds = JSON.parse(credential);
      if (creds?.email && creds?.apiKey) {
        accessToken = await getAccessToken(creds.email, creds.apiKey);
        if (!accessToken) {
          console.warn('[cjdropshipping] could not obtain access token from credentials');
          return null;
        }
      }
    } catch (_) {
      // Not JSON — use as raw access token (legacy single-token format)
    }

    // Origin is part of the cache key — the same vid quoted from CN vs. GB
    // is a genuinely different freight lookup, not a cache hit/miss of the
    // same thing.
    const key    = cacheKey('cjdropshipping', supplierVariantRef, destinationCountry, startCountryCode);
    const cached = noCache ? undefined : getCached(key);
    if (cached !== undefined) return cached; // null = already tried + failed

    try {
      const resp = await throttledFetch(accessToken, {
        startCountryCode,
        endCountryCode:   destinationCountry,
        products:         [{ vid: supplierVariantRef, quantity }],
      });

      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        console.warn('[cjdropshipping] HTTP %s for vid=%s: code=%s msg=%s',
          resp.status, supplierVariantRef, errBody?.code, errBody?.message);
        // 401 = token expired — clear this vendor's cached token so the next call re-fetches
        if (resp.status === 401) invalidateToken(credential);
        return null;
      }

      const data    = await resp.json();
      const options = data?.data;

      if (!Array.isArray(options) || !options.length) {
        console.warn('[cjdropshipping] no freight options for vid=%s dest=%s code=%s msg=%s',
          supplierVariantRef, destinationCountry, data?.code, data?.message);
        setCached(key, null);
        return null;
      }

      // Default: cheapest available option
      const cheapest = options.reduce((a, b) =>
        (a.logisticPrice ?? Infinity) <= (b.logisticPrice ?? Infinity) ? a : b
      );

      const result = {
        cost:     cheapest.logisticPrice,
        currency: 'USD', // CJ always returns USD
        etaDays:  cheapest.logisticAging ?? null,
        raw:      cheapest,
      };

      setCached(key, result);
      return result;
    } catch (err) {
      // Network / parse error — don't cache, allow retry on next request
      console.error('[cjdropshipping] freight lookup failed:', err.message);
      return null;
    }
  },

  // Auto-creates the matching order on CJ's side when a buyer pays — unpaid
  // (payType "3"), so the vendor just has to go pay for it in the CJ
  // dashboard instead of re-entering it by hand.
  // input: { orderNumber, vid, quantity, destinationCountry, startCountryCode, address: { name, phone, address1, address2, city, county, postcode } }
  // startCountryCode should be the product's shippingOriginCountry (defaults
  // to 'CN') so the shipment actually booked matches whatever origin the
  // buyer was quoted at checkout, rather than always defaulting to China.
  // Returns: { orderId, orderNumber, status } | { error }
  async createOrder(input, credential) {
    const { orderNumber, vid, quantity = 1, destinationCountry = 'GB', startCountryCode = 'CN', address } = input;
    if (!orderNumber || !vid || !address) return { error: 'Missing orderNumber, vid, or address' };

    const accessToken = await resolveToken(credential);
    if (!accessToken) return { error: 'Could not obtain CJ access token' };

    // Need a valid logisticName for this destination — reuse the same
    // cheapest-option lookup used for the shipping quote.
    let logisticName;
    try {
      const freightResp = await throttledFetch(accessToken, {
        startCountryCode,
        endCountryCode:   destinationCountry,
        products:         [{ vid, quantity }],
      });
      const freightData = await freightResp.json().catch(() => ({}));
      const options = freightData?.data;
      if (Array.isArray(options) && options.length) {
        const cheapest = options.reduce((a, b) =>
          (a.logisticPrice ?? Infinity) <= (b.logisticPrice ?? Infinity) ? a : b
        );
        logisticName = cheapest.logisticName;
      }
    } catch (err) {
      console.warn('[cjdropshipping] logistics lookup for order failed:', err.message);
    }
    if (!logisticName) return { error: 'No shipping option available for this destination' };

    const body = {
      orderNumber,
      payType: '3', // create only — no payment initiated, paid manually in CJ dashboard
      platform: 'Api',
      fromCountryCode: startCountryCode,
      logisticName,
      shippingCountryCode: destinationCountry,
      shippingCountry:     address.country || 'United Kingdom',
      shippingProvince:    address.county || address.city || '',
      shippingCity:        address.city || '',
      shippingCustomerName: address.name || '',
      shippingAddress:      address.address1 || '',
      shippingAddress2:     address.address2 || '',
      shippingPhone:        address.phone || '',
      shippingZip:          address.postcode || '',
      products: [{ vid, quantity }],
    };

    try {
      const resp = await throttledPost(
        `${CJ_BASE}/shopping/order/createOrderV2`,
        accessToken,
        body,
        { platformToken: accessToken }
      );
      const data = await resp.json().catch(() => ({}));

      if (!resp.ok || data?.code !== 200 || !data?.data) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ order creation failed (HTTP ${resp.status})` };
      }

      return {
        orderId:     data.data.orderId,
        orderNumber: data.data.orderNumber,
        status:      data.data.orderStatus || 'CREATED',
      };
    } catch (err) {
      console.error('[cjdropshipping] createOrder failed:', err.message);
      return { error: err.message };
    }
  },

  // Deletes an order we auto-created via createOrder() (payType '3',
  // unpaid) — CJ only allows this while the order is still CREATED or
  // IN_CART; once the vendor pays for it in their CJ dashboard, this will
  // correctly fail, matching reality (nothing to auto-cancel any more).
  // Returns: { success: true } | { error }
  async cancelOrder(cjOrderId, credential) {
    if (!cjOrderId) return { error: 'Missing cjOrderId' };
    const accessToken = await resolveToken(credential);
    if (!accessToken) return { error: 'Could not obtain CJ access token' };

    const gap = _lastCall + RATE_LIMIT_MS - Date.now();
    if (gap > 0) await new Promise(r => setTimeout(r, gap));
    _lastCall = Date.now();

    try {
      const resp = await fetch(
        `${CJ_BASE}/shopping/order/deleteOrder?orderId=${encodeURIComponent(cjOrderId)}`,
        { method: 'DELETE', headers: { 'CJ-Access-Token': accessToken } }
      );
      const data = await resp.json().catch(() => ({}));

      if (!resp.ok || data?.code !== 200) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ delete failed (HTTP ${resp.status}, code ${data?.code})` };
      }
      return { success: true };
    } catch (err) {
      console.error('[cjdropshipping] cancelOrder failed:', err.message);
      return { error: err.message };
    }
  },

  // Opens a CJ dispute (their only API for a post-delivery return/refund —
  // there is no plain "create return" endpoint) against the matching CJ
  // order, requesting a refund. CJ's docs say disputes can only be opened
  // via this API for orders that were themselves created via the API,
  // which is always true here since every cjOrderId comes from createOrder()
  // above. CJ reviews and decides the outcome manually on their side — this
  // only ever auto-opens the case, it can't auto-complete a refund.
  //
  // input: { cjOrderId, cjVid, quantity, gbpPrice, reasonCategory, reasonText,
  //   businessDisputeId } — cjVid is the same CJ variant id already used to
  //   place the order (Product.variants[].cjVid), used here to find which of
  //   the order's CJ line items this return actually corresponds to.
  //   businessDisputeId must be unique and is the ONLY handle we're ever
  //   given back for this case — CJ's create response is just success:true,
  //   no dispute id — so the caller should generate and store it before
  //   calling this.
  // Returns: { success: true } | { error }
  async createReturnDispute(input, credential) {
    const { cjOrderId, cjVid, quantity = 1, gbpPrice = 0, reasonCategory, reasonText, businessDisputeId } = input;
    if (!cjOrderId || !businessDisputeId) return { error: 'Missing cjOrderId or businessDisputeId' };

    const accessToken = await resolveToken(credential);
    if (!accessToken) return { error: 'Could not obtain CJ access token' };

    // 1. Find which CJ line item this is — same "only guess when there's
    // genuinely no other choice" caution as the vid fallback in
    // createOrder()/the CJ auto-order creation in stripeWebhook.js.
    let lineItemId;
    try {
      await rateLimitWait();
      const resp = await fetch(
        `${CJ_BASE}/disputes/disputeProducts?orderId=${encodeURIComponent(cjOrderId)}`,
        { headers: { 'CJ-Access-Token': accessToken } }
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.code !== 200) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ disputeProducts failed (HTTP ${resp.status})` };
      }
      const products = data?.data?.productInfoList || [];
      const eligible = products.filter(p => p.canChoose);
      const matched = cjVid ? eligible.find(p => String(p.cjVariantId) === String(cjVid)) : null;
      const chosen = matched || (eligible.length === 1 ? eligible[0] : null);
      if (!chosen) return { error: 'Could not match this item to a CJ line item eligible for dispute' };
      lineItemId = chosen.lineItemId;
    } catch (err) {
      return { error: err.message };
    }

    // CJ's price field is always USD regardless of what the buyer actually
    // paid in — this is reporting cost/value to the supplier, so it uses
    // the raw mid-market rate, never the buyer-facing marked-up display rate.
    let usdPrice = Number(gbpPrice) || 0;
    try {
      const rates = await getRates();
      if (rates?.USD) usdPrice = Math.round(Number(gbpPrice) * rates.USD * 100) / 100;
    } catch (_) { /* fall back to the raw GBP figure rather than block the dispute */ }

    // 2. Confirm eligibility and get the real reason list — CJ returns this
    // dynamically per order/line item, it's never a fixed global enum we
    // could hardcode.
    let disputeReasonId;
    try {
      const resp = await throttledPost(`${CJ_BASE}/disputes/disputeConfirmInfo`, accessToken, {
        orderId: cjOrderId,
        productInfoList: [{ lineItemId, quantity, price: usdPrice }],
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.code !== 200) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ disputeConfirmInfo failed (HTTP ${resp.status})` };
      }
      const reasons = data?.data?.disputeReasonList || [];
      if (!reasons.length) return { error: 'CJ returned no valid dispute reasons for this order' };

      // Keyword-match our own return-reason category onto CJ's own
      // wording — falls back to the first offered reason rather than
      // failing outright: the case still needs opening either way, a
      // close-enough reason beats no dispute at all.
      const pattern = reasonCategory === 'faulty_damaged_wrong_misdescribed'
        ? /damag|defect|wrong|not as described|faulty|quality/i
        : /change|no longer|mind|unwanted|don'?t like/i;
      const best = reasons.find(r => pattern.test(r.reasonName || '')) || reasons[0];
      disputeReasonId = best.disputeReasonId;
    } catch (err) {
      return { error: err.message };
    }

    // 3. Actually open the case. expectType 1 = Refund (never 2/Reissue — a
    // return is going back, not being replaced). refundType 1 = balance,
    // credited to the vendor's own CJ account — CJ's docs don't explain
    // what refundType 2/"platform" means, and the vendor's CJ account is
    // who's genuinely out the money here.
    try {
      const resp = await throttledPost(`${CJ_BASE}/disputes/create`, accessToken, {
        businessDisputeId,
        orderId: cjOrderId,
        disputeReasonId,
        expectType: 1,
        refundType: 1,
        messageText: String(reasonText || 'Buyer-requested return, approved by seller').slice(0, 500),
        productInfoList: [{ lineItemId, quantity, price: usdPrice }],
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.code !== 200 || data?.data !== true) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ dispute creation failed (HTTP ${resp.status})` };
      }
      // lineItemId returned so the caller can store it — it's the only
      // handle the status-sync worker has to match this case back to this
      // exact item later, since CJ never echoes businessDisputeId anywhere.
      return { success: true, lineItemId };
    } catch (err) {
      console.error('[cjdropshipping] createReturnDispute failed:', err.message);
      return { error: err.message };
    }
  },

  // Lists CJ's dispute case(s) for a given CJ order — used by
  // jobs/cjDisputeStatusSyncWorker.js to check whether a case opened via
  // createReturnDispute() above has been resolved yet. Queried one orderId
  // at a time (not globally/by date range) for the same reason
  // getOrderStatusBatch below does: this worker only ever needs to re-check
  // orders it already knows about.
  // Returns: { list: [...] } | { error }
  async getDisputeListForOrder(cjOrderId, credential) {
    if (!cjOrderId) return { error: 'Missing cjOrderId' };
    const accessToken = await resolveToken(credential);
    if (!accessToken) return { error: 'Could not obtain CJ access token' };

    try {
      await rateLimitWait();
      const resp = await fetch(
        `${CJ_BASE}/disputes/getDisputeList?${new URLSearchParams({ orderId: cjOrderId, pageNum: 1, pageSize: 50 })}`,
        { headers: { 'CJ-Access-Token': accessToken } }
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.code !== 200) {
        if (resp.status === 401) invalidateToken(credential);
        return { error: data?.message || `CJ getDisputeList failed (HTTP ${resp.status})` };
      }
      return { list: data?.data?.list || [] };
    } catch (err) {
      console.error('[cjdropshipping] getDisputeListForOrder failed:', err.message);
      return { error: err.message };
    }
  },
};

registerProvider(cjProvider);
export default cjProvider;

// ── Order status/tracking lookup, batched ─────────────
// Refreshes real shipment status for orders already created via createOrder()
// above — that function only ever captures a one-time snapshot at creation,
// it never gets updated on its own. Batches up to 100 orders per call (CJ's
// documented max for this endpoint) so a worker checking many orders doesn't
// burn through the 1 req/sec rate limit one order at a time.
// cjOrderIds: array of CJ orderId strings (not our own order/item ids).
// Returns: { results: [{ orderId, orderStatus, trackNumber, trackingProvider,
// trackingUrl }], warnings: [string] } | { error }
// warnings surfaces per-chunk failures (bad HTTP status, CJ error code, network
// error) that would otherwise be silently dropped — a caller that only looks
// at `results` being empty can't tell "nothing to report" apart from "CJ's
// call failed", which is exactly what let this worker look like it was
// running clean while every request against real CJ orders was failing.
export async function getOrderStatusBatch(cjOrderIds, credential) {
  if (!Array.isArray(cjOrderIds) || !cjOrderIds.length) return { results: [], warnings: [] };

  const accessToken = await resolveToken(credential);
  if (!accessToken) return { error: 'Could not obtain CJ access token' };

  // Chunk to CJ's documented 100-per-call max.
  const chunks = [];
  for (let i = 0; i < cjOrderIds.length; i += 100) chunks.push(cjOrderIds.slice(i, i + 100));

  const results = [];
  const warnings = [];
  for (const chunk of chunks) {
    try {
      const resp = await throttledPost(
        `${CJ_BASE}/shopping/order/getOrderDetailBatch`,
        accessToken,
        { orderIds: chunk }
      );
      const data = await resp.json().catch(() => ({}));

      if (!resp.ok || data?.code !== 200) {
        if (resp.status === 401) invalidateToken(credential);
        const msg = `HTTP ${resp.status} code=${data?.code} msg=${data?.message}`;
        console.warn('[cjdropshipping] getOrderStatusBatch', msg);
        warnings.push(msg);
        continue; // skip this chunk, still return whatever other chunks succeeded
      }

      const list = Array.isArray(data?.data) ? data.data : [];
      for (const o of list) {
        results.push({
          orderId:          o.orderId,
          orderStatus:      o.orderStatus || '',
          trackNumber:      o.trackNumber || '',
          // CJ's own trackingProvider field is unreliable (often empty even
          // when a real carrier is assigned) — logisticName is what's
          // actually populated in practice, so prefer it.
          trackingProvider: o.trackingProvider || o.logisticName || '',
          trackingUrl:      o.trackingUrl || '',
        });
      }
    } catch (err) {
      console.error('[cjdropshipping] getOrderStatusBatch failed:', err.message);
      warnings.push('Network error: ' + err.message);
      // Continue with remaining chunks rather than losing the whole batch
      // over one network blip.
    }
  }
  return { results, warnings };
}

// ── Diagnostic: same freight call as getShippingCost, but surfaces CJ's
//    raw code/message instead of collapsing every failure mode to null.
//    Bypasses the cache deliberately — used to investigate why a product
//    is coming back with no freight options, not for production traffic.
export async function getShippingCostDiagnostic(input, credential) {
  const { supplierVariantRef, destinationCountry = 'GB', quantity = 1, startCountryCode = 'CN' } = input;
  let accessToken = credential;
  try {
    const creds = JSON.parse(credential);
    if (creds?.email && creds?.apiKey) {
      accessToken = await getAccessToken(creds.email, creds.apiKey);
      if (!accessToken) return { ok: false, reason: 'auth-failed' };
    }
  } catch (_) { /* raw legacy token */ }

  const resp = await throttledFetch(accessToken, {
    startCountryCode,
    endCountryCode:   destinationCountry,
    products:         [{ vid: supplierVariantRef, quantity }],
  });
  const body = await resp.json().catch(() => ({}));
  const options = Array.isArray(body?.data) ? body.data : [];
  return {
    ok: resp.ok,
    httpStatus: resp.status,
    code: body?.code,
    message: body?.message,
    optionsCount: options.length,
    // Full list, not just the cheapest getShippingCost() would pick — lets
    // a real discrepancy against CJ's own storefront page (which sometimes
    // shows a promotional/free method this general freight-calculate API
    // doesn't expose at all) be confirmed instead of guessed at.
    options: options.map(o => ({
      name: o.logisticName,
      price: o.logisticPrice,
      etaDays: o.logisticAging,
    })),
  };
}

// ── Up to 2 non-China countries with real stock (de-duped), followed by
//    'CN' as a guaranteed last resort — so a CN-only product's shipping
//    behaves exactly as before this existed. Ordered non-CN-first because
//    a local warehouse is normally both cheaper and faster than a
//    China->GB freight quote. `inventories` comes from a variant returned
//    by getProductImages() (result.cjVariants[i].inventories).
export function candidateOrigins(inventories) {
  const stocked = (inventories || [])
    .filter(inv => inv.countryCode && inv.totalInventory > 0)
    .map(inv => inv.countryCode);
  const nonCn = [...new Set(stocked.filter(c => c !== 'CN'))];
  return [...nonCn.slice(0, 2), 'CN'];
}

// ── Test whether a credential currently authenticates ─
// getShippingCost() collapses "auth failed" and "genuinely no freight
// options" into the same `null` return, which makes a bulk sweep unable
// to tell a broken credential from 18 products that all lost their UK
// route simultaneously — this lets a caller check auth in isolation first.
export async function testCredentialAuth(credential) {
  try {
    const creds = JSON.parse(credential);
    if (creds?.email && creds?.apiKey) {
      const token = await getAccessToken(creds.email, creds.apiKey);
      return { ok: !!token };
    }
  } catch (_) {
    // Not JSON — raw legacy token, nothing to authenticate ahead of time.
  }
  return { ok: !!credential };
}

// ── Resolve credential string → access token ──────────
async function resolveToken(credential) {
  try {
    const creds = JSON.parse(credential);
    if (creds?.email && creds?.apiKey) return getAccessToken(creds.email, creds.apiKey);
  } catch (_) {}
  return credential; // raw token (legacy)
}

// ── Temporary diagnostic — inspect CJ's raw /product/list + /product/detail
// response shape for a given SKU, to see whether variantList actually comes
// back with data (as opposed to the extracted/normalised shape everything
// else in this file works with). Not part of the normal sync path.
export async function debugCjVariantData(productSku, credential) {
  const token = await resolveToken(credential);
  if (!token) return { error: 'Could not obtain CJ access token' };

  const listResp = await fetch(`${CJ_BASE}/product/list?${new URLSearchParams({ pageNum: 1, pageSize: 5, productSku })}`, {
    headers: { 'CJ-Access-Token': token },
  });
  const listData = listResp.ok ? await listResp.json() : null;
  const first = listData?.data?.list?.[0];

  const out = {
    listCode: listData?.code,
    listTotal: listData?.data?.total,
    listFirstPid: first?.pid ?? null,
    listFirstName: first?.productNameEn ?? null,
    listFirstHasVariantList: Array.isArray(first?.variantList),
    listFirstVariantListLen: first?.variantList?.length ?? null,
  };

  if (first?.pid) {
    const detailResp = await fetch(`${CJ_BASE}/product/detail?pid=${encodeURIComponent(first.pid)}`, {
      headers: { 'CJ-Access-Token': token },
    });
    const detailData = detailResp.ok ? await detailResp.json() : null;
    out.detailCode = detailData?.code;
    out.detailKeys = detailData?.data ? Object.keys(detailData.data) : null;
    out.detailHasVariantList = Array.isArray(detailData?.data?.variantList);
    out.detailVariantListLen = detailData?.data?.variantList?.length ?? null;
    out.detailVariantListSample = (detailData?.data?.variantList || []).slice(0, 3);
  }

  return out;
}

// ── Parse a CJ field that might be a JSON-serialised array or plain string ──
function parseCjField(val) {
  if (!val) return null;
  if (Array.isArray(val)) return val; // already parsed by JSON.parse upstream
  if (typeof val === 'string') {
    const t = val.trim();
    if (t.startsWith('[') || t.startsWith('{')) {
      try { return JSON.parse(t); } catch (_) {}
    }
    if (t.startsWith('http')) return [t];
  }
  return null;
}

// ── Extract image URLs from a CJ product object ───────
function extractImages(productData) {
  if (!productData) return null;

  // Primary: productImageSet — may be an array of objects OR a JSON-serialised array string
  const rawSet = productData.productImageSet;
  const set = parseCjField(rawSet);
  if (Array.isArray(set) && set.length) {
    const imgs = [...new Set(set.map(img =>
      typeof img === 'string' ? img : (img.imageUrl || img.imageThumbnail || img.url)
    ).filter(Boolean))];
    if (imgs.length) return imgs;
  }

  // Other possible array field names (same parse treatment)
  for (const key of ['imageList', 'images', 'gallery', 'productImages', 'imageUrlList']) {
    const parsed = parseCjField(productData[key]);
    if (Array.isArray(parsed) && parsed.length) {
      const imgs = [...new Set(parsed.map(img => typeof img === 'string' ? img : (img.imageUrl || img.url || img.src)).filter(Boolean))];
      if (imgs.length) return imgs;
    }
  }

  // productImage may itself be a JSON-serialised array — parse it first
  const mainImgs = parseCjField(productData.productImage);

  // Variant images first, then productImage(s) at the end
  const variants = productData.variantList ?? productData.variants;
  if (Array.isArray(variants) && variants.length) {
    const varImgs = variants.map(v => v.variantImage || v.image || v.imageUrl).filter(Boolean);
    const extra   = Array.isArray(mainImgs) ? mainImgs : (mainImgs ?? []);
    const all     = [...new Set([...varImgs, ...extra].filter(Boolean))];
    if (all.length) return all;
  }

  // Fallback: parsed productImage URLs
  if (Array.isArray(mainImgs) && mainImgs.length) return mainImgs;
  return null;
}

// ── Fetch full product image set from CJ ─────────────
// Strategy: pidOverride (vendor-pasted CJ URL — exact, no search) →
// productSku list search → product/detail for gallery → variantList fallback.
// Retries automatically on 429 (rate limit) and 5xx transient errors.
export async function getProductImages(vid, productName, credential, pidOverride = null) {
  const token = await resolveToken(credential);
  if (!token) return { error: 'Could not obtain CJ access token — check credentials in Store Settings' };

  const delay = ms => new Promise(r => setTimeout(r, ms));

  // Fetch with retry on 429 / 5xx (exponential back-off). Shares the same
  // process-wide _lastCall gate as the freight endpoint (RATE_LIMIT_MS
  // apart) — CJ's real rate limit applies across ALL its endpoints, not
  // just freightCalculate, and a single product's own search+detail+
  // video chain firing 3-5 requests within milliseconds of each other
  // was tripping it even when different *products* were paced apart.
  // That's why isolated single-product calls always succeeded (the gate
  // had fully drained) while the same calls inside any bulk run — even
  // one with inter-product pacing — failed almost universally.
  async function cjFetch(url, opts = {}, maxRetries = 2) {
    const headers = { 'CJ-Access-Token': token, ...opts.headers };
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) await delay(1200 * attempt); // 1.2 s, 2.4 s
      const gap = _lastCall + RATE_LIMIT_MS - Date.now();
      if (gap > 0) await delay(gap);
      _lastCall = Date.now();
      try {
        const resp = await fetch(url, { ...opts, headers });
        if ((resp.status === 429 || resp.status >= 500) && attempt < maxRetries) continue;
        return resp;
      } catch (err) {
        if (attempt === maxRetries) throw err;
      }
    }
  }

  let lastListSearchDebug = null;
  async function listSearch(params) {
    const resp = await cjFetch(`${CJ_BASE}/product/list?${new URLSearchParams({ pageNum: 1, pageSize: 5, ...params })}`);
    const data = resp?.ok ? await resp.json() : null;
    lastListSearchDebug = { params, httpOk: !!resp?.ok, httpStatus: resp?.status ?? null, code: data?.code ?? null, message: data?.message ?? null, total: data?.data?.total ?? null };
    return { code: data?.code, total: data?.data?.total, first: data?.data?.list?.[0] };
  }

  // Extract video URLs from a CJ product object
  function extractVideos(productData) {
    if (!productData) return [];
    const raw = productData.productVideo ?? productData.video ?? productData.videoUrl;
    const parsed = parseCjField(raw);
    if (Array.isArray(parsed)) return parsed.filter(v => typeof v === 'string' && v.startsWith('http'));
    if (typeof raw === 'string' && raw.startsWith('http')) return [raw];
    return [];
  }

  // Extract CJ variant data for syncing stock/image/price back to our DB.
  // Store both vid (CJ internal ID) and variantSku (the human SKU like CJNS...)
  // so the route can match against whichever one our DB variant.sku holds.
  // sellPriceUsd is CJ's price to us (our cost) — always USD, per CJ's docs.
  function extractCjVariants(productData) {
    if (!productData) return [];
    const list = productData.variantList ?? productData.variants ?? [];
    return list.map(v => ({
      vid:         String(v.vid        ?? ''),
      variantSku:  String(v.variantSku ?? v.vid ?? ''),
      image:       v.variantImage ?? v.image ?? '',
      sellPriceUsd: Number.isFinite(Number(v.variantSellPrice)) ? Number(v.variantSellPrice) : null,
      // Per-country stock, e.g. [{countryCode:'US', totalInventory:40}, ...] —
      // used to prefer quoting/booking shipping from a warehouse the item is
      // actually stocked in over always assuming China. Not every CJ product
      // has this array populated; treat a missing/empty one as "unknown,
      // assume China" (candidateOrigins() below already does this).
      inventories: Array.isArray(v.inventories)
        ? v.inventories.map(inv => ({
            countryCode:    String(inv.countryCode ?? '').toUpperCase(),
            totalInventory: Number(inv.totalInventory) || 0,
          }))
        : [],
    })).filter(v => v.vid || v.variantSku);
  }

  // Videos live behind a dedicated endpoint (POST /product/queryVideosByProductId) —
  // the productVideo field on /product/detail is empty unless requested separately.
  // Response uses code:0 + success:true (unlike the other endpoints' code:200).
  let lastVideoApiDebug = null;
  async function fetchVideosByPid(pid) {
    try {
      await delay(200);
      const resp = await cjFetch(`${CJ_BASE}/product/queryVideosByProductId`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Referer': 'https://developers.cjdropshipping.com' },
        body:    JSON.stringify({ productId: pid }),
      });
      const data = resp?.ok ? await resp.json() : null;
      lastVideoApiDebug = { httpOk: !!resp?.ok, httpStatus: resp?.status ?? null, code: data?.code ?? null, message: data?.message ?? null, dataLen: Array.isArray(data?.data) ? data.data.length : null };
      if (!data || (data.code !== 0 && data.code !== 200) || !Array.isArray(data.data)) return [];
      return data.data
        .map(v => v.videoUrl)
        .filter(u => typeof u === 'string' && u.startsWith('http'));
    } catch (err) {
      lastVideoApiDebug = { error: err.message };
      return [];
    }
  }

  // Fetch full product media (images + videos + variant data) from the detail endpoint.
  // Falls back to /product/query if /product/detail fails.
  let lastDetailApiDebug = null;
  async function detailMedia(pid, opts = {}) {
    const { retries = 2, endpoints = ['detail', 'query'] } = opts;
    const urlMap = {
      detail: `${CJ_BASE}/product/detail?pid=${encodeURIComponent(pid)}`,
      query:  `${CJ_BASE}/product/query?pid=${encodeURIComponent(pid)}`,
    };
    for (const key of endpoints) {
      const url = urlMap[key];
      await delay(200);
      const resp = await cjFetch(url, {}, retries);
      const data = resp?.ok ? await resp.json() : null;
      lastDetailApiDebug = { endpoint: key, httpStatus: resp?.status ?? null, code: data?.code ?? null, hasData: !!data?.data };
      if (data?.code !== 200 || !data?.data) continue;
      const imgs = extractImages(data.data);
      if (imgs?.length) {
        const productUrl = data.data.productUrl
          || (pid ? `https://app.cjdropshipping.com/product-detail.html?id=${pid}` : '');
        const apiVideos = await fetchVideosByPid(pid);
        return {
          images:       imgs,
          videos:       [...new Set([...apiVideos, ...extractVideos(data.data)])],
          cjVariants:   extractCjVariants(data.data),
          supplier:     'CJdropshipping',
          supplierUrl:  productUrl,
          // CJ's own category path, e.g. "Home & Garden / Home Storage /
          // Home Office Storage" — CJ's taxonomy, not ours; the caller maps
          // it onto our own categories.
          cjCategoryName: data.data.categoryName || null,
          videoApiDebug: lastVideoApiDebug,
        };
      }
    }
    return null;
  }

  // Word-overlap confidence between two product names.
  // threshold: fraction of our significant words that must appear in foundName.
  // productSku validation uses 0.7 (strict); name-search fallback uses 0.4 (lenient).
  function nameConfident(foundName, ourName, threshold = 0.4) {
    if (!ourName || !foundName) return false;
    const ourWords = ourName.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    if (!ourWords.length) return false;
    const overlap  = ourWords.filter(w => foundName.toLowerCase().includes(w)).length;
    return overlap >= Math.max(1, Math.round(ourWords.length * threshold));
  }

  // Try list search with the given params; if found, attempt detail then fall back
  // to whatever images the list result already carries (variantList etc.)
  // For productSku searches, validates the result is the right product via:
  //   1. variant vid match (if variantList is present)
  //   2. product name overlap (fallback when variantList is empty)
  async function searchAndExtract(params) {
    const r = await listSearch(params);
    if (!r.first) return null;

    if (params.productSku) {
      const needle   = params.productSku.toLowerCase();
      const variants = r.first.variantList ?? [];
      let confirmed  = false;
      let earlyMedia = null;

      if (variants.length > 0) {
        confirmed = variants.some(v => {
          const vVid = (v.vid ?? v.variantSku ?? '').toLowerCase();
          return vVid && (vVid === needle || vVid.startsWith(needle) || needle.startsWith(vVid));
        });
      } else if (r.first.pid) {
        // List search returned no variants — CJ often omits them in list mode.
        // Fetch the detail endpoint which includes the full variantList for validation.
        await delay(200);
        const dm = await detailMedia(r.first.pid);
        if (dm?.cjVariants?.length) {
          confirmed = dm.cjVariants.some(cv => {
            const vVid = (cv.variantSku ?? cv.vid ?? '').toLowerCase();
            return vVid && (vVid === needle || vVid.startsWith(needle) || needle.startsWith(vVid));
          });
          if (confirmed) earlyMedia = dm;
        }
      }

      // Still unconfirmed — fall back to name similarity at 0.5
      if (!confirmed) {
        confirmed = nameConfident(r.first.productNameEn, productName, 0.5);
      }

      if (!confirmed) return null;
      if (earlyMedia) return earlyMedia;
    }

    if (r.first.pid) {
      const media = await detailMedia(r.first.pid);
      if (media?.images?.length) return media;
    }
    const imgs = extractImages(r.first);
    return imgs?.length
      ? { images: imgs, videos: [], cjVariants: extractCjVariants(r.first), cjCategoryName: r.first.categoryName || null }
      : null;
  }

  try {
    // Vendor-pinned product: supplierUrl carried an explicit CJ pid — fetch it
    // directly, no fuzzy search. This is the manual fix for wrong matches.
    // If the pin itself no longer resolves (stale pid, product removed from
    // CJ, or a bad value that ended up in supplierUrl some other way), fall
    // through to the normal SKU-based search below instead of hard-failing —
    // a pin that stopped working shouldn't permanently block every future
    // sync for a product that can still be found the normal way.
    if (pidOverride) {
      // No retries, single endpoint — this is a best-effort check that's
      // expected to sometimes miss (stale pid) and fall through; retrying
      // a doomed lookup 429s just burn rate-limit budget the real search
      // below needs, and were the likely cause of near-total sync failures
      // seen in bulk runs (each failing pin wasted up to 6 requests before
      // the real search even started).
      const pinned = await detailMedia(pidOverride, { retries: 0, endpoints: ['detail'] });
      if (pinned?.images?.length) return pinned;
    }

    // Primary: search by productSku (most precise — exact CJ SKU match)
    const media = await searchAndExtract({ productSku: vid });
    if (media?.images?.length) return media;

    // Secondary: try the base product ID (handles "CJXXX-color-size" format)
    const basePid = vid.includes('-') ? vid.split('-')[0] : null;
    if (basePid) {
      await delay(200);
      const media2 = await searchAndExtract({ productSku: basePid });
      if (media2?.images?.length) return media2;
    }

    // Tertiary: CJ's own SKU convention is <base SPU sku><2-digit variant
    // index><2-letter colour code> (e.g. "CJLY264262201AZ" = base
    // "CJLY2642622" + "01" + "AZ") — confirmed via direct search testing:
    // the full variant-level SKU returns zero results from CJ's own
    // product/list search, but the 11-char base does. Only try this for
    // SKUs that plausibly have that suffix (11+ chars, no hyphen already
    // handled above) — cheap enough to always attempt otherwise, but
    // guard the length so we don't truncate an already-short/base SKU
    // into garbage.
    if (!basePid && vid.length >= 8) {
      const truncatedBase = vid.slice(0, -4);
      await delay(200);
      const media2b = await searchAndExtract({ productSku: truncatedBase });
      if (media2b?.images?.length) return media2b;
    }

    // Last resort: name search, accepted only if result name substantially overlaps ours
    if (productName) {
      await delay(400);
      const r = await listSearch({ productNameEn: productName });
      if (r.first) {
        if (nameConfident(r.first.productNameEn, productName, 0.4)) {
          const media3 = r.first.pid ? await detailMedia(r.first.pid) : null;
          if (media3?.images?.length) return media3;
          const imgs = extractImages(r.first);
          if (imgs?.length) return { images: imgs, videos: [], cjVariants: extractCjVariants(r.first), cjCategoryName: r.first.categoryName || null };
        }
      }
    }

    // code 1600014 isn't in CJ's published error-code docs, but is
    // empirically known (see checkUkShippingForAllProducts above) to mean
    // the connected account's API access is disabled on CJ's side — a
    // token can still be issued even when this is the case, so it isn't
    // caught by the earlier "no token" check. This needs action in the
    // vendor's own CJ account (Developer/API settings), not a code fix.
    const accountApiDisabled = lastListSearchDebug?.code === 1600014;

    return {
      error: accountApiDisabled
        ? 'Your CJ account\'s API access appears to be disabled — check Developer/API settings in your CJ account, or contact CJ support'
        : 'No images found via CJ API — product may not be in the CJ catalog or credentials need updating',
      debug: { pidOverrideTried: !!pidOverride, lastListSearchDebug, lastDetailApiDebug, lastVideoApiDebug, hadToken: !!token, accountApiDisabled },
    };
  } catch (err) {
    console.error('[cjdropshipping] getProductImages error:', err.message);
    return { error: `CJ API error: ${err.message}` };
  }
}
