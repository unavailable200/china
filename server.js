
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const Stripe = require('stripe');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');

const app = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const db = new Database('serra-raiz.db');

app.use(helmet({
  contentSecurityPolicy: false
}));

// Product catalogue: prices in EUR cents.
const PRODUCTS = {
  1: { name: 'Cork Everyday Bag', pt: 'Mala de Cortiça', price: 3800, weight: 0.65 },
  2: { name: 'Handmade Ceramic Vase', pt: 'Jarra de Cerâmica', price: 3200, weight: 1.10 },
  3: { name: 'Serra Wool Throw', pt: 'Manta de Lã da Serra', price: 7500, weight: 1.80 },
  4: { name: 'Portuguese Cork Wallet', pt: 'Carteira de Cortiça', price: 2400, weight: 0.20 },
  5: { name: 'Artisan Ceramic Bowl', pt: 'Taça Artesanal', price: 2600, weight: 0.80 },
  6: { name: 'Portuguese Linen Cushion', pt: 'Almofada de Linho', price: 3400, weight: 0.55 },
  7: { name: 'Cork Gift Set', pt: 'Conjunto de Cortiça', price: 4500, weight: 0.75 },
  8: { name: 'Handcrafted Home Decor', pt: 'Decoração Artesanal', price: 4200, weight: 1.20 }
};

const CURRENCIES = ['eur', 'gbp', 'brl'];

const COUNTRIES = {
  PT: 'EU',
  IE: 'EU', FR: 'EU', DE: 'EU', ES: 'EU',
  IT: 'EU', NL: 'EU', BE: 'EU', LU: 'EU',
  AT: 'EU', FI: 'EU', GR: 'EU', PL: 'EU',
  CZ: 'EU', SK: 'EU', SI: 'EU', HR: 'EU',
  HU: 'EU', RO: 'EU', BG: 'EU', DK: 'EU',
  SE: 'EU', EE: 'EU', LV: 'EU', LT: 'EU',
  CY: 'EU', MT: 'EU',

  GB: 'UK',

  CH: 'EUROPE',
  NO: 'EUROPE',
  IS: 'EUROPE',

  US: 'AMERICAS',
  CA: 'AMERICAS',
  BR: 'AMERICAS',
  MX: 'AMERICAS',
  AR: 'AMERICAS',
  CL: 'AMERICAS',
  CO: 'AMERICAS',

  AU: 'WORLD',
  NZ: 'WORLD',
  JP: 'WORLD',
  SG: 'WORLD',
  AE: 'WORLD',
  ZA: 'WORLD'
};

// Initial shipping configuration in EUR.
// These are editable estimates, not live carrier quotations.
const SHIPPING = {
  EU:      { base: 1200, perKg: 350, estimate: '3–8 business days' },
  UK:      { base: 1800, perKg: 450, estimate: '4–10 business days' },
  EUROPE:  { base: 2200, perKg: 500, estimate: '5–12 business days' },
  AMERICAS:{ base: 3200, perKg: 700, estimate: '8–18 business days' },
  WORLD:   { base: 3800, perKg: 800, estimate: '10–25 business days' }
};

// Database.
db.exec(`
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  stripe_session TEXT UNIQUE,
  email TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  postal TEXT NOT NULL,
  country TEXT NOT NULL,
  phone TEXT NOT NULL,
  currency TEXT NOT NULL,
  product_total INTEGER NOT NULL,
  shipping_total INTEGER NOT NULL,
  grand_total INTEGER NOT NULL,
  items TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  tracking_number TEXT,
  carrier TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
`);

const insertOrder = db.prepare(`
INSERT INTO orders (
  id, stripe_session, email, customer_name,
  address, city, postal, country, phone,
  currency, product_total, shipping_total,
  grand_total, items, status, payment_status,
  created_at, notes
) VALUES (
  @id, @stripe_session, @email, @customer_name,
  @address, @city, @postal, @country, @phone,
  @currency, @product_total, @shipping_total,
  @grand_total, @items, 'pending', 'unpaid',
  @created_at, @notes
)
`);

const findOrder = db.prepare(
  'SELECT * FROM orders WHERE id = ?'
);

const markPaid = db.prepare(`
UPDATE orders
SET payment_status = 'paid',
    status = 'processing',
    paid_at = ?
WHERE id = ?
`);

const updateShipping = db.prepare(`
UPDATE orders
SET status = ?,
    tracking_number = ?,
    carrier = ?
WHERE id = ?
`);

function roundMoney(value) {
  return Math.round(value);
}

