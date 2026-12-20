import mongoose from 'mongoose';

// The owner has checked a staff/seller match and accepted it (e.g. the
// owner's own stores). Stored per staff member + store + the exact reasons,
// so a new or different match shows again.
const staffMatchReviewSchema = new mongoose.Schema(
  {
    staffUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    store: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    reasonsKey: { type: String, required: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reviewedAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);
staffMatchReviewSchema.index({ staffUser: 1, store: 1 }, { unique: true });

export default mongoose.models.StaffMatchReview || mongoose.model('StaffMatchReview', staffMatchReviewSchema);
