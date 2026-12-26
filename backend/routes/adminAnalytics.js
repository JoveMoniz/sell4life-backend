import express from 'express';

import AnalyticsSession from '../models/analyticsSession.js';
import AnalyticsEvent from '../models/analyticsEvent.js';
import Order from '../models/order.js';
import User from '../models/user.js';
import Vendor from '../models/vendor.js';
import authMiddleware from '../middleware/authMiddleware.js';
import adminMiddleware from '../middleware/adminMiddleware.js';
import { processAnalyticsRollup } from '../jobs/analyticsRollupWorker.js';
import { bucketKeyFor, granularityForPeriod, walkBuckets, startOfWeek } from '../utils/vendorOrderMetrics.js';

const router = express.Router();

router.use(authMiddleware);
router.use(adminMiddleware);

/* ======================================================
   ONE-OFF: purge known test data generated while diagnosing
   the tracking pipeline (test-page/cors-test/inline-static-test
   paths, and the synthetic sessionIds/visitorIds used for curl
   tests). Safe to remove this route once run.
====================================================== */
const TEST_PATHS = ['/test-page', '/cors-test', '/inline-static-test', '/final-verify', '/referrer-test', '/geoip-test'];
const TEST_IDS = ['test-session-001', 'test-visitor-001', 'test-session-bot-001', 'test-visitor-bot-001', 'inline-test', 'cors-test', 'final-verify'];

