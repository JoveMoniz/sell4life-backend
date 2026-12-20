import mongoose from 'mongoose';

/* ======================================================
   ADMIN ACTIVITY LOG
   One entry per successful admin change (anything but a read), written
   by adminMiddleware. Records who did it, at what level, and which
   action — not the request body, which may hold personal data.
   Kept for 2 years.
====================================================== */
const adminAuditSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    email: { type: String, default: '' },
    level: { type: String, default: '' },
    method: { type: String, required: true },
    path: { type: String, required: true },
    status: { type: Number },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

adminAuditSchema.index({ createdAt: -1 });
adminAuditSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 365 * 24 * 3600, name: 'ttl_2y' });

export default mongoose.models.AdminAudit || mongoose.model('AdminAudit', adminAuditSchema);
