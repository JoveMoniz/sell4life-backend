import express from 'express';
import mongoose from 'mongoose';

import AnalyticsSession from '../models/analyticsSession.js';
import AnalyticsEvent from '../models/analyticsEvent.js';
import { isBotUserAgent, parseUserAgent } from '../utils/uaParser.js';
import { lookupGeo } from '../utils/geoip.js';
import { classifyTrafficSource, referrerDomainOf } from '../utils/trafficSource.js';

const router = express.Router();

const EVENT_TYPES = [
  'pageview', 'product_view', 'add_to_cart', 'checkout_start',
  'purchase', 'search', 'store_view', 'signup', 'custom',
];

/* ======================================================
   POST /api/track/event
   Public, unauthenticated — most visitors aren't logged in.
   Never errors out to the client; a tracking failure must never
   surface as a visible problem on the site.
====================================================== */
router.post('/event', async (req, res) => {
  // Always respond fast and successfully — sendBeacon doesn't read the
  // response anyway, and a tracking hiccup must never be visible to users.
  res.status(200).json({ ok: true });

  try {
    const body = req.body || {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const visitorId = typeof body.visitorId === 'string' ? body.visitorId : '';
    const { type } = body;

    if (!sessionId || !visitorId || !EVENT_TYPES.includes(type)) return;

    const ua = req.headers['user-agent'] || '';
    const isBot = isBotUserAgent(ua);
    const isInternal = !!body.isInternal;
    const userId = mongoose.Types.ObjectId.isValid(body.userId) ? body.userId : null;
    const staffUserId = mongoose.Types.ObjectId.isValid(body.staffUserId) ? body.staffUserId : null;
    const now = new Date();
    const path = String(body.path || '').slice(0, 500);

    let session = await AnalyticsSession.findOne({ sessionId }).select('_id startedAt isInternal');

    if (!session) {
      const { device, browser, os } = parseUserAgent(ua);
      const { country, region, city } = lookupGeo(req.ip);
      const referrer = String(body.referrer || '').slice(0, 500);
      const utm = body.utm || {};

      const isNewVisitor = !(await AnalyticsSession.exists({ visitorId, sessionId: { $ne: sessionId } }));

      await AnalyticsSession.create({
        sessionId,
        visitorId,
        userId,
        currentUserId: userId,
        startedAt: now,
        lastSeenAt: now,
        entryPage: path,
        exitPage: path,
        referrer,
        referrerDomain: referrerDomainOf(referrer),
        trafficSource: classifyTrafficSource({ referrer, utmMedium: utm.medium }),
        utmSource: String(utm.source || '').slice(0, 200),
        utmMedium: String(utm.medium || '').slice(0, 200),
        utmCampaign: String(utm.campaign || '').slice(0, 200),
        utmTerm: String(utm.term || '').slice(0, 200),
        utmContent: String(utm.content || '').slice(0, 200),
        device,
        browser,
        os,
        screenWidth: Number.isFinite(body.screen?.width) ? body.screen.width : null,
        screenHeight: Number.isFinite(body.screen?.height) ? body.screen.height : null,
        country,
        region,
        city,
        isNewVisitor,
        isBot,
        isInternal,
        currentIsInternal: isInternal,
        staffUserId,
        pageViewCount: type === 'pageview' ? 1 : 0,
        eventCount: 1,
      });
    } else {
      const durationSec = Math.max(0, Math.round((now - session.startedAt) / 1000));
      await AnalyticsSession.updateOne(
        { sessionId },
        {
          $set: {
            lastSeenAt: now, exitPage: path, durationSec, currentUserId: userId,
            currentIsInternal: isInternal, staffUserId,
            // Only ever switches on: a visit that became staff mid-way
            // (e.g. an admin logged in) is staff traffic as a whole.
            ...(isInternal ? { isInternal: true } : {}),
          },
          $inc: { pageViewCount: type === 'pageview' ? 1 : 0, eventCount: 1 },
        }
      );
      // The visit just became staff: its earlier steps were staff too.
      if (isInternal && !session.isInternal) {
        await AnalyticsEvent.updateMany({ sessionId, isInternal: false }, { $set: { isInternal: true } });
      }
    }

    await AnalyticsEvent.create({
      sessionId,
      visitorId,
      userId,
      type,
      path,
      title: String(body.title || '').slice(0, 300),
      timeOnPageSec: Number.isFinite(body.timeOnPageSec) ? body.timeOnPageSec : null,
      isBot,
      isInternal,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
      timestamp: now,
    });
  } catch (err) {
    // Deliberately swallowed — response already sent, this is fire-and-forget.
    console.warn('[track] event error:', err.message);
  }
});

/* ======================================================
   POST /api/interactions/ping
   "Still here" heartbeat from an open, recently-used tab. Only
   refreshes the session's lastSeenAt/current page so the admin
   live-visitors view doesn't drop someone who is reading one page
   for a while. Deliberately writes no AnalyticsEvent row — a ping
   every 30s per open tab would bloat the events collection and
   skew page-view/event counts.
====================================================== */
router.post('/ping', async (req, res) => {
  res.status(200).json({ ok: true });

  try {
    const body = req.body || {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!sessionId) return;

    const session = await AnalyticsSession.findOne({ sessionId }).select('startedAt').lean();
    // Never create a session from a ping — the pageview owns session
    // creation (geo, UA, referrer, attribution).
    if (!session) return;

    const now = new Date();
    const path = String(body.path || '').slice(0, 500);
    const $set = { lastSeenAt: now, durationSec: Math.max(0, Math.round((now - session.startedAt) / 1000)) };
    if (path) $set.exitPage = path;
    // Only clients that send the field report sign-in state — an older
    // cached client-info.js without it must not wipe currentUserId.
    if ('userId' in body) {
      $set.currentUserId = mongoose.Types.ObjectId.isValid(body.userId) ? body.userId : null;
    }
    if ('isInternal' in body) {
      $set.currentIsInternal = !!body.isInternal;
      if (body.isInternal) $set.isInternal = true;
      $set.staffUserId = mongoose.Types.ObjectId.isValid(body.staffUserId) ? body.staffUserId : null;
    }

    await AnalyticsSession.updateOne({ sessionId }, { $set });
  } catch (err) {
    console.warn('[track] ping error:', err.message);
  }
});

export default router;
