import mongoose from 'mongoose';

/* =================================
   ADDRESS SCHEMA
================================= */

const addressSchema = new mongoose.Schema(
  {
    _id: false,

    name: String,
    phone: String,
    address1: String,
    address2: String,
    city: String,
    county: String,
    postcode: String,

    country: {
      type: String,
      default: 'GB',
      uppercase: true,
      trim: true,
    },
  },
  { _id: false }
);

/* =================================
   USER SCHEMA
================================= */

const userSchema = new mongoose.Schema(
  {
    /* =================================
       BASIC PROFILE
    ================================= */

    name: {
      type: String,
      required: true,
      trim: true,
    },

    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 20,
      index: true,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    password: {
      type: String,
      required: true,
    },

    /* =================================
       ROLE SYSTEM
    ================================= */

    role: {
      type: String,
      enum: ['user', 'vendor', 'admin'],
      default: 'user',
      required: true,
      index: true,
    },

    /* =================================
       ADMIN TEAM (see utils/adminLevels.js)
       Only meaningful when role is "admin". An admin with no
       level saved (made before levels existed) counts as full.
    ================================= */

    adminLevel: {
      type: String,
      enum: ['support', 'operations', 'finance', 'full', null],
      default: null,
    },
    adminAddedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    adminAddedAt: { type: Date, default: null },

    // Staff identity, used to spot a staff member who also sells under a
    // second account (utils/identityMatch.js). Values are AES-256-GCM
    // blobs; identityKey is an HMAC of name + date of birth. Hidden from
    // every query unless selected with +staffProfile.<field>.
    staffProfile: {
      legalName:   { type: String, default: null, select: false },
      dateOfBirth: { type: String, default: null, select: false },
      phone:       { type: String, default: null, select: false },
      identityKey: { type: String, default: null, select: false, index: true },
      completedAt: { type: Date, default: null },
      updatedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, select: false },
    },

    /* =================================
       ACCOUNT STATUS
    ================================= */

    active: {
      type: Boolean,
      default: true,
    },

    banned: {
      type: Boolean,
      default: false,
    },

    emailVerified: {
      type: Boolean,
      default: false,
    },

    // false only for accounts auto-created by guest checkout, which get an
    // unusable placeholder password hash at creation — flips to true the
    // moment they claim the account (POST /account/set-password or the
    // password-reset email link). Drives which UI/flow applies right now;
    // see guestOrigin below for the *permanent* record of how the account
    // started, which is what the email-verify exemption actually keys on.
    passwordSet: {
      type: Boolean,
      default: true,
    },

    // true only for accounts created by guest checkout, and never flips
    // back — unlike passwordSet, this persists even after the buyer claims
    // the account. Exempts them from the email-verify gate permanently: a
    // completed Stripe payment is a stronger anti-fraud signal than email
    // verification would add, and losing access to their own order history
    // the moment they claim their account would defeat the point of
    // offering guest checkout at all. See middleware/authMiddleware.js.
    guestOrigin: {
      type: Boolean,
      default: false,
    },

    /* =================================
       PROFILE DETAILS
    ================================= */

    avatar: String,
    bio: String,
    phone: String,

    country: {
      type: String,
      default: 'GB',
      uppercase: true,
    },

    // Traffic-source attribution for this registration, captured at
    // signup time from the session's own UTM/referrer (same fields
    // AnalyticsSession stores for visits) — never backfilled for
    // accounts created before this existed, so blank means "predates
    // attribution tracking," not "direct traffic."
    registrationAttribution: {
      trafficSource: { type: String, default: '' },
      referrerDomain: { type: String, default: '' },
      utmSource: { type: String, default: '' },
      utmMedium: { type: String, default: '' },
      utmCampaign: { type: String, default: '' },
    },

    /* =================================
       ADDRESSES
    ================================= */
    defaultShippingAddress: {
      type: addressSchema,
      default: null,
    },

    addresses: {
      type: [addressSchema],
      default: [],
    },

    /* =================================
       SECURITY
    ================================= */

    lastLogin: Date,

    loginAttempts: {
      type: Number,
      default: 0,
    },

    passwordChangedAt: Date,

    // Email change waiting for the new address to click its link.
    pendingEmail: {
      email: String,
      tokenHash: { type: String, select: false, index: true, sparse: true },
      expiresAt: Date,
      requestedAt: Date,
    },

    // "This wasn't me" links mailed to the old address (valid 7 days).
    emailUndo: {
      oldEmail: String,
      tokenHashes: { type: [String], select: false, index: true },
      expiresAt: Date,
    },

    /* =================================
       ANALYTICS (USER SIDE)
    ================================= */

    ordersCount: {
      type: Number,
      default: 0,
    },

    totalSpent: {
      type: Number,
      default: 0,
    },

    /* =================================
       MARKETING / LIFECYCLE EMAILS
    ================================= */

    // Set once the delayed "got stuff to sell?" seller-invite email has
    // been sent — prevents the worker from re-sending it, and doubles as
    // the marker for whether a user has already been through onboarding.
    sellerInviteEmailSentAt: {
      type: Date,
      default: null,
    },

    /* =================================
       FUTURE FLEXIBILITY
    ================================= */

    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,

    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id;

        delete ret._id;
        delete ret.__v;
        delete ret.password;

        return ret;
      },
    },
  }
);

/* =================================
   INDEXES
================================= */

userSchema.index({ username: 1 });
userSchema.index({ email: 1 });
userSchema.index({ role: 1 });

/* =================================
   EXPORT MODEL
================================= */

export default mongoose.models.User || mongoose.model('User', userSchema);
