"use strict";

/**
 * FairRide backend — P2P ride-matching MVP.
 *
 *   REST   : POST /api/register, POST /api/login   (accounts, PostgreSQL)
 *            GET  /api/fare?pickup=&dropoff=  (simulated fair-fare quote)
 *            GET  /api/me                      (own profile, needs a token)
 *            POST /api/reviews                 (rate the other person after a ride)
 *            POST /api/stripe/onboard          (driver: link to Stripe's sign-up form)
 *            POST /api/stripe/pay              (rider: start a card payment for a ride)
 *            POST /api/stripe/confirm          (rider: ask Stripe how the payment went)
 *            POST /api/stripe/webhook          (Stripe -> FairRide, signed events)
 *            GET /api/health
 *   Socket : every connection must present a valid JWT, see
 *            io(url, { auth: { token } }) below. Events: driver_online,
 *            rider_request, accept_ride, ride_matched, location_update,
 *            ride_complete (answered with review_pending), driver_offline,
 *            payment_complete, payment_failed, stripe_account_updated
 *
 * Environment:
 *   DATABASE_URL  PostgreSQL connection string (needed for accounts)
 *   JWT_SECRET    Secret used to sign login tokens (needed for accounts)
 *   STRIPE_SECRET_KEY      Stripe secret key (needed for card payments)
 *   STRIPE_WEBHOOK_SECRET  Signing secret of the webhook endpoint
 *   STRIPE_COUNTRY         Country of new Stripe accounts (default US)
 *   PORT          HTTP port (default 3000)
 *
 * The `users`, `rides` and `reviews` tables are created automatically at
 * startup; a database that predates a column or table is upgraded in place.
 *
 * Fares are SIMULATED (see calculateFairFare): a baseline "standard
 * rideshare" price, 20% cheaper for riders; drivers keep 95%, platform
 * keeps 5%. The fare of a ride is computed here, server-side, so the
 * amount charged is never taken from the client.
 *
 * PAYMENTS (Stripe Connect, destination charges): the rider's card is
 * charged the fair fare on the platform's Stripe account. Stripe keeps
 * the 5% application fee for FairRide and moves the other 95% to the
 * driver's connected account, which pays it out to their bank. Stripe's
 * card-processing fee is billed to the platform on top of that.
 * A ride only counts as paid when Stripe says so: through the webhook,
 * or — should a webhook be delayed — through /api/stripe/confirm, which
 * asks Stripe directly.
 *
 * PRODUCTION NOTES (where real services would plug in):
 *   - calculateFairFare(): replace the baseline formula with a real market
 *     price feed (or your own pricing model).
 *   - Payments: refunds and cancellations are not implemented yet;
 *     reconcile Stripe payouts against the stored rides.
 *   - driver_online / location_update: real GPS from the driver's device;
 *     validate and persist to a datastore instead of in-memory Maps.
 *   - Payment receipts are not emailed; they live in the Stripe dashboard.
 *   - /api/reviews: comments would be screened before anyone else sees them.
 *
 * Run from this directory:   node server.js   (listens on :3000)
 */

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const http = require("http");
const net = require("net");
const { Server } = require("socket.io");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { randomUUID } = require("crypto");
const Stripe = require("stripe");

const app = express();
app.use(cors()); // the frontend is served from another origin (localhost in development, Netlify in production)
// Stripe signs the exact bytes of its webhook requests, so that route is
// registered before the JSON parser and receives the raw body.
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), handleStripeWebhook);
app.use(express.json({ limit: "32kb" })); // request bodies for the account, review and payment routes

const httpServer = http.createServer(app);
// socket.io also serves its browser client at /socket.io/socket.io.js,
// which the frontend loads instead of a CDN.
const io = new Server(httpServer, { cors: { origin: "*" } });

const PORT = process.env.PORT || 3000;
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const UPSTREAM_TIMEOUT_MS = 10000;

/* ------------------------------------------------------------------ */
/* Fare model                                                          */
/* ------------------------------------------------------------------ */

const RIDER_DISCOUNT = 0.20; // riders pay 20% less than standard rideshare
const DRIVER_SHARE = 0.95;   // drivers keep 95% of the fair fare
const PLATFORM_FEE = 1 - DRIVER_SHARE;
// Card processing fee, added on top of the rider's base fare so that the
// platform does not pay for it out of its 5%. Same shape as Stripe's US card
// pricing (2.9% + 30¢), computed on the total so the fee covers itself.
const CARD_FEE_RATE = 0.029;
const CARD_FEE_FIXED = 0.30;

/** Processing fee for a base fare, rounded UP to the cent. */
function processingFeeFor(baseFare) {
  const exact = (CARD_FEE_RATE * baseFare + CARD_FEE_FIXED) / (1 - CARD_FEE_RATE);
  return Math.ceil(exact * 100 - 1e-9) / 100;
}

/**
 * What the rider pays by card: the base fare plus the processing fee. Rides
 * priced before the fee existed get it computed here.
 */
function riderPays(fare) {
  const processingFee = typeof fare.processingFee === "number"
    ? fare.processingFee
    : processingFeeFor(fare.fairFare);
  return { processingFee, total: round2(fare.fairFare + processingFee) };
}

const round2 = (n) => Math.round(n * 100) / 100;

