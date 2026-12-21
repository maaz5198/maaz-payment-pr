# Maaz Store payment checkout

A small full-stack storefront with a React/Vite checkout and an Express/MongoDB API. Product prices and cart totals are calculated by the server. Payment credentials stay on the server; gateway confirmations are verified before an order is marked paid.

## What is included

- Product catalog, cart, email checkout, and browser-local order history.
- Razorpay checkout with INR pricing and server-side HMAC signature verification.
- Stripe Checkout with USD pricing and signed webhook confirmation (plus server-side session verification on return).
- PayPal order creation and server-side capture verification with USD pricing.
- MongoDB order records with `pending`, `paid`, and `failed` states. `refunded` is reserved for a future refund workflow.
- Sample catalog values are independently set in INR and USD in `server/src/products.js`; they are not live currency conversions.

## Run locally

Requirements: Node.js 18+ and a running MongoDB instance.

1. Copy `server/.env.example` to `server/.env` and set `MONGODB_URI`, `CLIENT_URL`, and credentials for the gateways you want to test.
2. From the project root, run `npm install`.
3. Run `npm run dev`.
4. Open `http://localhost:5173`.

The storefront can be browsed without gateway keys. To take real or sandbox payments, configure the selected provider in `server/.env`:

- **Razorpay:** set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`; use test credentials for development.
- **Stripe:** set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. Point a Stripe webhook at `http://localhost:4000/api/payments/stripe/webhook` and subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `checkout.session.async_payment_failed`. For local testing, Stripe CLI can forward events to this endpoint.
- **PayPal:** set `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`; the default `PAYPAL_BASE_URL` targets PayPal sandbox. Use `https://api-m.paypal.com` only with live credentials.

Only the Razorpay key ID is returned to the browser because it is a public checkout identifier. Never put gateway secret keys in the client or commit `.env` files.

## Production notes

This is a payment-flow starter, not a production-ready commerce platform. Add customer authentication and authorization for order history, HTTPS, gateway webhook endpoint registration and monitoring, rate limiting, inventory/tax/shipping rules, and a refund workflow before launch. The current order-history lookup token is a bearer secret kept in browser local storage and is not tied to an authenticated account.
