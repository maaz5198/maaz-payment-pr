import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema({
  lookupToken: { type: String, required: true, unique: true, index: true },
  customerEmail: { type: String, required: true, lowercase: true, trim: true },
  gateway: { type: String, enum: ['razorpay', 'stripe', 'paypal'], required: true },
  currency: { type: String, enum: ['INR', 'USD'], required: true },
  items: [{
    productId: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    unitAmount: { type: Number, required: true, min: 0 }
  }],
  amount: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending' },
  gatewayOrderId: String,
  paymentId: String,
  checkoutSessionId: String
}, { timestamps: true });

export default mongoose.model('Order', orderSchema);
