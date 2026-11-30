
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const Stripe = require('stripe');

const app = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

app.use(helmet());
app.use(express.json({ limit: '20kb' }));

// Catálogo oficial: os preços são definidos no servidor.
const PRODUCTS = {
  1: { name: 'Mel da Serra', price: 850 },
  2: { name: 'Queijo Artesanal', price: 1290 },
  3: { name: 'Azeite da Região', price: 1150 },
  4: { name: 'Cesto da Serra', price: 2990 },
  5: { name: 'Sabonete Natural', price: 690 },
  6: { name: 'Chá de Montanha', price: 720 },
  7: { name: 'Vela Aromática', price: 1400 },
  8: { name: 'Cabaz Regional', price: 3990 }
};

app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    store: 'Serra & Raiz'
  });
});

app.post('/api/create-checkout-session', async (req, res) => {
  try {
    const { customer, items, language } = req.body;

    // Validate customer information
    const requiredFields = [
      'name',
      'surname',
      'email',
      'phone',
      'address',
      'postal',
      'city',
      'delivery'
    ];

    if (!customer ||
        requiredFields.some(field =>
          typeof customer[field] !== 'string' ||
          !customer[field].trim()
        )) {
      return res.status(400).json({
        error: 'Please complete all required fields.'
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
      return res.status(400).json({
        error: 'Invalid email address.'
      });
    }

    if (!['local', 'shipping', 'pickup'].includes(customer.delivery)) {
      return res.status(400).json({
        error: 'Invalid delivery method.'
      });
    }

    if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
      return res.status(400).json({
        error: 'Invalid basket.'
      });
    }

    // Rebuild every item using trusted server-side prices.
    const lineItems = [];

    for (const item of items) {
      const product = PRODUCTS[item.id];

      if (!product ||
          !Number.isInteger(item.quantity) ||
          item.quantity < 1 ||
          item.quantity > 50) {
        return res.status(400).json({
          error: 'Invalid product or quantity.'
        });
      }

      lineItems.push({
        price_data: {
          currency: 'eur',
          product_data: {
            name: product.name
          },
          unit_amount: product.price
        },
        quantity: item.quantity
      });
    }

    const baseUrl = process.env.STORE_URL;

    if (!baseUrl || !process.env.STRIPE_SECRET_KEY) {
      throw new Error('Stripe configuration is missing.');
    }

    const isEnglish = language === 'en';

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',

      payment_method_types: ['card'],

      line_items: lineItems,

      customer_email: customer.email,

      billing_address_collection: 'auto',

      phone_number_collection: {
        enabled: true
      },

      metadata: {
        customer_name: `${customer.name} ${customer.surname}`,
        phone: customer.phone,
        address: customer.address,
        postal_code: customer.postal,
        city: customer.city,
        delivery_method: customer.delivery,
        notes: String(customer.notes || '').slice(0, 500)
      },

      success_url:
        `${baseUrl}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,

      cancel_url:
        `${baseUrl}/?payment=cancelled`,

      locale: isEnglish ? 'en' : 'pt'
    });

    res.json({
      url: session.url
    });

  } catch (error) {
    console.error('Stripe checkout error:', error.message);

    res.status(500).json({
      error: 'Unable to create payment session.'
    });
  }
});

// Stripe webhook: verify payment events using the raw request body.
app.post(
  '/api/stripe-webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const signature = req.headers['stripe-signature'];

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error('Webhook signature error:', err.message);
      return res.status(400).send('Invalid signature');
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      console.log('PAYMENT COMPLETED:', {
        session: session.id,
        email: session.customer_email,
        amount: session.amount_total,
        currency: session.currency,
        metadata: session.metadata
      });

      // TODO:
      // 1. Save the order in a database.
      // 2. Send an order confirmation email.
      // 3. Notify the store administrator.
      // 4. Update inventory.
    }

    res.json({ received: true });
  }
);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Serra & Raiz server running on port ${PORT}`);
});
