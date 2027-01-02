// ======================================================
// SERIAL PHOTOS — evidence for the serial number of the exact unit a seller
// shipped (role 'seller') and, later, the one a buyer says they're returning
// (role 'buyer'). Stored here (shrunk JPEG/PNG/WebP, a few hundred KB) rather
// than on Cloudinary: Cloudinary links are public, and serial numbers are
// private (see Product.serialNumber). Served only to the seller who owns the
// item and to admins, through authenticated routes.
// ======================================================
import mongoose from 'mongoose';

const serialPhotoSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    role: { type: String, enum: ['seller', 'buyer'], required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    mime: { type: String, enum: ['image/jpeg', 'image/png', 'image/webp'], required: true },
    size: { type: Number, required: true },
    data: { type: Buffer, required: true, select: false },
    // What the automatic reader saw, kept for disputes ("the photo said X").
    aiRead: { type: String, default: '' },
  },
  { timestamps: true }
);

export default mongoose.models.SerialPhoto || mongoose.model('SerialPhoto', serialPhotoSchema);
