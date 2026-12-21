import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import Razorpay from 'razorpay';
import Stripe from 'stripe';
import Order from './models/Order.js';
import { products } from './products.js';

const app = express();
const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
const currencies = { razorpay: 'INR', stripe: 'USD', paypal: 'USD' };
const stripeClient = () => {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('Stripe is not configured on the server.');
  return new Stripe(process.env.STRIPE_SECRET_KEY);
};
const razorpayClient = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error('Razorpay is not configured on the server.');
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
  });
};

app.use(cors({ origin: clientUrl }));

app.post('/api/payments/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res, next) => {
  try {
    if (!process.env.STRIPE_WEBHOOK_SECRET) {
      return res.status(503).send('Stripe webhook is not configured.');
    }
    const event = stripeClient().webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object;
      if (session.payment_status === 'paid' || event.type === 'checkout.session.async_payment_succeeded') {
        const order = await Order.findOne({
          _id: session.metadata?.orderId,
          gateway: 'stripe',
          checkoutSessionId: session.id,
          status: 'pending'
        });
        if (order && session.amount_total === order.amount && session.currency?.toUpperCase() === order.currency) {
          order.status = 'paid';
          order.paymentId = session.payment_intent;
          order.gatewayOrderId = session.id;
          await order.save();
        }
      }
    }
    if (event.type === 'checkout.session.async_payment_failed') {
      const session = event.data.object;
      await Order.findOneAndUpdate(
        {
          _id: session.metadata?.orderId,
          gateway: 'stripe',
          checkoutSessionId: session.id,
          status: 'pending'
        },
        { status: 'failed', gatewayOrderId: session.id }
      );
    }
    res.json({ received: true });
  } catch (error) {
    next(error);
  }
});

app.use(express.json({ limit: '32kb' }));

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/products', (_req, res) => res.json(products));

function publicOrder(order) {
  return {
    token: order.lookupToken,
    email: order.customerEmail,
    gateway: order.gateway,
    currency: order.currency,
    items: order.items,
    amount: order.amount,
    status: order.status,
    paymentId: order.paymentId || null,
    createdAt: order.createdAt
  };
}

function orderItems(cart, currency) {
  if (!Array.isArray(cart) || cart.length < 1 || cart.length > 30) {
    throw Object.assign(new Error('Add between 1 and 30 products to your cart.'), { status: 400 });
  }
  const items = cart.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw Object.assign(new Error('Your cart contains an invalid product or quantity.'), { status: 400 });
    }
    const { productId, quantity } = entry;
    const product = products.find((item) => item.id === productId);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw Object.assign(new Error('Your cart contains an invalid product or quantity.'), { status: 400 });
    }
    return {
      productId: product.id,
      name: product.name,
      quantity,
      unitAmount: product.prices[currency]
    };
  });
  return { items, amount: items.reduce((sum, item) => sum + item.unitAmount * item.quantity, 0) };
}

function validateEmail(email) {
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw Object.assign(new Error('Enter a valid email address.'), { status: 400 });
  }
  return email.trim().toLowerCase();
}

app.post('/api/payments/:gateway/create-order', async (req, res, next) => {
  let order;
  try {
    const { gateway } = req.params;
    const currency = currencies[gateway];
    if (!currency) return res.status(400).json({ error: 'Choose Razorpay, Stripe, or PayPal.' });
    const body = req.body || {};
    const email = validateEmail(body.email);
    const { items, amount } = orderItems(body.items, currency);
    order = await Order.create({
      lookupToken: crypto.randomBytes(24).toString('hex'),
      customerEmail: email,
      gateway,
      currency,
      items,
      amount
    });

    if (gateway === 'razorpay') {
      const razorpayOrder = await razorpayClient().orders.create({
        amount,
        currency,
        receipt: order.id
      });
      order.gatewayOrderId = razorpayOrder.id;
      await order.save();
      return res.status(201).json({
        order: publicOrder(order),
        gatewayOrderId: razorpayOrder.id,
        keyId: process.env.RAZORPAY_KEY_ID
      });
    }

    if (gateway === 'stripe') {
      const session = await stripeClient().checkout.sessions.create({
        mode: 'payment',
        customer_email: email,
        line_items: items.map((item) => ({
          quantity: item.quantity,
          price_data: {
            currency: currency.toLowerCase(),
            unit_amount: item.unitAmount,
            product_data: { name: item.name }
          }
        })),
        metadata: { orderId: order.id },
        success_url: `${clientUrl}/?stripe_session={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/?payment=cancelled&order=${order.lookupToken}`
      });
      order.gatewayOrderId = session.id;
      order.checkoutSessionId = session.id;
      await order.save();
      return res.status(201).json({ order: publicOrder(order), checkoutUrl: session.url });
    }

    const accessToken = await paypalAccessToken();
    const paypalOrder = await paypalRequest(accessToken, '/v2/checkout/orders', {
      method: 'POST',
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [{
          reference_id: order.id,
          amount: { currency_code: currency, value: (amount / 100).toFixed(2) },
          description: 'Maaz Store order'
        }],
        application_context: {
          brand_name: 'Maaz Store',
          user_action: 'PAY_NOW',
          return_url: `${clientUrl}/?order=${order.lookupToken}`,
          cancel_url: `${clientUrl}/?payment=cancelled&order=${order.lookupToken}`
        }
      })
    });
    order.gatewayOrderId = paypalOrder.id;
    await order.save();
    res.status(201).json({
      order: publicOrder(order),
      gatewayOrderId: paypalOrder.id,
      links: paypalOrder.links
    });
  } catch (error) {
    if (order && order.status === 'pending' && !order.gatewayOrderId) {
      await Order.findByIdAndUpdate(order.id, { status: 'failed' });
    }
    next(error);
  }
});