function calculateProducts(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    throw new Error('Invalid basket');
  }

  let total = 0;
  let weight = 0;

  const normalized = items.map(item => {
    const product = PRODUCTS[item.id];

    if (!product ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 30) {
      throw new Error('Invalid product or quantity');
    }

    total += product.price * item.quantity;
    weight += product.weight * item.quantity;

    return {
      id: Number(item.id),
      quantity: item.quantity,
      name: product.name,
      unit_price_eur: product.price
    };
  });

  return { total, weight, items: normalized };
}

function calculateShipping(country, weight) {
  const zone = COUNTRIES[country];

  if (!zone) {
    throw new Error('Destination not configured for shipping');
  }

  const config = SHIPPING[zone];

  const shipping = config.base +
    Math.ceil(weight) * config.perKg;

  return {
    zone,
    shipping: roundMoney(shipping),
    estimate: config.estimate
  };
}

// Exchange rates: EUR is the base currency.
// Uses the Frankfurter public exchange-rate API.
let fxCache = {
  date: null,
  rates: { EUR: 1 },
  updatedAt: 0
};

async function getExchangeRates() {
  const now = Date.now();

  if (now - fxCache.updatedAt < 60 * 60 * 1000) {
    return fxCache.rates;
  }

  const response = await fetch(
    'https://api.frankfurter.app/latest?from=EUR&to=GBP,BRL'
  );

  if (!response.ok) {
    throw new Error('Exchange-rate service unavailable');
  }

  const data = await response.json();

  fxCache = {
    date: data.date,
    rates: { EUR: 1, ...data.rates },
    updatedAt: now
  };

  return fxCache.rates;
}

async function convertEUR(cents, currency) {
  const rates = await getExchangeRates();
  const rate = rates[currency.toUpperCase()];

  if (!rate) {
    throw new Error('Currency unavailable');
  }

  return roundMoney(cents * rate);
}

