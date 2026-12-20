import mongoose from 'mongoose';

// An invitation to join the admin team. The emailed link carries a random
// token; only its SHA-256 hash is stored, so a database leak can't be used
// to accept an invitation. Kept after use as a record of who invited whom.
const adminInviteSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    level: { type: String, required: true, enum: ['support', 'operations', 'finance', 'full'] },
    tokenHash: { type: String, required: true, unique: true },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, required: true },
    sentCount: { type: Number, default: 1 },
    lastSentAt: { type: Date, default: Date.now },
    acceptedAt: { type: Date, default: null },
    acceptedUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

export default mongoose.models.AdminInvite || mongoose.model('AdminInvite', adminInviteSchema);
