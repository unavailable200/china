
const { onCall, onRequest, HttpsError } =
  require("firebase-functions/v2/https");

const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const Stripe = require("stripe");

admin.initializeApp();

const db = admin.firestore();

const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");

const PRODUCTS = {
  "cork-bag": {
    name: "Portuguese Cork Tote Bag",
    price: 4990,
    weight: 0.45
  },
  "ceramic-vase": {
    name: "Handcrafted Ceramic Vase",
    price: 3800,
    weight: 1.1
  },
  "wool-throw": {
    name: "Woven Wool Throw",
    price: 7900,
    weight: 1.5
  },
  "cork-wallet": {
    name: "Natural Cork Wallet",
    price: 2450,
    weight: 0.15
  },
  "ceramic-bowl": {
    name: "Artisan Ceramic Bowl",
    price: 2900,
    weight: 0.8
  },
  "linen-cushion": {
    name: "Portuguese Linen Cushion",
    price: 3400,
    weight: 0.6
  },
  "cork-coasters": {
    name: "Cork Table Coasters Set",
    price: 1600,
    weight: 0.3
  },
  "gift-box": {
    name: "Portuguese Gift Box",
    price: 4200,
    weight: 0.9
  },
  "azulejo": {
    name: "Decorative Tile Inspired Art",
    price: 2200,
    weight: 0.5
  },
  "cork-jewellery": {
    name: "Cork Jewellery Gift",
    price: 1990,
    weight: 0.1
  },
  "serving-board": {
    name: "Olive Wood Serving Board",
    price: 3200,
    weight: 1.0
  },
  "woven-basket": {
    name: "Handwoven Market Basket",
    price: 3600,
    weight: 0.8
  }
};

const SUPPORTED_COUNTRIES = [
  "PT", "ES", "FR", "DE", "IT", "NL", "BE", "LU",
  "AT", "IE", "FI", "SE", "DK", "PL", "CZ", "GR",
  "GB", "CH", "NO", "IS",
  "US", "CA", "BR", "MX", "AR", "CL", "CO",
  "AU", "NZ", "JP", "SG", "AE", "ZA"
];

const COUNTRY_CURRENCY = {
  GB: "gbp",
  BR: "brl"
};

const SHIPPING = {
  EU: { base: 850, perKg: 250 },
  UK: { base: 1200, perKg: 350 },
  EUROPE: { base: 1500, perKg: 400 },
  AMERICAS: { base: 2200, perKg: 650 },
  WORLD: { base: 2800, perKg: 800 }
};

function shippingZone(country) {
  if (["PT", "ES", "FR", "DE", "IT", "NL", "BE", "LU",
       "AT", "IE", "FI", "SE", "DK", "PL", "CZ", "GR"].includes(country)) {
    return "EU";
  }

  if (country === "GB") return "UK";

  if (["CH", "NO", "IS"].includes(country)) return "EUROPE";

  if (["US", "CA", "BR", "MX", "AR", "CL", "CO"].includes(country)) {
    return "AMERICAS";
  }

  return "WORLD";
}

async function getRates() {
  const ref = db.collection("settings").doc("exchangeRates");
  const cached = await ref.get();

  if (cached.exists) {
    const data = cached.data();
    const age = Date.now() - data.updatedAt;

    if (age < 60 * 60 * 1000) {
      return data.rates;
    }
  }

  const response = await fetch(
    "https://api.frankfurter.app/latest?from=EUR&to=GBP,BRL"
  );

  if (!response.ok) {
    if (cached.exists) return cached.data().rates;
    throw new Error("Exchange rate service unavailable");
  }

  const data = await response.json();

  const rates = {
    eur: 1,
    gbp: data.rates.GBP,
    brl: data.rates.BRL
  };

  await ref.set({
    rates,
    updatedAt: Date.now()
  });

  return rates;
}

function calculateShipping(weight, country) {
  const zone = shippingZone(country);
  const config = SHIPPING[zone];

  return config.base + Math.ceil(weight) * config.perKg;
}