function adminAuth(req, res, next) {
  const token = req.headers.authorization;

  if (!process.env.ADMIN_TOKEN ||
      token !== `Bearer ${process.env.ADMIN_TOKEN}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

// Stripe webhook must be declared BEFORE express.json().
app.post(
  '/api/stripe-webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers['stripe-signature'],
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (error) {
      console.error('Webhook verification:', error.message);
      return res.status(400).send('Invalid webhook');
    }

    const alreadyReceived = db.prepare(
      'SELECT id FROM webhook_events WHERE id = ?'
    ).get(event.id);

    if (alreadyReceived) {
      return res.json({ received: true });
    }

    const processEvent = db.transaction(() => {
      db.prepare(`
        INSERT INTO webhook_events (id, received_at)
        VALUES (?, ?)
      `).run(event.id, new Date().toISOString());

      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const orderId = session.metadata?.order_id;

        if (orderId && session.payment_status === 'paid') {
          markPaid.run(new Date().toISOString(), orderId);
        }
      }

      if (event.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data.object;
        const orderId = session.metadata?.order_id;

        if (orderId) {
          markPaid.run(new Date().toISOString(), orderId);
        }
      }

      if (event.type === 'checkout.session.async_payment_failed') {
        const session = event.data.object;
        const orderId = session.metadata?.order_id;

        if (orderId) {
          db.prepare(`
            UPDATE orders
            SET payment_status = 'failed',
                status = 'payment_failed'
            WHERE id = ?
          `).run(orderId);
        }
      }
    });

    try {
      processEvent();
      res.json({ received: true });
    } catch (error) {
      console.error('Webhook processing:', error);
      res.status(500).send('Webhook processing failed');
    }
  }
);

app.use(express.json({ limit: '30kb' }));

// Product prices for selected currency.
app.get('/api/catalog', async (req, res) => {
  try {
    const currency = String(req.query.currency || 'eur').toLowerCase();

    if (!CURRENCIES.includes(currency)) {
      return res.status(400).json({ error: 'Invalid currency' });
    }

    const products = await Promise.all(
      Object.entries(PRODUCTS).map(async ([id, p]) => ({
        id: Number(id),
        amount: await convertEUR(p.price, currency)
      }))
    );

    res.json({ currency, products });
  } catch (error) {
    res.status(503).json({
      error: 'Currency conversion unavailable'
    });
  }
});

// Shipping quote.
app.post('/api/shipping-quote', async (req, res) => {
  try {
    const { country, currency, items } = req.body;

    if (!CURRENCIES.includes(currency)) {
      return res.status(400).json({ error: 'Invalid currency' });
    }

    const basket = calculateProducts(items);
    const delivery = calculateShipping(country, basket.weight);

    const shippingConverted = await convertEUR(
      delivery.shipping,
      currency
    );

    const productsConverted = await convertEUR(
      basket.total,
      currency
    );

    res.json({
      shipping: shippingConverted,
      products: productsConverted,
      total: shippingConverted + productsConverted,
      weight: basket.weight,
      estimate: delivery.estimate,
      currency
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Create Stripe checkout session.
app.post('/api/create-checkout-session', async (req, res) => {
  let orderId;

  try {
    const { customer, currency, items, language } = req.body;

    if (!customer ||
        !CURRENCIES.includes(currency) ||
        !['pt', 'en'].includes(language)) {
      return res.status(400).json({ error: 'Invalid checkout data' });
    }

    const required = [
      'name', 'surname', 'email', 'phone',
      'country', 'address', 'postal', 'city'
    ];

    for (const field of required) {
      if (typeof customer[field] !== 'string' ||
          !customer[field].trim() ||
          customer[field].length > 160) {
        return res.status(400).json({
          error: `Invalid field: ${field}`
        });
      }
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
      return res.status(400).json({ error: 'Invalid email' });
    }

    const country = customer.country.toUpperCase();

    const basket = calculateProducts(items);
    const delivery = calculateShipping(country, basket.weight);

    const rates = await getExchangeRates();
    const rate = rates[currency.toUpperCase()];

    if (!rate) {
      throw new Error('Currency unavailable');
    }

    const productTotal = await convertEUR(
      basket.total, currency
    );

    const shippingTotal = await convertEUR(
      delivery.shipping, currency
    );

    const grandTotal = productTotal + shippingTotal;

    orderId = crypto.randomUUID();

    const order = {
      id: orderId,
      stripe_session: null,
      email: customer.email.trim().toLowerCase(),
      customer_name: `${customer.name} ${customer.surname}`,
      address: customer.address.trim(),
      city: customer.city.trim(),
      postal: customer.postal.trim(),
      country,
      phone: customer.phone.trim(),
      currency,
      product_total: productTotal,
      shipping_total: shippingTotal,
      grand_total: grandTotal,
      items: JSON.stringify(basket.items),
      created_at: new Date().toISOString(),
      notes: String(customer.notes || '').slice(0, 500)
    };

    // Save pending order before sending customer to Stripe.
    insertOrder.run(order);

    const lineItems = [];

    for (const item of basket.items) {
      lineItems.push({
        price_data: {
          currency,
          unit_amount: await convertEUR(
            item.unit_price_eur,
            currency
          ),
          product_data: {
            name: item.name,
            metadata: {
              product_id: String(item.id)
            }
          }
        },
        quantity: item.quantity
      });
    }

    // Add shipping as a separate Stripe line item.
    lineItems.push({
      price_data: {
        currency,
        unit_amount: shippingTotal,
        product_data: {
          name: 'International shipping'
        }
      },
      quantity: 1
    });

    const baseUrl = process.env.STORE_URL;

    if (!baseUrl) {
      throw new Error('STORE_URL is missing');
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      customer_email: order.email,
      billing_address_collection: 'required',
      phone_number_collection: { enabled: true },
      shipping_address_collection: {
        allowed_countries: [country]
      },
      metadata: {
        order_id: orderId
      },
      success_url:
        `${baseUrl}/?payment=success&order=${orderId}`,
      cancel_url:
        `${baseUrl}/?payment=cancelled`,
      locale: language,
      submit_type: 'pay'
    });

    db.prepare(`
      UPDATE orders
      SET stripe_session = ?
      WHERE id = ?
    `).run(session.id, orderId);

    res.json({ url: session.url });

  } catch (error) {
    console.error('Checkout:', error.message);

    if (orderId) {
      db.prepare(`
        UPDATE orders
        SET status = 'checkout_error'
        WHERE id = ?
      `).run(orderId);
    }

    res.status(500).json({
      error: 'Could not create checkout session'
    });
  }
});

// Private administration: list orders.
app.get('/api/admin/orders', adminAuth, (req, res) => {
  const orders = db.prepare(`
    SELECT * FROM orders
    ORDER BY created_at DESC
    LIMIT 200
  `).all();

  res.json(orders.map(order => ({
    ...order,
    items: JSON.parse(order.items)
  })));
});

// Private administration: update delivery.
app.patch('/api/admin/orders/:id/shipping', adminAuth, (req, res) => {
  const { status, tracking_number, carrier } = req.body;

  const allowedStatuses = [
    'processing',
    'packed',
    'shipped',
    'delivered',
    'cancelled'
  ];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const order = findOrder.get(req.params.id);

  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  if (status !== 'cancelled' &&
      order.payment_status !== 'paid') {
    return res.status(400).json({
      error: 'Order has not been paid'
    });
  }

  updateShipping.run(
    status,
    String(tracking_number || '').slice(0, 150),
    String(carrier || '').slice(0, 80),
    req.params.id
  );

  res.json({ success: true });
});

// Basic health check.
app.get('/api/health', (req, res) => {
  res.json({ status: 'online', store: 'Serra & Raiz' });
});

// Serve the storefront.
app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Serra & Raiz running on port ${PORT}`);
});