app.post('/api/payments/razorpay/verify', async (req, res, next) => {
  try {
    const { token, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!process.env.RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay is not configured on the server.');
    }
    const order = await Order.findOne({ lookupToken: token, gateway: 'razorpay' });
    if (!order || order.gatewayOrderId !== razorpay_order_id) {
      return res.status(400).json({ error: 'Payment order was not found.' });
    }
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    const actual = Buffer.from(razorpay_signature || '', 'hex');
    const expected = Buffer.from(expectedSignature, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      return res.status(400).json({ error: 'Payment signature verification failed.' });
    }
    if (order.status !== 'paid') {
      order.status = 'paid';
      order.paymentId = razorpay_payment_id;
      await order.save();
    }
    res.json({ order: publicOrder(order) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/payments/razorpay/fail', async (req, res, next) => {
  try {
    const { token, paymentId, gatewayOrderId } = req.body || {};
    const order = await Order.findOne({ lookupToken: token, gateway: 'razorpay' });
    if (!order || order.gatewayOrderId !== gatewayOrderId || typeof paymentId !== 'string') {
      return res.status(400).json({ error: 'Payment order was not found.' });
    }
    const payment = await razorpayClient().payments.fetch(paymentId);
    if (payment.order_id !== order.gatewayOrderId || payment.status !== 'failed') {
      return res.status(409).json({ error: 'Razorpay has not confirmed a failed payment.' });
    }
    if (order.status === 'pending') {
      order.status = 'failed';
      order.paymentId = paymentId;
      await order.save();
    }
    res.json({ order: publicOrder(order) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/payments/stripe/confirm', async (req, res, next) => {
  try {
    const sessionId = req.body?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
      return res.status(400).json({ error: 'A valid Stripe session is required.' });
    }
    const session = await stripeClient().checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== 'paid' || !session.metadata?.orderId) {
      return res.status(409).json({ error: 'Stripe has not confirmed this payment yet.' });
    }
    const order = await Order.findOne({
      _id: session.metadata.orderId,
      gateway: 'stripe',
      checkoutSessionId: session.id
    });
    if (!order) return res.status(404).json({ error: 'Payment order was not found.' });
    if (session.amount_total !== order.amount || session.currency?.toUpperCase() !== order.currency) {
      return res.status(409).json({ error: 'Stripe payment details did not match the order.' });
    }
    if (order.status === 'paid') return res.json({ order: publicOrder(order) });
    if (order.status !== 'pending') {
      return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
    }
    order.status = 'paid';
    order.paymentId = session.payment_intent;
    await order.save();
    res.json({ order: publicOrder(order) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/payments/paypal/capture', async (req, res, next) => {
  try {
    const { token, gatewayOrderId } = req.body || {};
    const order = await Order.findOne({ lookupToken: token, gateway: 'paypal' });
    if (!order || order.gatewayOrderId !== gatewayOrderId) {
      return res.status(400).json({ error: 'Payment order was not found.' });
    }
    if (order.status === 'paid') return res.json({ order: publicOrder(order) });
    const accessToken = await paypalAccessToken();
    const capture = await paypalRequest(accessToken, `/v2/checkout/orders/${encodeURIComponent(gatewayOrderId)}/capture`, {
      method: 'POST',
      headers: { 'PayPal-Request-Id': `capture-${gatewayOrderId}` },
      body: JSON.stringify({})
    });
    const completedCapture = capture.purchase_units
      ?.filter((unit) => unit.reference_id === order.id)
      .flatMap((unit) => unit.payments?.captures || [])
      .find((payment) => payment.status === 'COMPLETED');
    if (
      capture.status !== 'COMPLETED'
      || !completedCapture
      || completedCapture.amount?.currency_code !== order.currency
      || Math.round(Number(completedCapture.amount?.value) * 100) !== order.amount
    ) {
      return res.status(409).json({ error: 'PayPal has not confirmed this payment.' });
    }
    order.status = 'paid';
    order.paymentId = completedCapture.id;
    await order.save();
    res.json({ order: publicOrder(order) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/orders/:token', async (req, res, next) => {
  try {
    const order = await Order.findOne({ lookupToken: req.params.token });
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    res.json({ order: publicOrder(order) });
  } catch (error) {
    next(error);
  }
});

async function paypalAccessToken() {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) {
    throw new Error('PayPal is not configured on the server.');
  }
  const baseUrl = process.env.PAYPAL_BASE_URL || 'https://api-m.sandbox.paypal.com';
  const response = await fetch(`${baseUrl}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description || 'Could not authenticate with PayPal.');
  return data.access_token;
}

async function paypalRequest(accessToken, path, options) {
  const baseUrl = process.env.PAYPAL_BASE_URL || 'https://api-m.sandbox.paypal.com';
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'PayPal request failed.');
  return data;
}

app.use((error, _req, res, _next) => {
  console.error(error);
  const status = error.status || (error.type === 'StripeSignatureVerificationError' ? 400 : 500);
  res.status(status).json({ error: status === 500 ? 'Payment request failed. Check server configuration and try again.' : error.message });
});

export default app;