router.delete('/test-data', async (req, res) => {
  try {
    const eventFilter = { $or: [{ path: { $in: TEST_PATHS } }, { sessionId: { $in: TEST_IDS } }, { visitorId: { $in: TEST_IDS } }] };
    const sessionFilter = { $or: [{ entryPage: { $in: TEST_PATHS } }, { sessionId: { $in: TEST_IDS } }, { visitorId: { $in: TEST_IDS } }] };

    const [eventsResult, sessionsResult] = await Promise.all([
      AnalyticsEvent.deleteMany(eventFilter),
      AnalyticsSession.deleteMany(sessionFilter),
    ]);

    res.json({
      ok: true,
      eventsDeleted: eventsResult.deletedCount,
      sessionsDeleted: sessionsResult.deletedCount,
    });
  } catch (err) {
    console.error('[admin-analytics] test-data cleanup error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   MANUAL TRIGGER — runs the same rollup/retention job the nightly
   worker runs, on demand. Useful for verifying it works without
   waiting for the next scheduled tick.
====================================================== */
router.post('/run-rollup', async (req, res) => {
  try {
    const summary = await processAnalyticsRollup();
    res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[admin-analytics] manual rollup error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Same "counts as real revenue" status list adminVendors.js /financials
// uses — a paid order stays counted through refund_scheduled/processing
// (the sale genuinely happened; only 'refunded'/'partially_refunded'
// reduce the total, which this route doesn't attempt to net out here).
const PAID = ['paid', 'refunded', 'partially_refunded', 'refund_scheduled', 'refund_processing'];

/* ======================================================
   DATE-RANGE FILTER
   Same period convention used across the admin panel
   (adminVendors.js /financials) — today|week|month|quarter|
   rolling12|year, default = all-time.
====================================================== */
function periodStartDate(period) {
  const now = new Date();
  if (period === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (period === 'week') {
    return startOfWeek(now);
  }
  if (period === 'month') {
    return new Date(now.getFullYear(), now.getMonth(), 1);
  }
  if (period === 'quarter') {
    const q = Math.floor(now.getMonth() / 3);
    return new Date(now.getFullYear(), q * 3, 1);
  }
  if (period === 'rolling12') {
    const s = new Date(now); s.setFullYear(s.getFullYear() - 1);
    return s;
  }
  if (period === 'year') {
    return new Date(now.getFullYear(), 0, 1);
  }
  return null;
}

function dateFilterFor(field, period) {
  const start = periodStartDate(period);
  return start ? { [field]: { $gte: start } } : {};
}

// Paths that are never part of the public shop experience — signed-out
// visits to a signin screen, or an admin/vendor poking around their own
// back office, shouldn't crowd out real shopper behaviour in Top Pages.
// isInternal (set client-side from the logged-in user's role, see
// client-info.js) already excludes an admin/vendor's OWN pages everywhere
// above, but only once they're logged in — a signin page is hit before
// that's known, so it needs this separate path-based filter instead.
const INTERNAL_PATH_REGEX = /^\/account\/(admin|vendor)(\/|$)|signin/i;

/* ======================================================
   GET /summary
====================================================== */
router.get('/summary', async (req, res) => {
  try {
    const match = { isBot: false, isInternal: false, ...dateFilterFor('startedAt', req.query.period) };
    // Orders/revenue come straight from Order, not from any client-fired
    // event — the funnel's old 'purchase' AnalyticsEvent was never
    // actually fired anywhere in checkout.js, so it undercounted every
    // real order (see below too). Querying Order directly is also
    // retroactively correct for orders placed before this existed.
    const orderMatch = { paymentStatus: { $in: PAID }, ...dateFilterFor('createdAt', req.query.period) };

    const [[agg], [orderAgg]] = await Promise.all([
      AnalyticsSession.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            totalVisits: { $sum: 1 },
            uniqueVisitors: { $addToSet: '$visitorId' },
            pageViews: { $sum: '$pageViewCount' },
            avgSessionDurationSec: { $avg: '$durationSec' },
            bounces: { $sum: { $cond: [{ $lte: ['$pageViewCount', 1] }, 1, 0] } },
            newVisitors: { $sum: { $cond: ['$isNewVisitor', 1, 0] } },
          },
        },
      ]),
      Order.aggregate([
        { $match: orderMatch },
        { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: '$total' } } },
      ]),
    ]);

    const totalVisits = agg?.totalVisits || 0;
    const uniqueVisitors = agg?.uniqueVisitors?.length || 0;
    const orders = orderAgg?.orders || 0;

    res.json({
      totalVisits,
      uniqueVisitors,
      pageViews: agg?.pageViews || 0,
      avgSessionDurationSec: Math.round(agg?.avgSessionDurationSec || 0),
      bounceRate: totalVisits ? Math.round(((agg?.bounces || 0) / totalVisits) * 1000) / 10 : 0,
      newVisitorPct: totalVisits ? Math.round(((agg?.newVisitors || 0) / totalVisits) * 1000) / 10 : 0,
      orders,
      revenue: Math.round((orderAgg?.revenue || 0) * 100) / 100,
      conversionRate: totalVisits ? Math.round((orders / totalVisits) * 1000) / 10 : 0,
    });
  } catch (err) {
    console.error('[admin-analytics] summary error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /timeseries
====================================================== */
router.get('/timeseries', async (req, res) => {
  try {
    // NOTE: previously defaulted an absent period to 'week', which silently
    // broke the "All Time" filter (the frontend sends no `period` param for
    // it, same convention as every other endpoint here) — this chart always
    // showed one week of data when "All Time" was selected. Fixed to match
    // /summary etc.: an absent period means true all-time.
    const period = req.query.period;
    const periodStart = periodStartDate(period);
    const match = { isBot: false, isInternal: false, ...(periodStart ? { startedAt: { $gte: periodStart } } : {}) };
    // Same coarsening rule as the vendor/admin Performance charts (quarter+
    // spans switch to month buckets so a year of data doesn't render as an
    // unreadable wall of daily bars) — see vendorOrderMetrics.js.
    const granularity = granularityForPeriod(period);

    const dateFormat = granularity === 'hour' ? '%Y-%m-%dT%H:00' : granularity === 'month' ? '%Y-%m' : '%Y-%m-%d';

    const rows = await AnalyticsSession.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: dateFormat, date: '$startedAt' } },
          visits: { $sum: 1 },
          pageViews: { $sum: '$pageViewCount' },
        },
      },
      { $sort: { _id: 1 } },
    ]);

    // Zero-fill every bucket across the range, same approach as the vendor
    // Performance charts, so a quiet day/hour reads as "0 visits" rather
    // than a gap or a misleadingly compressed axis.
    let rangeStart = periodStart;
    if (!rangeStart) {
      const earliest = await AnalyticsSession.findOne(match).sort({ startedAt: 1 }).select('startedAt').lean();
      rangeStart = earliest?.startedAt || new Date();
    }
    const rangeEnd = new Date();
    const buckets = new Map(
      walkBuckets(rangeStart, rangeEnd, granularity, () => ({ visits: 0, pageViews: 0 })).map((r) => [r.bucket, r])
    );
    rows.forEach((r) => {
      buckets.set(r._id, { bucket: r._id, visits: r.visits, pageViews: r.pageViews });
    });

    res.json([...buckets.values()].sort((a, b) => (a.bucket < b.bucket ? -1 : 1)));
  } catch (err) {
    console.error('[admin-analytics] timeseries error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /realtime — visitors active right now, with where each one
   currently is and the pages they've moved through this session.

   "Active" = any tracked activity (pageview, event, or the client's
   30s "still here" ping) within ACTIVE_WINDOW_MS. The ping keeps
   someone reading a single page for minutes from dropping off; the
   window leaves room for a couple of missed pings (throttled
   background timers, flaky mobile networks).
====================================================== */
const ACTIVE_WINDOW_MS = 3 * 60 * 1000;
const LIVE_LIST_LIMIT = 100;
// Whole visit, not just the tail — the admin view collapses long journeys
// itself. Capped only as a guard against a runaway/scripted session.
const LIVE_TRAIL_LENGTH = 200;

router.get('/realtime', async (req, res) => {
  try {
    const since = new Date(Date.now() - ACTIVE_WINDOW_MS);
    const includeStaff = req.query.includeStaff === '1';
    const base = { isBot: false, lastSeenAt: { $gte: since } };
    // Staff = admin/vendor activity, judged by the visit's CURRENT state
    // (currentIsInternal); sessions from before that field existed fall
    // back to isInternal.
    const staffCond = { $or: [{ currentIsInternal: true }, { currentIsInternal: { $exists: false }, isInternal: true }] };
    const customerCond = { $or: [{ currentIsInternal: false }, { currentIsInternal: { $exists: false }, isInternal: false }] };
    const match = includeStaff ? base : { ...base, ...customerCond };

    const [activeVisitors, activeStaff, staffIds, sessions] = await Promise.all([
      AnalyticsSession.countDocuments({ ...base, ...customerCond }),
      AnalyticsSession.countDocuments({ ...base, ...staffCond }),
      // Staff counted as people, not devices: one admin on 3 devices = 1.
      AnalyticsSession.distinct('staffUserId', { ...base, ...staffCond }),
      AnalyticsSession.find(match)
        .sort({ lastSeenAt: -1 })
        .limit(LIVE_LIST_LIMIT)
        .select('sessionId userId currentUserId isInternal currentIsInternal staffUserId startedAt lastSeenAt durationSec entryPage exitPage trafficSource referrerDomain utmSource utmCampaign device browser os country region city isNewVisitor pageViewCount')
        .lean(),
    ]);

    // Staff visits from before staffUserId existed can't be matched to a
    // person, so each counts as one.
    // (staffUserId: null matches both null and a missing field.)
    const unattributedStaff = activeStaff
      ? await AnalyticsSession.countDocuments({ ...base, ...staffCond, staffUserId: null })
      : 0;
    const activeStaffPeople = staffIds.filter(Boolean).length + unattributedStaff;

    if (!sessions.length) return res.json({ activeVisitors, activeStaff, activeStaffPeople, visitors: [] });

    const sessionIds = sessions.map((s) => s.sessionId);

    const [events, orders] = await Promise.all([
      // The journey: navigation + shopping steps only. 'custom' is the
      // time-on-page exit beacon, which would just duplicate each page.
      AnalyticsEvent.find({ sessionId: { $in: sessionIds }, type: { $ne: 'custom' } })
        .sort({ timestamp: 1 })
        .select('sessionId type path title metadata timestamp')
        .lean(),
      // Orders created during these visits (checkout links each order to
      // the browser's analytics session). This is how a guest who isn't
      // signed in — e.g. their email belongs to an existing account, so
      // guest checkout places the order without logging them in — still
      // shows up with the email they checked out with.
      Order.find({ analyticsSessionId: { $in: sessionIds } })
        .sort({ createdAt: 1 })
        .select('analyticsSessionId user paymentStatus total createdAt')
        .lean(),
    ]);

    const userIds = new Set();
    sessions.forEach((s) => {
      if (s.userId) userIds.add(String(s.userId));
      if (s.currentUserId) userIds.add(String(s.currentUserId));
      if (s.staffUserId) userIds.add(String(s.staffUserId));
    });
    orders.forEach((o) => { if (o.user) userIds.add(String(o.user)); });

    const users = userIds.size
      ? await User.find({ _id: { $in: [...userIds] } }).select('name email passwordSet role').lean()
      : [];
    const userById = Object.fromEntries(users.map((u) => [String(u._id), u]));
    const userView = (id) => {
      const u = id ? userById[String(id)] : null;
      // passwordSet:false = account auto-created by guest checkout, never claimed.
      return u ? { name: u.name || '', email: u.email || '', guestAccount: u.passwordSet === false } : null;
    };

    const trailBySession = {};
    events.forEach((e) => {
      (trailBySession[e.sessionId] = trailBySession[e.sessionId] || []).push(e);
    });
    const ordersBySession = {};
    orders.forEach((o) => {
      (ordersBySession[o.analyticsSessionId] = ordersBySession[o.analyticsSessionId] || []).push(o);
    });

    const isStaffSession = (s) => (s.currentIsInternal !== undefined ? s.currentIsInternal : s.isInternal);
    const staffIdOf = (s) => s.staffUserId || (s.currentUserId !== undefined ? s.currentUserId : s.userId);
    const vendorStaffIds = sessions.filter(isStaffSession).map(staffIdOf).filter((id) => id && userById[String(id)]?.role === 'vendor');
    const vendors = vendorStaffIds.length
      ? await Vendor.find({ userId: { $in: vendorStaffIds } }).select('userId storeName').lean()
      : [];
    const storeByUser = Object.fromEntries(vendors.map((v) => [String(v.userId), v.storeName || '']));
    const OWNER_ID = process.env.OWNER_USER_ID ? String(process.env.OWNER_USER_ID) : '';
    // Owner / Admin / Vendor label for a staff visit.
    const staffView = (s) => {
      if (!isStaffSession(s)) return null;
      const id = staffIdOf(s);
      const u = id ? userById[String(id)] : null;
      const kind = id && OWNER_ID && String(id) === OWNER_ID ? 'owner'
        : u?.role === 'admin' ? 'admin'
          : u?.role === 'vendor' ? 'vendor' : 'staff';
      return { id: id ? String(id) : '', kind, name: u?.name || '', email: u?.email || '', storeName: storeByUser[String(id)] || '' };
    };

    const visitors = sessions.map((s) => {
      const trail = trailBySession[s.sessionId] || [];
      const lastPage = [...trail].reverse().find((e) => e.type === 'pageview' && e.path === s.exitPage)
        || [...trail].reverse().find((e) => e.type === 'pageview');

      // Who is signed in NOW. Sessions from before currentUserId existed
      // (field absent) fall back to who was signed in at the start.
      const currentId = s.currentUserId !== undefined ? s.currentUserId : s.userId;
      const user = userView(currentId);
      // Signed in earlier this visit but not any more.
      const signedOutFrom = !currentId && s.userId ? userView(s.userId) : null;

      const sessionOrders = ordersBySession[s.sessionId] || [];
      const paidOrder = [...sessionOrders].reverse().find((o) => PAID.includes(o.paymentStatus));
      const latestOrder = paidOrder || sessionOrders[sessionOrders.length - 1];
      const order = latestOrder
        ? {
          status: paidOrder ? 'paid' : 'pending',
          total: latestOrder.total,
          email: userView(latestOrder.user)?.email || '',
        }
        : null;

      return {
        sessionId: s.sessionId,
        staff: staffView(s),
        user,
        signedOutFrom,
        order,
        isNewVisitor: s.isNewVisitor,
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        durationSec: s.durationSec,
        currentPath: s.exitPage,
        currentTitle: lastPage?.title || '',
        entryPage: s.entryPage,
        pageViewCount: s.pageViewCount,
        trafficSource: s.trafficSource,
        referrerDomain: s.referrerDomain,
        utmSource: s.utmSource,
        utmCampaign: s.utmCampaign,
        device: s.device,
        browser: s.browser,
        os: s.os,
        country: s.country,
        region: s.region,
        city: s.city,
        totalSteps: trail.length,
        trail: trail.slice(-LIVE_TRAIL_LENGTH).map((e) => ({
          type: e.type,
          path: e.path,
          title: e.title,
          metadata: e.metadata,
          timestamp: e.timestamp,
        })),
      };
    });

    res.json({ activeVisitors, activeStaff, activeStaffPeople, visitors });
  } catch (err) {
    console.error('[admin-analytics] realtime error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /top-pages
====================================================== */
router.get('/top-pages', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const baseMatch = {
      isBot: false, isInternal: false,
      path: { $not: INTERNAL_PATH_REGEX },
      ...dateFilterFor('timestamp', req.query.period),
    };

    // Time-on-page is NOT on the pageview event itself — client-info.js
    // fires it as a separate 'custom' event (metadata.kind: 'time_on_page')
    // from a pagehide/visibilitychange beacon, since the duration isn't
    // known until the visitor leaves. Averaging '$timeOnPageSec' on
    // pageview docs (the old query) always returned null, which is why
    // this column showed "—" for every row despite the data existing.
    const [viewRows, timeRows] = await Promise.all([
      AnalyticsEvent.aggregate([
        { $match: { ...baseMatch, type: 'pageview' } },
        { $group: { _id: '$path', views: { $sum: 1 } } },
        { $sort: { views: -1 } },
        { $limit: limit },
      ]),
      AnalyticsEvent.aggregate([
        { $match: { ...baseMatch, type: 'custom', 'metadata.kind': 'time_on_page' } },
        { $group: { _id: '$path', avgTimeOnPageSec: { $avg: '$timeOnPageSec' } } },
      ]),
    ]);

    const timeByPath = {};
    timeRows.forEach((r) => { timeByPath[r._id] = r.avgTimeOnPageSec; });

    res.json(viewRows.map((r) => ({
      path: r._id,
      views: r.views,
      avgTimeOnPageSec: timeByPath[r._id] != null ? Math.round(timeByPath[r._id]) : null,
    })));
  } catch (err) {
    console.error('[admin-analytics] top-pages error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /top-products — most-viewed products, from product_view events.
   product.js already sends productId/name/price in metadata on every
   view; this just aggregates what's already being collected rather than
   needing any new tracking.
====================================================== */
router.get('/top-products', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const match = {
      isBot: false, isInternal: false, type: 'product_view',
      'metadata.productId': { $exists: true, $ne: '' },
      ...dateFilterFor('timestamp', req.query.period),
    };

    const rows = await AnalyticsEvent.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$metadata.productId',
          name: { $last: '$metadata.name' },
          price: { $last: '$metadata.price' },
          views: { $sum: 1 },
        },
      },
      { $sort: { views: -1 } },
      { $limit: limit },
    ]);

    res.json(rows.map((r) => ({
      productId: r._id,
      name: r.name || '(unknown product)',
      price: typeof r.price === 'number' ? r.price : null,
      views: r.views,
    })));
  } catch (err) {
    console.error('[admin-analytics] top-products error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /sources
====================================================== */
router.get('/sources', async (req, res) => {
  try {
    const match = { isBot: false, isInternal: false, ...dateFilterFor('startedAt', req.query.period) };

    const [breakdown, topReferrers, topCampaigns] = await Promise.all([
      AnalyticsSession.aggregate([
        { $match: match },
        { $group: { _id: '$trafficSource', visits: { $sum: 1 } } },
        { $sort: { visits: -1 } },
      ]),
      AnalyticsSession.aggregate([
        { $match: { ...match, referrerDomain: { $ne: '' } } },
        { $group: { _id: '$referrerDomain', visits: { $sum: 1 } } },
        { $sort: { visits: -1 } },
        { $limit: 20 },
      ]),
      AnalyticsSession.aggregate([
        { $match: { ...match, utmCampaign: { $ne: '' } } },
        {
          $group: {
            _id: { source: '$utmSource', medium: '$utmMedium', campaign: '$utmCampaign' },
            visits: { $sum: 1 },
          },
        },
        { $sort: { visits: -1 } },
        { $limit: 20 },
      ]),
    ]);

    res.json({
      breakdown: breakdown.map((r) => ({ source: r._id, visits: r.visits })),
      topReferrers: topReferrers.map((r) => ({ domain: r._id, visits: r.visits })),
      topCampaigns: topCampaigns.map((r) => ({
        utmSource: r._id.source, utmMedium: r._id.medium, utmCampaign: r._id.campaign, visits: r.visits,
      })),
    });
  } catch (err) {
    console.error('[admin-analytics] sources error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /devices
====================================================== */
router.get('/devices', async (req, res) => {
  try {
    const match = { isBot: false, isInternal: false, ...dateFilterFor('startedAt', req.query.period) };

    const [devices, browsers, os] = await Promise.all([
      AnalyticsSession.aggregate([{ $match: match }, { $group: { _id: '$device', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
      AnalyticsSession.aggregate([{ $match: { ...match, browser: { $ne: '' } } }, { $group: { _id: '$browser', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 10 }]),
      AnalyticsSession.aggregate([{ $match: { ...match, os: { $ne: '' } } }, { $group: { _id: '$os', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 10 }]),
    ]);

    res.json({
      devices: devices.map((r) => ({ device: r._id, count: r.count })),
      browsers: browsers.map((r) => ({ browser: r._id, count: r.count })),
      os: os.map((r) => ({ os: r._id, count: r.count })),
    });
  } catch (err) {
    console.error('[admin-analytics] devices error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /countries
====================================================== */
router.get('/countries', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const match = { isBot: false, isInternal: false, country: { $ne: '' }, ...dateFilterFor('startedAt', req.query.period) };

    const rows = await AnalyticsSession.aggregate([
      { $match: match },
      { $group: { _id: '$country', visits: { $sum: 1 } } },
      { $sort: { visits: -1 } },
      { $limit: limit },
    ]);

    res.json(rows.map((r) => ({ country: r._id, visits: r.visits })));
  } catch (err) {
    console.error('[admin-analytics] countries error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /top-cities — city/region resolved via GeoLite2-City. Directional,
   not precise (free-tier IP geolocation is noticeably less accurate at
   city level than country level).
====================================================== */
router.get('/top-cities', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    // $exists is required alongside $ne — Mongo's $ne treats a genuinely
    // missing field as "not equal", so without it every session recorded
    // before city/region existed on the schema (i.e. all of it, until
    // just now) would slip through as a single blank-city bucket that
    // pools every historical visit's country/visit count together.
    const match = { isBot: false, isInternal: false, city: { $exists: true, $ne: '' }, ...dateFilterFor('startedAt', req.query.period) };

    const rows = await AnalyticsSession.aggregate([
      { $match: match },
      { $group: { _id: { city: '$city', region: '$region', country: '$country' }, visits: { $sum: 1 } } },
      { $sort: { visits: -1 } },
      { $limit: limit },
    ]);

    res.json(rows.map((r) => ({
      city: r._id.city, region: r._id.region, country: r._id.country, visits: r.visits,
    })));
  } catch (err) {
    console.error('[admin-analytics] top-cities error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /registrations — new accounts (User) and new vendor stores
   (Vendor), each attributed to the traffic source active when that
   document was created. Sourced straight from User/Vendor.createdAt,
   not a client-fired tracking event — same "ground truth" reasoning as
   /summary's orders/revenue above: a beacon can silently fail to fire,
   a real database write can't.
====================================================== */
async function registrationStats(Model, dateMatch) {
  const match = { ...dateMatch };
  // Aggregation pipelines read the raw collection, bypassing Mongoose's
  // document-hydration defaults — so a document from before this field
  // existed has no registrationAttribution at all, not an empty one.
  // $exists here (same reasoning as /top-cities above) keeps those
  // pre-tracking documents out of the by-source/campaign breakdowns
  // instead of silently mislabeling them "direct" — `total` below still
  // counts them, since the true registration count doesn't depend on
  // whether we know where it came from.
  const attributed = { ...match, 'registrationAttribution.trafficSource': { $exists: true, $ne: '' } };
  const [total, bySource, topCampaigns] = await Promise.all([
    Model.countDocuments(match),
    Model.aggregate([
      { $match: attributed },
      { $group: { _id: '$registrationAttribution.trafficSource', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
    Model.aggregate([
      { $match: { ...attributed, 'registrationAttribution.utmCampaign': { $ne: '' } } },
      {
        $group: {
          _id: {
            source: '$registrationAttribution.utmSource',
            medium: '$registrationAttribution.utmMedium',
            campaign: '$registrationAttribution.utmCampaign',
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 20 },
    ]),
  ]);

  return {
    total,
    bySource: bySource.map((r) => ({ source: r._id, count: r.count })),
    topCampaigns: topCampaigns.map((r) => ({
      utmSource: r._id.source, utmMedium: r._id.medium, utmCampaign: r._id.campaign, count: r.count,
    })),
  };
}

router.get('/registrations', async (req, res) => {
  try {
    const period = req.query.period;
    const [buyers, vendors] = await Promise.all([
      registrationStats(User, dateFilterFor('createdAt', period)),
      registrationStats(Vendor, dateFilterFor('createdAt', period)),
    ]);
    res.json({ buyers, vendors });
  } catch (err) {
    console.error('[admin-analytics] registrations error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /searches — top on-site search terms
====================================================== */
router.get('/searches', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const match = { isBot: false, isInternal: false, type: 'search', ...dateFilterFor('timestamp', req.query.period) };

    const rows = await AnalyticsEvent.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $toLower: { $trim: { input: { $ifNull: ['$metadata.query', ''] } } } },
          count: { $sum: 1 },
        },
      },
      { $match: { _id: { $ne: '' } } },
      { $sort: { count: -1 } },
      { $limit: limit },
    ]);

    res.json(rows.map((r) => ({ query: r._id, count: r.count })));
  } catch (err) {
    console.error('[admin-analytics] searches error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /funnel — visitors -> product views -> add to cart ->
   checkout started -> purchase, with drop-off % per stage
====================================================== */
const FUNNEL_STAGES = [
  { key: 'visitors', label: 'Visitors', source: 'session' },
  { key: 'productViews', label: 'Product Views', source: 'event', type: 'product_view' },
  { key: 'addToCart', label: 'Add to Cart', source: 'event', type: 'add_to_cart' },
  { key: 'checkoutStart', label: 'Checkout Started', source: 'event', type: 'checkout_start' },
  { key: 'purchases', label: 'Purchases', source: 'order' },
];

router.get('/funnel', async (req, res) => {
  try {
    const period = req.query.period;
    const sessionMatch = { isBot: false, isInternal: false, ...dateFilterFor('startedAt', period) };
    const eventMatch = { isBot: false, isInternal: false, ...dateFilterFor('timestamp', period) };
    const orderMatch = { paymentStatus: { $in: PAID }, ...dateFilterFor('createdAt', period) };
    const eventTypes = FUNNEL_STAGES.filter((s) => s.source === 'event').map((s) => s.type);

    const [visitorCount, eventCounts, orderCount] = await Promise.all([
      AnalyticsSession.countDocuments(sessionMatch),
      AnalyticsEvent.aggregate([
        { $match: { ...eventMatch, type: { $in: eventTypes } } },
        { $group: { _id: { type: '$type', sessionId: '$sessionId' } } },
      ]),
      // Real purchases from Order — the 'purchase' AnalyticsEvent this
      // used to read from is never actually fired anywhere in
      // checkout.js, so it silently undercounted (always to zero) every
      // real order. See /summary's orders/revenue fields for the same fix.
      Order.countDocuments(orderMatch),
    ]);

    // A visit that turned into staff (someone signed in as admin/vendor
    // part-way) or was found to be a bot is left out as a whole, the same
    // way Visitors and Recent Sessions leave it out, even though its
    // earlier steps were recorded as a customer's.
    const pairSessionIds = [...new Set(eventCounts.map((r) => r._id.sessionId))];
    const excluded = pairSessionIds.length
      ? new Set(await AnalyticsSession.distinct('sessionId', {
        sessionId: { $in: pairSessionIds }, $or: [{ isInternal: true }, { isBot: true }],
      }))
      : new Set();
    const countByType = {};
    eventCounts.forEach((r) => {
      if (excluded.has(r._id.sessionId)) return;
      countByType[r._id.type] = (countByType[r._id.type] || 0) + 1;
    });

    let prevCount = null;
    const stages = FUNNEL_STAGES.map((stage) => {
      const count = stage.source === 'order' ? orderCount
        : stage.source === 'session' ? visitorCount
        : (countByType[stage.type] || 0);
      const dropOffPct = prevCount != null && prevCount > 0
        ? Math.round((1 - count / prevCount) * 1000) / 10
        : null;
      prevCount = count;
      return { key: stage.key, label: stage.label, count, dropOffPct };
    });

    res.json({ stages });
  } catch (err) {
    console.error('[admin-analytics] funnel error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ======================================================
   GET /sessions — recent sessions that reached at least a given funnel
   stage, each with its full event trail. Built so a specific drop-off
   (e.g. "who abandoned checkout, and what country were they in") can be
   diagnosed directly instead of guessed at from separate aggregate
   tables — /countries and /funnel can't be cross-referenced today.
====================================================== */
const STAGE_ORDER = ['pageview', 'product_view', 'add_to_cart', 'checkout_start', 'purchase'];

router.get('/sessions', async (req, res) => {
  try {
    const period = req.query.period;
    const minStage = STAGE_ORDER.includes(req.query.minStage) ? req.query.minStage : 'add_to_cart';
    const limit = Math.min(Number(req.query.limit) || 50, 200);

    // Any event at-or-past the requested stage qualifies the session —
    // e.g. minStage=add_to_cart also pulls in sessions that got as far as
    // checkout_start, not only ones that stopped exactly at add_to_cart.
    const stageTypes = STAGE_ORDER.slice(STAGE_ORDER.indexOf(minStage));
    const eventMatch = { isBot: false, isInternal: false, type: { $in: stageTypes }, ...dateFilterFor('timestamp', period) };

    const sessionIds = await AnalyticsEvent.distinct('sessionId', eventMatch);
    if (!sessionIds.length) return res.json([]);

    const sessions = await AnalyticsSession
      .find({ sessionId: { $in: sessionIds }, isBot: false, isInternal: false })
      .sort({ startedAt: -1 })
      .limit(limit)
      .lean();

    if (!sessions.length) return res.json([]);

    const events = await AnalyticsEvent
      .find({ sessionId: { $in: sessions.map((s) => s.sessionId) } })
      .sort({ timestamp: 1 })
      .select('sessionId type path title metadata timestamp')
      .lean();

    const eventsBySession = {};
    events.forEach((e) => {
      (eventsBySession[e.sessionId] = eventsBySession[e.sessionId] || []).push(e);
    });

    // Orders placed since analyticsSessionId started being captured link
    // directly to the session that created them — exact, not a guess.
    // Older orders (or a session where tracking failed/was blocked) have no
    // analyticsSessionId, so those fall back to the previous best-effort
    // inference: "same logged-in user, paid within a couple of hours of the
    // session" — good enough to tell an admin "yes, shortly after" vs "no,"
    // but breaks across devices/accounts (guest checkout, a different
    // logged-in account than whatever the browsing session tracked).
    const browserSessionIds = sessions.map((s) => s.sessionId);
    const directMatches = browserSessionIds.length
      ? await Order.find({ analyticsSessionId: { $in: browserSessionIds }, paymentStatus: { $in: PAID } }).select('analyticsSessionId').lean()
      : [];
    const directlyMatchedSessionIds = new Set(directMatches.map((o) => o.analyticsSessionId));

    const userIds = [...new Set(sessions.filter((s) => s.userId).map((s) => String(s.userId)))];
    const orders = userIds.length
      ? await Order.find({ user: { $in: userIds }, paymentStatus: { $in: PAID } }).select('user createdAt total').lean()
      : [];

    res.json(sessions.map((s) => {
      const windowEnd = new Date((s.lastSeenAt || s.startedAt).getTime() + 2 * 3600 * 1000);
      const purchasedNearby = directlyMatchedSessionIds.has(s.sessionId)
        ? true
        : s.userId
          ? orders.some((o) => String(o.user) === String(s.userId) && o.createdAt >= s.startedAt && o.createdAt <= windowEnd)
          : false;

      return {
        sessionId: s.sessionId,
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        durationSec: s.durationSec,
        country: s.country,
        region: s.region,
        city: s.city,
        device: s.device,
        browser: s.browser,
        os: s.os,
        entryPage: s.entryPage,
        exitPage: s.exitPage,
        trafficSource: s.trafficSource,
        referrerDomain: s.referrerDomain,
        isNewVisitor: s.isNewVisitor,
        loggedIn: !!s.userId,
        purchasedNearby,
        events: (eventsBySession[s.sessionId] || []).map((e) => ({
          type: e.type,
          path: e.path,
          title: e.title,
          metadata: e.metadata,
          timestamp: e.timestamp,
        })),
      };
    }));
  } catch (err) {
    console.error('[admin-analytics] sessions error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