exports.createCheckoutSession = onCall(
  {
    region: "europe-west1",
    secrets: [STRIPE_SECRET_KEY]
  },
  async (request) => {
    const data = request.data || {};

    const items = data.items;
    const country = String(data.country || "").toUpperCase();
    const currency = String(data.currency || "").toLowerCase();
    const language = data.language === "pt" ? "pt" : "en";

    if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
      throw new HttpsError("invalid-argument", "Invalid basket.");
    }

    if (!SUPPORTED_COUNTRIES.includes(country)) {
      throw new HttpsError("invalid-argument", "Destination not supported.");
    }

    const expectedCurrency = COUNTRY_CURRENCY[country] || "eur";

    if (!["eur", "gbp", "brl"].includes(currency)) {
      throw new HttpsError("invalid-argument", "Invalid currency.");
    }

    // Only the three supported currencies are accepted.
    // The customer may choose another display currency, but checkout
    // uses the currency selected in the store.
    if (currency !== expectedCurrency && !["eur", "gbp", "brl"].includes(currency)) {
      throw new HttpsError("invalid-argument", "Invalid currency.");
    }

    let totalWeight = 0;
    let subtotalEUR = 0;
    const cleanItems = [];

    for (const item of items) {
      const product = PRODUCTS[item.id];
      const quantity = Number(item.quantity);

      if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw new HttpsError("invalid-argument", "Invalid product or quantity.");
      }

      subtotalEUR += product.price * quantity;
      totalWeight += product.weight * quantity;

      cleanItems.push({
        id: item.id,
        name: product.name,
        quantity,
        unitPriceEUR: product.price,
        weight: product.weight
      });
    }

    const rates = await getRates();
    const rate = rates[currency];

    const shippingEUR = calculateShipping(totalWeight, country);

    const stripe = new Stripe(STRIPE_SECRET_KEY.value());

    const lineItems = cleanItems.map(item => ({
      quantity: item.quantity,
      price_data: {
        currency,
        unit_amount: Math.round(item.unitPriceEUR * rate),
        product_data: {
          name: item.name
        }
      }
    }));

    lineItems.push({
      quantity: 1,
      price_data: {
        currency,
        unit_amount: Math.round(shippingEUR * rate),
        product_data: {
          name: "International shipping"
        }
      }
    });

    const orderRef = db.collection("orders").doc();

    await orderRef.set({
      orderId: orderRef.id,
      items: cleanItems,
      country,
      currency,
      exchangeRate: rate,
      subtotalEUR,
      shippingEUR,
      totalEUR: subtotalEUR + shippingEUR,
      status: "pending",
      paymentStatus: "pending",
      trackingNumber: "",
      carrier: "",
      language,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    try {
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: lineItems,
        billing_address_collection: "required",
        shipping_address_collection: {
          allowed_countries: [country]
        },
        phone_number_collection: {
          enabled: true
        },
        metadata: {
          orderId: orderRef.id
        },
        success_url:
          "https://YOUR-WEBSITE.web.app/?payment=success&order=" + orderRef.id,
        cancel_url:
          "https://YOUR-WEBSITE.web.app/?payment=cancelled",
        locale: language === "pt" ? "pt" : "en"
      });

      await orderRef.update({
        stripeSessionId: session.id
      });

      return { url: session.url };
    } catch (error) {
      await orderRef.update({
        status: "checkout_error",
        error: String(error.message || error)
      });

      throw new HttpsError("internal", "Could not create checkout.");
    }
  }
);

exports.stripeWebhook = onRequest(
  {
    region: "europe-west1",
    secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET]
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method not allowed");
      return;
    }

    const stripe = new Stripe(STRIPE_SECRET_KEY.value());

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        req.headers["stripe-signature"],
        STRIPE_WEBHOOK_SECRET.value()
      );
    } catch (error) {
      res.status(400).send("Invalid webhook signature");
      return;
    }

    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object;
      const orderId = session.metadata && session.metadata.orderId;

      if (orderId && session.payment_status === "paid") {
        await db.collection("orders").doc(orderId).update({
          paymentStatus: "paid",
          status: "paid",
          stripePaymentIntent: session.payment_intent || null,
          customerEmail: session.customer_details?.email || "",
          customerName: session.customer_details?.name || "",
          shippingAddress: session.shipping_details?.address || null,
          paidAt: admin.firestore.FieldValue.serverTimestamp()
        });
      }
    }

    if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      const orderId = session.metadata && session.metadata.orderId;

      if (orderId) {
        await db.collection("orders").doc(orderId).update({
          status: "cancelled"
        });
      }
    }

    res.json({ received: true });
  }
);

function requireAdmin(request) {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Administrator access required.");
  }
}

exports.adminListOrders = onCall(
  { region: "europe-west1" },
  async (request) => {
    requireAdmin(request);

    const snapshot = await db.collection("orders")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
  }
);

exports.adminUpdateOrder = onCall(
  { region: "europe-west1" },
  async (request) => {
    requireAdmin(request);

    const { orderId, status, carrier, trackingNumber } = request.data || {};

    if (!orderId || typeof orderId !== "string") {
      throw new HttpsError("invalid-argument", "Order ID required.");
    }

    const allowedStatuses = [
      "paid",
      "processing",
      "shipped",
      "delivered",
      "cancelled"
    ];

    if (!allowedStatuses.includes(status)) {
      throw new HttpsError("invalid-argument", "Invalid order status.");
    }

    await db.collection("orders").doc(orderId).update({
      status,
      carrier: String(carrier || "").slice(0, 100),
      trackingNumber: String(trackingNumber || "").slice(0, 150),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return { success: true };
  }
);
