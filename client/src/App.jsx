import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, loadRazorpay } from './api.js';

const gateways = [
  { id: 'razorpay', name: 'Razorpay', note: 'UPI, cards & net banking', currency: 'INR', icon: 'R' },
  { id: 'stripe', name: 'Stripe', note: 'International cards', currency: 'USD', icon: 'S' },
  { id: 'paypal', name: 'PayPal', note: 'PayPal wallet', currency: 'USD', icon: 'P' }
];
const tokenStorageKey = 'maaz-store-order-tokens';

function formatPrice(minorAmount, currency) {
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2
  }).format(minorAmount / 100);
}

function rememberToken(token) {
  const tokens = JSON.parse(localStorage.getItem(tokenStorageKey) || '[]');
  if (!tokens.includes(token)) {
    localStorage.setItem(tokenStorageKey, JSON.stringify([token, ...tokens].slice(0, 10)));
  }
}

export default function App() {
  const [products, setProducts] = useState([]);
  const [cart, setCart] = useState({});
  const [gateway, setGateway] = useState('razorpay');
  const [email, setEmail] = useState('');
  const [orders, setOrders] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [expandedOrder, setExpandedOrder] = useState(null);
  const selectedGateway = gateways.find((item) => item.id === gateway);
  const cartItems = useMemo(() => Object.entries(cart)
    .map(([productId, quantity]) => ({ productId, quantity }))
    .filter((item) => item.quantity > 0), [cart]);
  const cartCount = cartItems.reduce((sum, item) => sum + item.quantity, 0);
  const total = cartItems.reduce((sum, item) => {
    const product = products.find((entry) => entry.id === item.productId);
    return sum + (product?.prices[selectedGateway.currency] || 0) * item.quantity;
  }, 0);

  const refreshOrders = useCallback(async () => {
    const tokens = JSON.parse(localStorage.getItem(tokenStorageKey) || '[]');
    const results = await Promise.all(tokens.map((token) => api(`/orders/${token}`)));
    setOrders(results.map((result) => result.order));
  }, []);

  useEffect(() => {
    api('/products').then(setProducts).catch((requestError) => setError(requestError.message));
    refreshOrders().catch((requestError) => setError(requestError.message));
  }, [refreshOrders]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const stripeSession = query.get('stripe_session');
    const paypalOrderId = query.get('token');
    const orderToken = query.get('order');

    if (stripeSession) {
      setBusy(true);
      api('/payments/stripe/confirm', {
        method: 'POST',
        body: JSON.stringify({ sessionId: stripeSession })
      }).then(({ order }) => {
        rememberToken(order.token);
        setNotice('Payment confirmed. Your order is on its way.');
        return refreshOrders();
      }).catch((requestError) => {
        setError(requestError.message);
        refreshOrders().catch((refreshError) => setError(refreshError.message));
      }).finally(() => {
        setBusy(false);
        window.history.replaceState({}, '', '/');
      });
    } else if (paypalOrderId && orderToken) {
      setBusy(true);
      api('/payments/paypal/capture', {
        method: 'POST',
        body: JSON.stringify({ token: orderToken, gatewayOrderId: paypalOrderId })
      }).then(({ order }) => {
        rememberToken(order.token);
        setNotice('PayPal payment confirmed. Your order is on its way.');
        return refreshOrders();
      }).catch((requestError) => setError(requestError.message))
        .finally(() => {
          setBusy(false);
          window.history.replaceState({}, '', '/');
        });
    } else if (query.get('payment') === 'cancelled') {
      setNotice('Checkout was cancelled. Your cart is still here.');
      window.history.replaceState({}, '', '/');
    }
  }, [refreshOrders]);

  function updateQuantity(productId, delta) {
    setCart((current) => {
      const quantity = (current[productId] || 0) + delta;
      const next = { ...current };
      if (quantity <= 0) delete next[productId];
      else next[productId] = Math.min(quantity, 20);
      return next;
    });
  }

  async function handleRazorpay() {
    await loadRazorpay();
    const result = await api('/payments/razorpay/create-order', {
      method: 'POST',
      body: JSON.stringify({ email, items: cartItems })
    });
    rememberToken(result.order.token);
    const options = {
      key: result.keyId,
      amount: result.order.amount,
      currency: result.order.currency,
      name: 'Maaz Store',
      description: 'Everyday essentials',
      order_id: result.gatewayOrderId,
      prefill: { email },
      theme: { color: '#315b4c' },
      handler: async (payment) => {
        try {
          const verified = await api('/payments/razorpay/verify', {
            method: 'POST',
            body: JSON.stringify({ token: result.order.token, ...payment })
          });
          completeOrder(verified.order);
        } catch (requestError) {
          setError(requestError.message);
          setBusy(false);
        }
      },
      modal: {
        ondismiss: () => setBusy(false)
      }
    };
    const checkout = new window.Razorpay(options);
    checkout.on('payment.failed', (failure) => {
      const metadata = failure.error?.metadata || {};
      if (metadata.payment_id) {
        api('/payments/razorpay/fail', {
          method: 'POST',
          body: JSON.stringify({
            token: result.order.token,
            gatewayOrderId: result.gatewayOrderId,
            paymentId: metadata.payment_id
          })
        }).then(({ order }) => {
          setError(failure.error?.description || 'Payment failed. You can try again.');
          refreshOrders().catch((requestError) => setError(requestError.message));
          return order;
        }).catch((requestError) => setError(requestError.message))
          .finally(() => setBusy(false));
      } else {
        setError(failure.error?.description || 'Payment failed. You can try again.');
        setBusy(false);
      }
    });
    checkout.open();
  }

  async function handleCheckout(event) {
    event.preventDefault();
    if (!cartItems.length) {
      setError('Add something to your cart first.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (gateway === 'razorpay') {
        await handleRazorpay();
        return;
      }
      const result = await api(`/payments/${gateway}/create-order`, {
        method: 'POST',
        body: JSON.stringify({ email, items: cartItems })
      });
      rememberToken(result.order.token);
      if (gateway === 'stripe') {
        window.location.assign(result.checkoutUrl);
        return;
      }
      const approvalUrl = result.links?.find((link) => link.rel === 'approve')?.href;
      if (!approvalUrl) throw new Error('PayPal did not return an approval link.');
      window.location.assign(approvalUrl);
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }

  function completeOrder(order) {
    rememberToken(order.token);
    setCart({});
    setEmail('');
    setNotice('Payment confirmed. Your order is on its way.');
    setBusy(false);
    refreshOrders().catch((requestError) => setError(requestError.message));
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  return (
    <main>
      <header className="topbar">
        <a className="brand" href="#" aria-label="Maaz Store home"><span className="brand-mark">m.</span> maaz store</a>
        <a href="#checkout" className="bag-link">Your bag <span>{cartCount}</span></a>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">Good things, made to last</p>
          <h1>Small details.<br /><em>Better every day.</em></h1>
          <p className="hero-note">Thoughtful objects for home, work, and the in-between.</p>
          <a className="text-link" href="#shop">Explore the collection <span>↘</span></a>
        </div>
        <div className="hero-art" aria-hidden="true">
          <div className="sun"></div><div className="art-shape shape-one"></div>
          <div className="art-shape shape-two"></div><div className="art-vase">✿</div>
          <span className="art-caption">OBJECTS FOR<br />SLOWER LIVING</span>
        </div>
        <div className="hero-index">01 — 04</div>
      </section>

      <section className="shop-section" id="shop">
        <div className="section-heading">
          <div><p className="eyebrow">The collection</p><h2>Everyday favourites</h2></div>
          <p>Designed with care. Made to be used.</p>
        </div>
        <div className="product-grid">
          {products.map((product, index) => (
            <article className="product-card" key={product.id}>
              <div className={`product-art product-art-${index + 1}`}>
                <span>{product.emoji}</span>
                <button className="add-button" onClick={() => updateQuantity(product.id, 1)} aria-label={`Add ${product.name} to bag`}>+</button>
              </div>
              <div className="product-info">
                <div><h3>{product.name}</h3><p>{product.description}</p></div>
                <strong>{formatPrice(product.prices[selectedGateway.currency], selectedGateway.currency)}</strong>
              </div>
              {cart[product.id] > 0 && (
                <div className="quantity-control">
                  <button onClick={() => updateQuantity(product.id, -1)} aria-label={`Remove one ${product.name}`}>−</button>
                  <span>{cart[product.id]} in bag</span>
                  <button onClick={() => updateQuantity(product.id, 1)} aria-label={`Add one ${product.name}`}>+</button>
                </div>
              )}
            </article>
          ))}
        </div>
      </section>

      <section className="checkout-section" id="checkout">
        <div className="checkout-intro">
          <p className="eyebrow">Ready when you are</p>
          <h2>Checkout, <em>made simple.</em></h2>
          <p>Choose the payment option that works for you. We’ll take care of the rest.</p>
          <div className="secure-note"><span>✓</span> Secure payment. Your details stay protected.</div>
        </div>
        <form className="checkout-card" onSubmit={handleCheckout}>
          <div className="checkout-title"><h3>Your bag</h3><span>{cartCount} {cartCount === 1 ? 'item' : 'items'}</span></div>
          {cartItems.length === 0 ? (
            <p className="empty-cart">Your bag is waiting for something lovely.</p>
          ) : cartItems.map((item) => {
            const product = products.find((entry) => entry.id === item.productId);
            return (
              <div className="cart-line" key={item.productId}>
                <span>{product?.name} <small>× {item.quantity}</small></span>
                <strong>{formatPrice((product?.prices[selectedGateway.currency] || 0) * item.quantity, selectedGateway.currency)}</strong>
              </div>
            );
          })}
          <div className="cart-total"><span>Total</span><strong>{formatPrice(total, selectedGateway.currency)}</strong></div>
          <label className="field-label" htmlFor="email">Email address</label>
          <input id="email" type="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} required />
          <fieldset className="gateway-field">
            <legend>Choose payment method</legend>
            <div className="gateway-options">
              {gateways.map((option) => (
                <button
                  type="button"
                  className={`gateway-option ${gateway === option.id ? 'selected' : ''}`}
                  key={option.id}
                  onClick={() => setGateway(option.id)}
                  aria-pressed={gateway === option.id}
                >
                  <span className={`gateway-icon ${option.id}`}>{option.icon}</span>
                  <span className="gateway-label"><strong>{option.name}</strong><small>{option.note}</small></span>
                  <span className="radio-dot"></span>
                </button>
              ))}
            </div>
          </fieldset>
          {error && <p className="message error-message" role="alert">{error}</p>}
          {notice && <p className="message success-message" role="status">{notice}</p>}
          <button className="pay-button" type="submit" disabled={busy || cartItems.length === 0}>
            {busy ? 'Connecting securely…' : `Continue with ${selectedGateway.name}`}
            {!busy && <span>↗</span>}
          </button>
          <p className="checkout-footnote">By continuing, you agree to our terms and privacy policy.</p>
        </form>
      </section>

      <section className="orders-section">
        <div className="section-heading">
          <div><p className="eyebrow">Your account</p><h2>Order history</h2></div>
          <p>Recent orders placed on this device.</p>
        </div>
        {orders.length === 0 ? (
          <p className="empty-history">Your orders will appear here after checkout.</p>
        ) : (
          <div className="orders-list">
            {orders.map((order) => (
              <article className="order-card" key={order.token}>
                <button className="order-summary" onClick={() => setExpandedOrder(expandedOrder === order.token ? null : order.token)}>
                  <span className={`status-dot ${order.status}`}></span>
                  <span className="order-description">{order.items.map((item) => `${item.name} × ${item.quantity}`).join(', ')}<small>{new Date(order.createdAt).toLocaleDateString()} · {order.gateway}</small></span>
                  <strong>{formatPrice(order.amount, order.currency)}</strong>
                  <span className="order-status">{order.status}</span>
                </button>
                {expandedOrder === order.token && <p className="order-detail">Payment reference: {order.paymentId || 'Awaiting payment confirmation'}</p>}
              </article>
            ))}
          </div>
        )}
      </section>

      <footer><a className="brand" href="#"><span className="brand-mark">m.</span> maaz store</a><span>Made for everyday living. © 2025</span></footer>
    </main>
  );
}
