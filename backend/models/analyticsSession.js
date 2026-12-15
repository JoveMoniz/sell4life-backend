import mongoose from 'mongoose';

const analyticsSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    visitorId: { type: String, required: true, index: true },
    userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    // userId above is who was signed in when the session STARTED (used for
    // attribution/purchase matching and never changed). currentUserId is
    // who is signed in right now — refreshed on every event and ping, null
    // once they sign out. Absent (no default) on sessions from before this
    // existed, so the live view can tell "unknown" from "signed out".
    currentUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    startedAt:   { type: Date, required: true, default: Date.now },
    lastSeenAt:  { type: Date, required: true, default: Date.now },
    endedAt:     { type: Date, default: null },
    durationSec: { type: Number, default: 0 },

    entryPage:      { type: String, default: '' },
    exitPage:       { type: String, default: '' },
    referrer:       { type: String, default: '' },
    referrerDomain: { type: String, default: '' },
    trafficSource: {
      type: String,
      enum: ['direct', 'search', 'social', 'referral', 'email', 'paid'],
      default: 'direct',
    },

    utmSource:   { type: String, default: '' },
    utmMedium:   { type: String, default: '' },
    utmCampaign: { type: String, default: '' },
    utmTerm:     { type: String, default: '' },
    utmContent:  { type: String, default: '' },

    device:       { type: String, enum: ['desktop', 'mobile', 'tablet', 'other'], default: 'other' },
    browser:      { type: String, default: '' },
    os:           { type: String, default: '' },
    screenWidth:  { type: Number, default: null },
    screenHeight: { type: Number, default: null },

    // Resolved from IP via local MaxMind GeoLite2-City lookup at ingest
    // time — the raw IP itself is never persisted. region/city are
    // directional, not precise (free-tier IP geolocation accuracy drops a
    // lot below country level, especially on mobile carrier/VPN traffic).
    country: { type: String, default: '' },
    region:  { type: String, default: '' },
    city:    { type: String, default: '' },

    isNewVisitor: { type: Boolean, default: true },
    isBot:        { type: Boolean, default: false },
    // Advisory-only tag (client-reported, not server-verified) so internal
    // traffic can be filtered later without needing to re-instrument.
    isInternal:   { type: Boolean, default: false },
    // Staff-ness RIGHT NOW (refreshed on every event/ping), used by the live
    // view — isInternal above only ever turns on (so a visit that was staff
    // at any point stays out of the aggregates). Absent on older sessions.
    currentIsInternal: { type: Boolean },
    // The admin/vendor account behind a staff visit — the logged-in one, or
    // for an admin's marked device, that admin even while logged out.
    staffUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    pageViewCount: { type: Number, default: 0 },
    eventCount:    { type: Number, default: 0 },
  },
  { timestamps: true }
);

analyticsSessionSchema.index({ lastSeenAt: -1 });
analyticsSessionSchema.index({ startedAt: -1 });
analyticsSessionSchema.index({ isBot: 1, startedAt: -1 });
analyticsSessionSchema.index({ visitorId: 1, startedAt: -1 });

export default mongoose.models.AnalyticsSession || mongoose.model('AnalyticsSession', analyticsSessionSchema);