// FNV-1a hash — same route always produces the same simulated fare.
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function haversineMiles(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 3958.8; // Earth radius in miles
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) *
    Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function fetchJSON(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

async function geocode(address) {
  const url =
    `${NOMINATIM_URL}?q=${encodeURIComponent(address)}&format=json&limit=1`;
  const { ok, status, body } = await fetchJSON(url, {
    headers: { "User-Agent": "FairRide-demo/1.0 (local development)" }
  });
  if (!ok) {
    throw new HttpError(502, `Geocoding service error (HTTP ${status}). Try again shortly.`);
  }
  if (!Array.isArray(body) || body.length === 0) return null;
  return { lat: Number(body[0].lat), lng: Number(body[0].lon) };
}

/**
 * SIMULATED FARE — baseline "standard rideshare" estimate for the route,
 * then the FairRide economics: rider pays 20% less, driver keeps 95%,
 * platform keeps 5%. Deterministic per route.
 */
async function calculateFairFare(pickup, dropoff) {
  const [start, end] = await Promise.all([geocode(pickup), geocode(dropoff)]);
  if (!start) {
    throw new HttpError(422, `Could not locate the pickup address: "${pickup}". Try a more specific address.`);
  }
  if (!end) {
    throw new HttpError(422, `Could not locate the dropoff address: "${dropoff}". Try a more specific address.`);
  }

  const miles = haversineMiles(start, end);
  const seed = hashString(
    pickup.trim().toLowerCase() + "\u2192" + dropoff.trim().toLowerCase()
  );
  const jitter = (seed % 100) / 50; // 0–2 deterministic "market" variance
  const baselineTotal = round2(2.5 + miles * 1.75 + 2.0 + jitter);

  const fairFare = round2(baselineTotal * (1 - RIDER_DISCOUNT));
  const driverShare = round2(fairFare * DRIVER_SHARE);
  const platformFee = round2(fairFare - driverShare);
  const processingFee = processingFeeFor(fairFare);

  return {
    pickup: pickup.trim(),
    dropoff: dropoff.trim(),
    miles: Math.round(miles * 10) / 10,
    baselineTotal,   // what a standard rideshare would cost (simulated)
    fairFare,        // the base fare (20% less than standard)
    driverShare,     // what the driver keeps (95%)
    platformFee,     // what FairRide keeps (5%)
    riderSavings: round2(baselineTotal - fairFare),
    processingFee,   // card processing fee added on top (2.9% + 30¢)
    total: round2(fairFare + processingFee), // what the rider pays by card
    currency: "USD",
    start,           // included so the demo can animate a GPS track
    end
  };
}

// A quote is deterministic per route and is needed twice in a row — when
// the rider asks for it and again when the ride is requested (the fare is
// recomputed server-side because it is the amount they will be charged) —
// so results are remembered briefly instead of geocoding the same route
// again. Bounded: the oldest entry is dropped when the limit is reached.
const fareCache = new Map();
const FARE_CACHE_TTL_MS = 10 * 60 * 1000;
const FARE_CACHE_MAX = 300;

async function calculateFairFareCached(pickup, dropoff) {
  const key = fareCacheKey(pickup, dropoff);
  const hit = fareCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await calculateFairFare(pickup, dropoff);
  if (fareCache.size >= FARE_CACHE_MAX) fareCache.delete(fareCache.keys().next().value);
  fareCache.set(key, { value, expiresAt: Date.now() + FARE_CACHE_TTL_MS });
  return value;
}

function fareCacheKey(pickup, dropoff) {
  return pickup.trim().toLowerCase() + "\u2192" + dropoff.trim().toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Accounts: PostgreSQL (pg) + JWT                                     */
/* ------------------------------------------------------------------ */

const JWT_SECRET = process.env.JWT_SECRET || null;
const TOKEN_TTL = "7d";       // how long a login token stays valid
const BCRYPT_ROUNDS = 10;
const ROLES = ["rider", "driver"];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME_MAX = 60;
const PASSWORD_MIN = 8;
const PASSWORD_MAX_BYTES = 72; // bcrypt uses at most the first 72 bytes
const COMMENT_MAX = 500;       // longest review comment, in characters

// pg lets sslmode=... inside the connection string override the `ssl`
// option, so those parameters are removed from the URL and TLS is set here.
const TLS_URL_PARAMS = ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslnegotiation"];

/**
 * Database schema. Every statement is idempotent, so the list is simply
 * replayed at startup and before any account query: a new database gets the
 * whole schema and an older one is upgraded in place.
 *
 *   users    accounts. average_rating is the mean of all reviews a person
 *            has received (NULL until the first one); total_rides counts
 *            finished rides.
 *   rides    one row per finished ride. Reviews point at it, which is how
 *            /api/reviews knows who took part.
 *   reviews  what one person said about the other after a ride; each side
 *            of a ride can review once.
 *
 * Payments add to that: users.stripe_account_id and
 * users.stripe_payouts_enabled (a driver's connected Stripe account) and,
 * on rides, payment_intent_id, payment_status
 * (unpaid -> processing -> paid | failed) and paid_at.
 */
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
     id              SERIAL PRIMARY KEY,
     name            TEXT NOT NULL,
     email           TEXT NOT NULL UNIQUE,
     password_hash   TEXT NOT NULL,
     role            TEXT NOT NULL CHECK (role IN ('rider', 'driver')),
     created_at      TIMESTAMPTZ
   )`,
  // Nullable: accounts that predate the column have no known sign-up time.
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ",
  // Kept current by /api/reviews; NULL until the first review arrives.
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS average_rating NUMERIC(4,3) " +
    "CHECK (average_rating IS NULL OR average_rating BETWEEN 1 AND 5)",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS total_rides INTEGER NOT NULL DEFAULT 0",
  `CREATE TABLE IF NOT EXISTS rides (
     id           TEXT PRIMARY KEY,
     rider_id     INTEGER NOT NULL REFERENCES users(id),
     driver_id    INTEGER NOT NULL REFERENCES users(id),
     pickup       TEXT NOT NULL,
     dropoff      TEXT NOT NULL,
     fare         JSONB NOT NULL,
     matched_at   TIMESTAMPTZ NOT NULL,
     completed_at TIMESTAMPTZ
   )`,
  `CREATE TABLE IF NOT EXISTS reviews (
     id          SERIAL PRIMARY KEY,
     ride_id     TEXT NOT NULL REFERENCES rides(id),
     reviewer_id INTEGER NOT NULL REFERENCES users(id),
     reviewee_id INTEGER NOT NULL REFERENCES users(id),
     rating      SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
     comment     TEXT,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (ride_id, reviewer_id)
   )`,
  "CREATE INDEX IF NOT EXISTS reviews_reviewee_idx ON reviews (reviewee_id)",
  // --- payments (Stripe Connect) ---
  // The driver's connected Stripe account; NULL until the driver starts
  // the Stripe sign-up. stripe_payouts_enabled mirrors Stripe's own flag
  // so the dashboard can say whether payouts are ready.
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_account_id TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_payouts_enabled BOOLEAN",
  // A ride gets its row as soon as the rider pays, which can be before the
  // ride ends, so completed_at is nullable: NULL means still in progress.
  // (Databases created before payments existed filled it in by default.)
  "ALTER TABLE rides ALTER COLUMN completed_at DROP DEFAULT",
  "ALTER TABLE rides ALTER COLUMN completed_at DROP NOT NULL",
  "ALTER TABLE rides ADD COLUMN IF NOT EXISTS payment_intent_id TEXT",
  "ALTER TABLE rides ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid'",
  "ALTER TABLE rides ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ",
  "CREATE UNIQUE INDEX IF NOT EXISTS rides_payment_intent_idx " +
    "ON rides (payment_intent_id) WHERE payment_intent_id IS NOT NULL"
];

let pool = null;             // pg Pool; null when DATABASE_URL is missing or unusable
let schemaReady = false;
let schemaPromise = null;

/**
 * Asks the database server whether it speaks TLS — the same negotiation
 * libpq uses for sslmode=prefer: send an SSLRequest, read one byte,
 * "S" (yes) or "N" (no). Render's public hostname requires TLS while its
 * internal hostname and a local database may not offer it, so the server
 * is asked rather than guessed. pg has no fallback of its own.
 */
function serverHasTls(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false)); // closed without answering
    socket.once("connect", () => {
      const request = Buffer.alloc(8);
      request.writeInt32BE(8, 0);         // packet length
      request.writeInt32BE(80877103, 4);  // SSLRequest
      socket.write(request);
    });
    socket.once("data", (chunk) => finish(chunk[0] === 0x53)); // "S"
  });
}

/**
 * Opens the connection pool and applies the schema. Never throws:
 * without a usable database the ride-matching API still starts, and
 * /api/register + /api/login answer 503 until the problem is fixed.
 */
async function connectDatabase() {
  if (!process.env.DATABASE_URL) {
    console.warn("Accounts: DATABASE_URL is not set — /api/register and /api/login answer 503.");
    return;
  }

  let connectionString = process.env.DATABASE_URL;
  let host = "";
  let port = 5432;
  try {
    const parsed = new URL(connectionString);
    host = parsed.hostname;
    port = Number(parsed.port) || port;
    for (const key of TLS_URL_PARAMS) parsed.searchParams.delete(key);
    connectionString = parsed.toString();
  } catch (err) {
    // Not a parseable URL — hand it to pg, which reports what is wrong.
  }

  const tls = host ? await serverHasTls(host, port) : false;
  try {
    pool = new Pool({
      connectionString,
      ssl: tls ? { rejectUnauthorized: false } : false,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    });
    pool.on("error", (err) => console.error("Idle database client error:", err.message));
    await ensureSchema();
    console.log(`Accounts: PostgreSQL connected (${tls ? "TLS" : "no TLS"}) — schema ready.`);
  } catch (err) {
    // An unreachable database is retried on every request (see
    // ensureSchema); only an unusable URL leaves the server without a pool.
    console.error("Accounts: could not set up PostgreSQL —", err.message);
    console.error("  /api/register and /api/login answer 503 until the database is reachable.");
  }

  if (!JWT_SECRET) {
    console.warn("Accounts: JWT_SECRET is not set — logins are refused.");
  }
}

/** Creates the tables (and upgrades older databases). Safe to call often. */
function ensureSchema() {
  if (schemaReady) return Promise.resolve();
  if (!schemaPromise) {
    schemaPromise = SCHEMA_STATEMENTS.reduce(
      (chain, sql) => chain.then(() => pool.query(sql)),
      Promise.resolve()
    )
      .then(() => { schemaReady = true; })
      .finally(() => { schemaPromise = null; });
  }
  return schemaPromise;
}

/** Throws 503 unless this server can create and verify accounts. */
function requireAccounts() {
  const missing = [!pool && "DATABASE_URL", !JWT_SECRET && "JWT_SECRET"].filter(Boolean);
  if (missing.length) {
    throw new HttpError(503,
      "Accounts aren't configured on this server: set " + missing.join(" and ") + ".");
  }
}

/**
 * Verifies a login token, from a socket handshake or an Authorization header,
 * and returns the account { id, name, role }. Throws an Error whose `reason`
 * is "expired" or "invalid" when the token is unusable.
 */
function verifyAccessToken(rawToken) {
  const refuse = (reason) => {
    const err = new Error("A valid login token is required.");
    err.reason = reason;
    return err;
  };

  let payload;
  try {
    payload = jwt.verify(rawToken, JWT_SECRET);
  } catch (err) {
    throw refuse(err && err.name === "TokenExpiredError" ? "expired" : "invalid");
  }
  if (!/^\d+$/.test(String(payload.sub)) || typeof payload.name !== "string" ||
      !ROLES.includes(payload.role)) {
    throw refuse("invalid");
  }
  return { id: Number(payload.sub), name: payload.name, role: payload.role };
}

/** Login token for a user row ({ id, name, role }). jwt.sign() needs `sub` as a string. */
function signToken(user) {
  return jwt.sign(
    { sub: String(user.id), name: user.name, role: user.role },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
}

/** Validates the body of /api/register: name, email, password, role. */
function readProfile(body) {
  if (!body || typeof body !== "object") {
    throw new HttpError(400, "Send name, email, password and role as JSON.");
  }
  const name = String(body.name == null ? "" : body.name).trim().replace(/\s+/g, " ");
  const email = String(body.email == null ? "" : body.email).trim().toLowerCase();
  const password = String(body.password == null ? "" : body.password);
  const role = String(body.role == null ? "" : body.role).trim().toLowerCase();
  if (!name || name.length > NAME_MAX) {
    throw new HttpError(400, `Enter your name (1 to ${NAME_MAX} characters).`);
  }
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  if (password.length < PASSWORD_MIN) {
    throw new HttpError(400, `Password must be at least ${PASSWORD_MIN} characters.`);
  }
  if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) {
    throw new HttpError(400, `Password is too long (${PASSWORD_MAX_BYTES} bytes maximum).`);
  }
  if (!ROLES.includes(role)) {
    throw new HttpError(400, "Role must be either rider or driver.");
  }
  return { name, email, password, role };
}

/** Validates the body of /api/login: email, password. */
function readLogin(body) {
  if (!body || typeof body !== "object") {
    throw new HttpError(400, "Send email and password as JSON.");
  }
  const email = String(body.email == null ? "" : body.email).trim().toLowerCase();
  const password = String(body.password == null ? "" : body.password);
  if (!EMAIL_PATTERN.test(email)) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  if (!password) {
    throw new HttpError(400, "Enter your password.");
  }
  return { email, password };
}

/** The ride id of a request body ({ rideId }). */
function readRideId(body) {
  const rideId = body && typeof body === "object"
    ? String(body.rideId == null ? "" : body.rideId).trim()
    : "";
  if (!rideId || rideId.length > 64) {
    throw new HttpError(400, "Send the id of the ride.");
  }
  return rideId;
}

/** Validates the body of /api/reviews: rideId, rating, optional comment. */
function readReview(body) {
  if (!body || typeof body !== "object") {
    throw new HttpError(400, "Send rideId, rating and comment as JSON.");
  }
  const rideId = readRideId(body);
  const rating = body.rating;
  if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, "Rating must be a whole number from 1 to 5.");
  }
  const comment = String(body.comment == null ? "" : body.comment).trim();
  if (comment.length > COMMENT_MAX) {
    throw new HttpError(400, `Comment must be ${COMMENT_MAX} characters or fewer.`);
  }
  return { rideId, rating, comment: comment || null };
}

/** The rating summary of a user row, as sent to the client. */
function ratingSummary(row) {
  return {
    averageRating: row.average_rating == null ? null : Number(row.average_rating),
    totalRides: Number(row.total_rides) || 0
  };
}

/** The account as sent to the client — never the password hash. */
function publicUser(row) {
  const { id, name, email, role, created_at: createdAt } = row;
  return {
    id, name, email, role, createdAt,
    ...ratingSummary(row),
    // Drivers only: the Stripe account that receives their 95%.
    stripeAccountId: role === "driver" ? row.stripe_account_id || null : null,
    stripePayoutsEnabled: role === "driver" ? Boolean(row.stripe_payouts_enabled) : false
  };
}

/** Database errors carry a SQLSTATE or system code and mean "try later" (503). */
function sendAccountError(res, route, err) {
  console.error(`Account route ${route} failed:`, err.message);
  if (typeof err.code !== "string") {
    return res.status(500).json({ error: "Unexpected server error. Check the server console." });
  }
  return res.status(503).json({
    error: "The account database is unavailable right now. Please try again shortly."
  });
}

/* ------------------------------------------------------------------ */
/* Payments: Stripe Connect, destination charges                       */
/* ------------------------------------------------------------------ */

/*
 * How the money moves for one ride:
 *   1. The rider's card is charged the base fare plus a processing fee on
 *      the platform's Stripe account (a PaymentIntent with transfer_data).
 *   2. Stripe keeps application_fee_amount — the 5% platform fee plus the
 *      processing fee, which covers Stripe's own card fee.
 *   3. Stripe moves the rest (95% of the base fare) to the driver's account,
 *      which pays it out to the driver's bank.
 * The driver's 95% and the platform's 5% are both calculated on the base
 * fare; the processing fee belongs to the platform and covers Stripe's fee.
 */

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || null;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || null;
const STRIPE_COUNTRY = process.env.STRIPE_COUNTRY || "US";
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

/** Throws 503 unless this server can take payments. */
function requirePayments() {
  requireAccounts(); // payments are recorded next to the accounts
  if (!stripe) {
    throw new HttpError(503,
      "Card payments aren't configured on this server: set STRIPE_SECRET_KEY.");
  }
}

/** Dollars -> whole cents, the unit Stripe uses. */
const toCents = (amount) => Math.round(Number(amount) * 100);

/** Reads { returnUrl }: the page Stripe sends the driver back to after sign-up. */
function readReturnUrl(body) {
  const raw = body && typeof body.returnUrl === "string" ? body.returnUrl.trim() : "";
  let url = null;
  try { url = new URL(raw); } catch (err) { url = null; }
  const isLocal = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && isLocal))) {
    throw new HttpError(400, "Send returnUrl: an https:// page, or http://localhost in development.");
  }
  return url.toString();
}

/**
 * The ride behind a payment request: the live one from memory, otherwise
 * the stored row (the ride has ended). Only its rider may act on it.
 */
async function loadPayableRide(rideId, userId) {
  for (const ride of activeRides.values()) {
    if (ride.rideId !== rideId) continue;
    if (ride.riderUserId !== userId) {
      throw new HttpError(403, "Only the rider of this ride can pay for it.");
    }
    return ride;
  }
  await ensureSchema();
  const { rows } = await pool.query("SELECT * FROM rides WHERE id = $1", [rideId]);
  const row = rows[0];
  if (!row) throw new HttpError(404, "That ride wasn't found.");
  if (row.rider_id !== userId) {
    throw new HttpError(403, "Only the rider of this ride can pay for it.");
  }
  return {
    rideId: row.id,
    riderUserId: row.rider_id,
    driverUserId: row.driver_id,
    pickup: row.pickup,
    dropoff: row.dropoff,
    fare: row.fare,
    startedAt: row.matched_at,
    paymentIntentId: row.payment_intent_id,
    paymentStatus: row.payment_status,
    paidAt: row.paid_at
  };
}

/** What the client is told about a ride's payment. */
function paymentSummary(ride, extra = {}) {
  const fare = ride.fare && typeof ride.fare === "object" ? ride.fare : {};
  return {
    rideId: ride.rideId,
    status: ride.paymentStatus || "unpaid",
    paymentIntentId: ride.paymentIntentId || null,
    amount: riderPays(fare).total, // base fare + processing fee
    processingFee: riderPays(fare).processingFee,
    baseFare: fare.fairFare,
    currency: fare.currency || "USD",
    driverShare: fare.driverShare,
    platformFee: fare.platformFee,
    paidAt: ride.paidAt || null,
    ...extra
  };
}

/**
 * Remembers a payment attempt. The ride's row is created here if the ride
 * is still in progress, so the payment can be traced to the ride even
 * when the ride ends later.
 */
async function storePayment(ride, intentId, status) {
  await ensureSchema();
  const fare = ride.fare && typeof ride.fare === "object" ? ride.fare : {};
  await pool.query(
    "INSERT INTO rides (id, rider_id, driver_id, pickup, dropoff, fare, matched_at, payment_intent_id, payment_status) " +
    "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) " +
    "ON CONFLICT (id) DO UPDATE SET " +
    "payment_intent_id = EXCLUDED.payment_intent_id, payment_status = EXCLUDED.payment_status",
    [ride.rideId, ride.riderUserId, ride.driverUserId, ride.pickup, ride.dropoff,
      JSON.stringify(fare), new Date(ride.startedAt || Date.now()), intentId, status]
  );
}

/**
 * Records a successful payment. The ride is marked paid and both people
 * are told in real time; a repeated notification is harmless.
 */
async function markRidePaid(intent) {
  const intentId = intent.id;
  const payload = {
    rideId: null,
    status: "paid",
    paymentIntentId: intentId,
    amount: intent.amount / 100,
    currency: String(intent.currency || "usd").toUpperCase(),
    amountReceived: (intent.amount_received || 0) / 100,
    applicationFeeAmount: (intent.application_fee_amount || 0) / 100,
    driverShare: (intent.amount - (intent.application_fee_amount || 0)) / 100
  };

  await ensureSchema();
  let row = (await pool.query(
    "UPDATE rides SET payment_status = 'paid', paid_at = COALESCE(paid_at, NOW()) " +
    "WHERE payment_intent_id = $1 RETURNING id, rider_id, driver_id",
    [intentId]
  )).rows[0];
  if (!row && intent.metadata && intent.metadata.rideId) {
    // The notification arrived before /api/stripe/pay stored the intent id.
    row = (await pool.query(
      "UPDATE rides SET payment_status = 'paid', payment_intent_id = $1, paid_at = COALESCE(paid_at, NOW()) " +
      "WHERE id = $2 RETURNING id, rider_id, driver_id",
      [intentId, intent.metadata.rideId]
    )).rows[0];
  }
  if (!row) {
    console.warn("Stripe reported a payment that matches no FairRide ride:", intentId);
    return null;
  }

  payload.rideId = row.id;
  for (const ride of activeRides.values()) {
    if (ride.paymentIntentId === intentId) {
      ride.paymentStatus = "paid";
      ride.paidAt = ride.paidAt || new Date().toISOString();
    }
  }
  emitToUser(row.rider_id, "payment_complete", payload);
  emitToUser(row.driver_id, "payment_complete", payload);
  return payload;
}

/** A declined card: the ride's payment goes back to "not paid" and the rider is told. */
async function markRideFailed(intent) {
  const intentId = intent.id;
  for (const ride of activeRides.values()) {
    if (ride.paymentIntentId === intentId) ride.paymentStatus = "failed";
  }
  await ensureSchema();
  const { rows } = await pool.query(
    "UPDATE rides SET payment_status = 'failed' " +
    "WHERE payment_intent_id = $1 AND payment_status <> 'paid' " +
    "RETURNING id, rider_id",
    [intentId]
  );
  const row = rows[0];
  if (!row) return null;
  const payload = {
    rideId: row.id,
    status: "failed",
    paymentIntentId: intentId,
    message: (intent.last_payment_error && intent.last_payment_error.message) ||
      "The card was declined."
  };
  emitToUser(row.rider_id, "payment_failed", payload);
  return payload;
}

/**
 * Keeps a driver's payout flag current: asks Stripe whether payouts are
 * enabled for the connected account and remembers a change to "yes".
 */
async function refreshStripeStatus(row) {
  if (!row.stripe_account_id || row.stripe_payouts_enabled || !stripe) return row;
  try {
    const account = await stripe.accounts.retrieve(row.stripe_account_id);
    // Recipient accounts may report readiness through the transfers capability.
    const transfersActive = Boolean(account.capabilities && account.capabilities.transfers === "active");
    if (!account.payouts_enabled && !transfersActive) return row;
    await pool.query("UPDATE users SET stripe_payouts_enabled = TRUE WHERE id = $1", [row.id]);
    return { ...row, stripe_payouts_enabled: true };
  } catch (err) {
    console.error("Could not refresh the Stripe account status:", err.message);
    return row;
  }
}

/** Stripe failures become 502 with a message the UI can show as it is. */
function sendPaymentError(res, route, err) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err && typeof err.type === "string" && err.type.startsWith("Stripe")) {
    console.error(`Payment route ${route} failed at Stripe:`, err.code || "", err.message);
    let message = err.message.replace(/\s*\(Request [^)]*\)\s*$/, "").trim();
    if (err.code === "account_creation_losses_collector_unavailable") {
      message = "Stripe refused to create the driver's account because this platform " +
        "isn't set up for destination charges yet. In the Stripe dashboard open " +
        "Settings > Connect > Platform profile, set Funds flow to Destination " +
        "charges and acknowledge the negative balance liability.";
    } else if (err.code === "insufficient_capabilities_for_transfer") {
      message = "This driver's Stripe account can't receive money yet. " +
        "The driver has to finish the Stripe sign-up first.";
    }
    return res.status(502).json({ error: message });
  }
  return sendAccountError(res, route, err);
}

/**
 * POST /api/stripe/webhook — Stripe -> FairRide.
 * The body is the exact bytes Stripe signed. Only events whose signature
 * matches STRIPE_WEBHOOK_SECRET are acted on; a failed event answers 500
 * so that Stripe sends it again later.
 *   payment_intent.succeeded        ride marked paid, both people notified
 *   payment_intent.payment_failed   rider told the card was declined
 *   account.updated                 driver's payout readiness refreshed
 *   account.deauthorized            driver's Stripe account forgotten
 *   account.application.deauthorized the same event under its newer name (event.account names the account)
 */
async function handleStripeWebhook(req, res) {
  if (!STRIPE_WEBHOOK_SECRET || !stripe) {
    return res.status(503).json({
      error: "The webhook isn't configured on this server: set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET."
    });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body, req.headers["stripe-signature"], STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("Stripe webhook rejected:", err.message);
    return res.status(400).json({ error: "Invalid Stripe webhook signature." });
  }
  try {
    await handleStripeEvent(event);
    return res.json({ received: true });
  } catch (err) {
    console.error("Stripe webhook event failed:", event.type, err.message);
    return res.status(500).json({ error: "Could not process the event; Stripe will retry." });
  }
}

async function handleStripeEvent(event) {
  const data = event.data && event.data.object;
  if (!data || typeof data !== "object") return;

  if (event.type === "payment_intent.succeeded") {
    await markRidePaid(data);
  } else if (event.type === "payment_intent.payment_failed") {
    await markRideFailed(data);
  } else if (event.type === "account.updated" && data.id) {
    const payoutsEnabled = Boolean(data.payouts_enabled || (data.capabilities && data.capabilities.transfers === "active"));
    await ensureSchema();
    const { rows } = await pool.query(
      "UPDATE users SET stripe_payouts_enabled = $1 WHERE stripe_account_id = $2 RETURNING id",
      [payoutsEnabled, data.id]
    );
    for (const row of rows) {
      emitToUser(row.id, "stripe_account_updated", { connected: true, payoutsEnabled });
    }
  } else if ((event.type === "account.deauthorized" ||
            event.type === "account.application.deauthorized") && (data.id || event.account)) {
    // The newer event carries the application, not the account: the account
    // is named in event.account.
    await ensureSchema();
    const { rows } = await pool.query(
      "UPDATE users SET stripe_account_id = NULL, stripe_payouts_enabled = FALSE " +
      "WHERE stripe_account_id = $1 RETURNING id",
      [typeof event.account === "string" && event.account.startsWith("acct_") ? event.account : data.id]
    );
    for (const row of rows) {
      emitToUser(row.id, "stripe_account_updated", { connected: false, payoutsEnabled: false });
    }
  }
}

/* ------------------------------------------------------------------ */
/* REST routes                                                         */
/* ------------------------------------------------------------------ */

/**
 * REST counterpart of the socket middleware for routes that need the
 * signed-in account: reads "Authorization: Bearer <token>" into req.user
 * ({ id, name, role }); anything else is answered with 401.
 */
function requireAuth(req, res, next) {
  try {
    requireAccounts();
    const header = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
    if (!header) throw new HttpError(401, "Sign in to do that.");
    try {
      req.user = verifyAccessToken(header[1]);
    } catch (err) {
      throw new HttpError(401, err.reason === "expired"
        ? "Your session expired. Please log in again."
        : "Your login is no longer valid. Please log in again.");
    }
    return next();
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
}

app.post("/api/register", async (req, res) => {
  try {
    const { name, email, password, role } = readProfile(req.body);
    requireAccounts();
    await ensureSchema();
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const { rows } = await pool.query(
      "INSERT INTO users (name, email, password_hash, role, created_at) " +
      "VALUES ($1, $2, $3, $4, NOW()) " +
      "RETURNING id, name, email, role, created_at, average_rating, total_rides, stripe_account_id, stripe_payouts_enabled",
      [name, email, passwordHash, role]
    );
    const user = rows[0];
    return res.status(201).json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err.code === "23505") { // unique_violation: email already registered
      return res.status(409).json({
        error: "An account with that email already exists. Try logging in."
      });
    }
    return sendAccountError(res, "/api/register", err);
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = readLogin(req.body);
    requireAccounts();
    await ensureSchema();
    const { rows } = await pool.query(
      "SELECT id, name, email, role, password_hash, created_at, average_rating, total_rides, stripe_account_id, stripe_payouts_enabled " +
        "FROM users WHERE email = $1",
      [email]
    );
    const user = rows[0];
    const passwordMatches = user && await bcrypt.compare(password, user.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: "Email or password is incorrect." });
    }
    return res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    return sendAccountError(res, "/api/login", err);
  }
});

/** GET /api/me — the signed-in account with its rating summary and payout status. */
app.get("/api/me", requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { rows } = await pool.query(
      "SELECT id, name, email, role, created_at, average_rating, total_rides, stripe_account_id, stripe_payouts_enabled " +
      "FROM users WHERE id = $1",
      [req.user.id]
    );
    if (!rows[0]) throw new HttpError(404, "This account no longer exists.");
    const me = await refreshStripeStatus(rows[0]);
    return res.json({ user: publicUser(me) });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    return sendAccountError(res, "/api/me", err);
  }
});

/**
 * POST /api/reviews  { rideId, rating, comment }
 * Each person on a finished ride may rate the other one, once. Saving the
 * review and recomputing the rated person's average_rating happen in one
 * transaction, so the summary always matches the stored reviews.
 */
app.post("/api/reviews", requireAuth, async (req, res) => {
  let client = null;
  try {
    const review = readReview(req.body);
    await ensureSchema();

    // Who is being rated follows from the ride, never from the request body.
    const { rows } = await pool.query(
      "SELECT rider_id, driver_id FROM rides WHERE id = $1",
      [review.rideId]
    );
    const ride = rows[0];
    if (!ride) {
      throw new HttpError(404, "That ride wasn't found, so it can't be reviewed.");
    }
    const isRider = ride.rider_id === req.user.id;
    if (!isRider && ride.driver_id !== req.user.id) {
      throw new HttpError(403, "You can only review your own rides.");
    }
    const revieweeId = isRider ? ride.driver_id : ride.rider_id;

    client = await pool.connect();
    await client.query("BEGIN");
    const saved = await client.query(
      "INSERT INTO reviews (ride_id, reviewer_id, reviewee_id, rating, comment) " +
      "VALUES ($1, $2, $3, $4, $5) " +
      "RETURNING id, created_at",
      [review.rideId, req.user.id, revieweeId, review.rating, review.comment]
    );
    const summary = await client.query(
      "UPDATE users SET average_rating = " +
      "(SELECT AVG(rating)::numeric(4,3) FROM reviews WHERE reviewee_id = $1) " +
      "WHERE id = $1 RETURNING average_rating, total_rides",
      [revieweeId]
    );
    await client.query("COMMIT");

    notifyProfileUpdate(revieweeId, summary.rows[0]);
    return res.status(201).json({
      review: {
        id: saved.rows[0].id,
        rideId: review.rideId,
        reviewerId: req.user.id,
        revieweeId,
        rating: review.rating,
        comment: review.comment,
        createdAt: saved.rows[0].created_at
      },
      reviewee: ratingSummary(summary.rows[0] || {})
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err.code === "23505") { // one review per person per ride
      return res.status(409).json({ error: "You already reviewed this ride." });
    }
    return sendAccountError(res, "/api/reviews", err);
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /api/stripe/onboard  { returnUrl }   (drivers only)
 * Creates the driver's Stripe account once and returns a short-lived link
 * to Stripe's hosted sign-up form, where the driver enters their bank
 * details. Stripe sends the driver back to returnUrl.
 */
app.post("/api/stripe/onboard", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "driver") {
      throw new HttpError(403, "Only drivers can connect a bank account.");
    }
    requirePayments();
    const returnUrl = readReturnUrl(req.body);
    await ensureSchema();
    const { rows } = await pool.query(
      "SELECT name, email, stripe_account_id FROM users WHERE id = $1",
      [req.user.id]
    );
    const user = rows[0];
    if (!user) throw new HttpError(404, "This account no longer exists.");

    let accountId = user.stripe_account_id || null;
    if (accountId) {
      try {
        await stripe.accounts.retrieve(accountId);
      } catch (err) {
        if (err.code !== "resource_missing") throw err;
        accountId = null; // closed on Stripe's side: start over
      }
    }
    if (!accountId) {
      // An Express account that only receives money ("recipient"), with
      // the platform — not Stripe — responsible for losses and fees, which
      // is what destination charges require.
      const account = await stripe.v2.core.accounts.create({
        contact_email: user.email,
        display_name: user.name,
        identity: { country: STRIPE_COUNTRY },
        dashboard: "express",
        defaults: {
          responsibilities: { losses_collector: "application", fees_collector: "application" }
        },
        configuration: {
          recipient: {
            capabilities: { stripe_balance: { stripe_transfers: { requested: true } } }
          }
        },
        metadata: { fairrideUserId: String(req.user.id) }
      });
      accountId = account.id;
      await pool.query(
        "UPDATE users SET stripe_account_id = $1, stripe_payouts_enabled = FALSE WHERE id = $2",
        [accountId, req.user.id]
      );
    }

    const link = await stripe.v2.core.accountLinks.create({
      account: accountId,
      use_case: {
        type: "account_onboarding",
        account_onboarding: { return_url: returnUrl, refresh_url: returnUrl }
      }
    });
    return res.json({ url: link.url, accountId });
  } catch (err) {
    return sendPaymentError(res, "/api/stripe/onboard", err);
  }
});

/**
 * POST /api/stripe/pay  { rideId }   (the ride's rider only)
 * Creates — or reuses — a Stripe PaymentIntent for the ride's fare on the
 * platform's account: the base fare plus a processing fee. Stripe keeps
 * the 5% platform fee and the processing fee for FairRide and transfers
 * 95% of the base fare to the driver's connected account. The response
 * carries the client secret the frontend gives Stripe Elements.
 */
app.post("/api/stripe/pay", requireAuth, async (req, res) => {
  try {
    requirePayments();
    const ride = await loadPayableRide(readRideId(req.body), req.user.id);
    if (ride.paymentStatus === "paid") return res.json(paymentSummary(ride));

    const fare = ride.fare && typeof ride.fare === "object" ? ride.fare : {};
    const amount = toCents(riderPays(fare).total);
    // FairRide keeps its 5% and the processing fee; what is left is the driver's 95%.
    const applicationFeeAmount = amount - toCents(fare.driverShare);
    if (!(amount > 0) || !(applicationFeeAmount >= 0) || applicationFeeAmount > amount) {
      throw new HttpError(502, "This ride has no usable fare, so it can't be paid by card.");
    }
    const driver = (await pool.query(
      "SELECT stripe_account_id FROM users WHERE id = $1",
      [ride.driverUserId]
    )).rows[0];
    if (!driver || !driver.stripe_account_id) {
      throw new HttpError(409,
        "This driver hasn't connected their bank account yet, so the ride can't be paid by card.");
    }

    // An earlier attempt for the same ride is reused rather than charged again.
    let intent = ride.paymentIntentId
      ? await stripe.paymentIntents.retrieve(ride.paymentIntentId)
      : null;
    if (intent && intent.status === "succeeded") {
      await markRidePaid(intent);
      ride.paymentStatus = "paid";
      return res.json(paymentSummary(ride));
    }
    if (intent && intent.status === "canceled") intent = null;
    if (!intent) {
      intent = await stripe.paymentIntents.create({
        amount,
        currency: String(fare.currency || "USD").toLowerCase(),
        application_fee_amount: applicationFeeAmount,
        transfer_data: { destination: driver.stripe_account_id },
        automatic_payment_methods: { enabled: true },
        description: `FairRide: ${ride.pickup} to ${ride.dropoff}`.slice(0, 500),
        metadata: {
          rideId: ride.rideId,
          riderId: String(ride.riderUserId),
          driverId: String(ride.driverUserId)
        }
      });
    }

    ride.paymentIntentId = intent.id;
    ride.paymentStatus = "processing";
    await storePayment(ride, intent.id, "processing");
    return res.json(paymentSummary(ride, { clientSecret: intent.client_secret }));
  } catch (err) {
    return sendPaymentError(res, "/api/stripe/pay", err);
  }
});

/**
 * POST /api/stripe/confirm  { rideId }   (the ride's rider only)
 * Asks Stripe what became of the ride's payment. The webhook is what
 * normally confirms a payment; this is the fallback for a delayed or
 * missing webhook and for a card check that sent the rider away from
 * the page and back.
 */
app.post("/api/stripe/confirm", requireAuth, async (req, res) => {
  try {
    requirePayments();
    const ride = await loadPayableRide(readRideId(req.body), req.user.id);
    if (ride.paymentStatus === "paid") return res.json(paymentSummary(ride));
    if (!ride.paymentIntentId) {
      throw new HttpError(409, "No payment was started for this ride.");
    }
    const intent = await stripe.paymentIntents.retrieve(ride.paymentIntentId);
    let extra = {};
    if (intent.status === "succeeded") {
      await markRidePaid(intent);
      ride.paymentStatus = "paid";
      ride.paidAt = ride.paidAt || new Date().toISOString();
    } else if (intent.status === "requires_payment_method" || intent.status === "canceled") {
      const failed = await markRideFailed(intent);
      ride.paymentStatus = "failed";
      extra = {
        message: (failed && failed.message) || "The card was declined. Try another card."
      };
    }
    return res.json(paymentSummary(ride, extra));
  } catch (err) {
    return sendPaymentError(res, "/api/stripe/confirm", err);
  }
});

app.get("/api/fare", async (req, res) => {
  const pickup = String(req.query.pickup || "").trim();
  const dropoff = String(req.query.dropoff || "").trim();

  if (!pickup || !dropoff) {
    return res
      .status(400)
      .json({ error: "Both 'pickup' and 'dropoff' query parameters are required." });
  }
  if (pickup.toLowerCase() === dropoff.toLowerCase()) {
    return res
      .status(400)
      .json({ error: "Pickup and dropoff can't be the same address." });
  }

  try {
    const fare = await calculateFairFareCached(pickup, dropoff);
    return res.json(fare);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error("Unexpected error in /api/fare:", err);
    return res.status(500).json({ error: "Unexpected server error. Check the server console." });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    accounts: Boolean(pool && JWT_SECRET),
    payments: Boolean(stripe),
    driversOnline: onlineDrivers.size,
    activeRides: activeRides.size,
    pendingRequests: pendingRequests.size
  });
});

// Body-parser rejections (malformed or oversized JSON) and anything
// unexpected leave as JSON too, matching the { error } shape of the routes.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err && err.status === 413) {
    return res.status(413).json({ error: "Request body is too large." });
  }
  if (err && err.status && err.status < 500) {
    return res.status(err.status).json({ error: "Request body must be valid JSON." });
  }
  console.error("Unexpected server error:", err);
  return res.status(500).json({ error: "Unexpected server error. Check the server console." });
});

/* ------------------------------------------------------------------ */
/* Realtime matching state (in-memory — demo scale)                    */
/* ------------------------------------------------------------------ */

const onlineDrivers = new Map();    // driverSocketId -> {socketId, name, location, busy}
const pendingRequests = new Map();  // riderSocketId -> request
const activeRides = new Map();      // riderSocketId -> ride

function broadcastDriverCount() {
  io.emit("drivers_online", { count: onlineDrivers.size });
}

function endRide(riderId, ride, reason) {
  activeRides.delete(riderId);
  const driver = onlineDrivers.get(ride.driverSocketId);
  if (driver) driver.busy = false;
  const payload = { riderSocketId: riderId, reason };
  io.to(riderId).emit("ride_complete", payload);
  io.to(ride.driverSocketId).emit("ride_complete", payload);
}

/**
 * Ends a ride and asks both side to rate each other. ride_complete closes
 * the ride on the clients at once; the ride is then recorded (which counts
 * it for both people and is what /api/reviews checks) and each side
 * receives review_pending. Without a database the ride still ends — it just
 * can't be reviewed.
 */
function completeRide(riderId, ride) {
  endRide(riderId, ride, "completed");
  if (!pool) return;
  recordRide(ride)
    .then(() => emitReviewPending(riderId, ride))
    .catch((err) => console.error("Could not record the finished ride:", err.message));
}

/**
 * Stores a finished ride and counts it for the rider and the driver.
 * The row may already exist — it is created as soon as the rider pays,
 * which can be during the trip — so an existing row is only marked
 * completed, and a ride is counted exactly once.
 */
async function recordRide(ride) {
  await ensureSchema();
  const fare = ride.fare && typeof ride.fare === "object" ? ride.fare : {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const stored = await client.query(
      "INSERT INTO rides (id, rider_id, driver_id, pickup, dropoff, fare, matched_at, completed_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6, $7, NOW()) " +
      "ON CONFLICT (id) DO UPDATE SET completed_at = NOW() WHERE rides.completed_at IS NULL " +
      "RETURNING id",
      [ride.rideId, ride.riderUserId, ride.driverUserId, ride.pickup, ride.dropoff,
        JSON.stringify(fare), new Date(ride.startedAt)]
    );
    if (stored.rows.length) {
      await client.query(
        "UPDATE users SET total_rides = total_rides + 1 WHERE id = ANY($1::int[])",
        [[ride.riderUserId, ride.driverUserId]]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Tells the rider and the driver of a recorded ride whom to rate. */
function emitReviewPending(riderId, ride) {
  const base = { rideId: ride.rideId, pickup: ride.pickup, dropoff: ride.dropoff };
  io.to(riderId).emit("review_pending", {
    ...base,
    reviewee: { id: ride.driverUserId, name: ride.driver.name, role: "driver" }
  });
  io.to(ride.driverSocketId).emit("review_pending", {
    ...base,
    reviewee: { id: ride.riderUserId, name: ride.riderName, role: "rider" }
  });
}

/** Sends an event to every open socket of one account. */
function emitToUser(userId, event, payload) {
  for (const open of io.sockets.sockets.values()) {
    if (open.data.user && open.data.user.id === userId) {
      open.emit(event, payload);
    }
  }
}

/** Pushes a changed rating summary to every open socket of that account. */
function notifyProfileUpdate(userId, row) {
  emitToUser(userId, "profile_updated", ratingSummary(row || {}));
}

/**
 * Every socket must present a valid login token:
 *   io(url, { auth: { token } })
 * The decoded account ({ id, name, role }) is attached to socket.data.user;
 * connections without a valid token are refused.
 */
io.use((socket, next) => {
  if (!JWT_SECRET) {
    const err = new Error("Accounts aren't configured on this server (JWT_SECRET is missing).");
    err.data = { code: "auth_unavailable" };
    return next(err);
  }
  try {
    socket.data.user = verifyAccessToken(socket.handshake.auth.token);
  } catch (err) {
    // Reaches the client as connect_error (err.data is passed along).
    const refused = new Error("A valid login token is required to connect.");
    refused.data = { code: "invalid_token", reason: err.reason };
    return next(refused);
  }
  socket.data.role = socket.data.user.role;
  next();
});

io.on("connection", (socket) => {
  const user = socket.data.user; // set by the auth middleware above

  /* ---- driver events ---- */

  socket.on("driver_online", (payload = {}) => {
    if (user.role !== "driver") return; // the role comes from the account
    onlineDrivers.set(socket.id, {
      socketId: socket.id,
      userId: user.id,
      name: user.name,
      location: payload.location || null,
      busy: false
    });
    socket.emit("driver_online", { ok: true, driversOnline: onlineDrivers.size });
    broadcastDriverCount();
  });

  socket.on("driver_offline", () => {
    if (socket.data.role !== "driver") return;
    const wasInRide = [...activeRides.entries()]
      .find(([riderId, ride]) => ride.driverSocketId === socket.id);
    onlineDrivers.delete(socket.id);
    broadcastDriverCount();
    if (wasInRide) {
      const [riderId, ride] = wasInRide;
      activeRides.delete(riderId);
      io.to(riderId).emit("driver_disconnected", {
        message: "Your driver went offline. The demo ride has ended."
      });
    }
  });

  // Driver accepts a pending ride; first acceptance wins.
  socket.on("accept_ride", () => {
    if (socket.data.role !== "driver") return;
    const driver = onlineDrivers.get(socket.id);
    if (!driver || driver.busy) return;

    for (const [riderId, request] of pendingRequests) {
      pendingRequests.delete(riderId);
      const ride = {
        rideId: randomUUID(),          // identifies the ride for its reviews
        riderSocketId: riderId,
        driverSocketId: socket.id,
        riderUserId: request.riderUserId,
        driverUserId: driver.userId,
        driver: { name: driver.name },
        riderName: request.riderName,
        pickup: request.pickup,
        dropoff: request.dropoff,
        fare: request.fare,
        startedAt: Date.now(),
        paymentStatus: "unpaid",  // unpaid -> processing -> paid | failed
        paymentIntentId: null,
        paidAt: null
      };
      activeRides.set(riderId, ride);
      driver.busy = true;

      io.to(riderId).emit("ride_matched", ride);
      socket.emit("ride_matched", ride);
      // Dismiss the offer for every other idle driver.
      for (const d of onlineDrivers.values()) {
        if (d.socketId !== socket.id && !d.busy) {
          io.to(d.socketId).emit("ride_taken", { riderSocketId: riderId });
        }
      }
      return;
    }
  });

  // Driver GPS -> relayed to that driver's active rider only.
  socket.on("location_update", (payload = {}) => {
    if (socket.data.role !== "driver") return;
    const driver = onlineDrivers.get(socket.id);
    if (driver && payload.location) driver.location = payload.location;
    for (const [riderId, ride] of activeRides) {
      if (ride.driverSocketId === socket.id) {
        io.to(riderId).emit("location_update", {
          driverLocation: payload.location,
          progress: payload.progress,
          at: Date.now()
        });
      }
    }
  });

  /* ---- rider events ---- */

  socket.on("rider_request", async (payload = {}) => {
    if (user.role !== "rider") return; // the role comes from the account

    const pickup = String(payload.pickup || "").trim().slice(0, 200);
    const dropoff = String(payload.dropoff || "").trim().slice(0, 200);
    if (!pickup || !dropoff) {
      socket.emit("ride_request_failed", {
        message: "Enter a pickup and a dropoff address first."
      });
      return;
    }
    if (activeRides.has(socket.id) || pendingRequests.has(socket.id)) return;
    if (onlineDrivers.size === 0) {
      socket.emit("no_drivers", {
        message: "No drivers are online right now. Try again in a moment."
      });
      return;
    }

    // The fare is computed here, never taken from the client: it is the
    // amount the rider will be charged. It is deterministic, so it equals
    // the quote /api/fare gave for the same route.
    let fare;
    try {
      fare = await calculateFairFareCached(pickup, dropoff);
    } catch (err) {
      socket.emit("ride_request_failed", {
        message: err instanceof HttpError
          ? err.message
          : "This route couldn't be priced right now. Try again in a moment."
      });
      return;
    }
    if (!io.sockets.sockets.has(socket.id)) return; // rider left while the route was priced
    if (activeRides.has(socket.id) || pendingRequests.has(socket.id)) return;

    if (onlineDrivers.size === 0) {
      socket.emit("no_drivers", {
        message: "No drivers are online right now. Try again in a moment."
      });
      return;
    }

    const request = {
      riderSocketId: socket.id,
      riderUserId: user.id,
      riderName: user.name,
      pickup: fare.pickup,
      dropoff: fare.dropoff,
      fare,
      requestedAt: Date.now()
    };
    pendingRequests.set(socket.id, request);

    for (const d of onlineDrivers.values()) {
      if (!d.busy) io.to(d.socketId).emit("rider_request", request);
    }
  });

  /* ---- shared events ---- */

  socket.on("ride_complete", () => {
    for (const [riderId, ride] of activeRides) {
      if (ride.driverSocketId === socket.id || riderId === socket.id) {
        completeRide(riderId, ride);
      }
    }
  });

  socket.on("disconnect", () => {
    pendingRequests.delete(socket.id);

    if (onlineDrivers.has(socket.id)) {
      onlineDrivers.delete(socket.id);
      broadcastDriverCount();
      for (const [riderId, ride] of activeRides) {
        if (ride.driverSocketId === socket.id) {
          activeRides.delete(riderId);
          io.to(riderId).emit("driver_disconnected", {
            message: "Your driver disconnected. The demo ride has ended."
          });
        }
      }
      return;
    }

    for (const [riderId, ride] of activeRides) {
      if (riderId === socket.id) {
        activeRides.delete(riderId);
        const driver = onlineDrivers.get(ride.driverSocketId);
        if (driver) driver.busy = false;
        io.to(ride.driverSocketId).emit("rider_disconnected", {
          message: "Your rider disconnected. The demo ride has ended."
        });
      }
    }
  });
});

// The HTTP server starts right away and the database is connected alongside
// it (see connectDatabase), so a slow or missing database never blocks startup.
connectDatabase();

httpServer.listen(PORT, () => {
  console.log(`FairRide backend listening on http://localhost:${PORT}`);
  if (stripe) {
    console.log("Card payments: Stripe connected (destination charges, 95% to the driver).");
    if (!STRIPE_WEBHOOK_SECRET) {
      console.warn("STRIPE_WEBHOOK_SECRET is not set — payments are only confirmed through /api/stripe/confirm.");
    }
  } else {
    console.log("Card payments: off (STRIPE_SECRET_KEY is not set) — /api/stripe/* answer 503.");
  }
});
