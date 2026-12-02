"use strict";

/**
 * Checks the card-payment flow against a running FairRide server and the real
 * Stripe TEST-mode API. Needs the server on :3000 started with DATABASE_URL,
 * JWT_SECRET and STRIPE_WEBHOOK_SECRET (STRIPE_SECRET_KEY is read from
 * backend/.env, as the server does). FAIRRIDE_BASE overrides the origin.
 *
 * It creates test accounts in the database and, in a full run, test charges in
 * the Stripe TEST account only. No real money moves.
 *
 * Two runs are needed, because a driver can only finish Stripe's hosted
 * sign-up form in a browser:
 *
 *   node payment-test.js
 *     Checks the route validation, then asks the server for the driver's
 *     Stripe onboarding link.
 *       exit 3 = BLOCKED: Stripe refuses to create the account until the
 *                platform profile allows destination charges.
 *       exit 4 = ONBOARDING REQUIRED: open the printed link, finish Stripe's
 *                form, then run the second command.
 *
 *   FAIRRIDE_TEST_DRIVER_EMAIL=... FAIRRIDE_TEST_DRIVER_PASSWORD=... \
 *     node payment-test.js
 *     Logs in as that driver and runs the whole flow: charge, webhook,
 *     declined card, retry, and a payment made before the ride ends.
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { io } = require("socket.io-client");
const Stripe = require("stripe");

const BASE = process.env.FAIRRIDE_BASE || "http://localhost:3000";

// Confirming a PaymentIntent from a script needs a return_url (the browser's
// stripe.confirmPayment always sends one), because the dashboard may enable
// payment methods that redirect the customer.
const confirmIntent = (paymentIntentId, params) =>
  stripe.paymentIntents.confirm(paymentIntentId, Object.assign({ return_url: BASE + "/api/health" }, params));
const PASSWORD = "correct-horse-battery";
const PICKUP = "350 5th Ave, New York, NY";
const DROPOFF = "Grand Central Terminal, New York, NY";
const UNKNOWN_RIDE = "00000000-0000-4000-8000-000000000000";
const stamp = Date.now().toString(36); // unique emails on every run

const secretKey = process.env.STRIPE_SECRET_KEY || "";
if (!/^sk_test_/.test(secretKey)) {
  console.error("PAYMENT TEST NOT RUN: STRIPE_SECRET_KEY must be a TEST-mode key (sk_test_...).");
  process.exit(2);
}
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
if (!WEBHOOK_SECRET) {
  console.error("PAYMENT TEST NOT RUN: start the server with STRIPE_WEBHOOK_SECRET set; this test signs webhooks with it.");
  process.exit(2);
}
const stripe = new Stripe(secretKey);

function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for '" + event + "'")),
      20000
    );
    socket.once(event, payload => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

// Resolves with the next payload of `event`, or null if none arrives in time.
function maybe(socket, event, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve(null);
    }, ms);
    function handler(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    socket.once(event, handler);
  });
}

async function request(method, routePath, token, body, headers) {
  const res = await fetch(BASE + routePath, {
    method,
    headers: Object.assign(
      { "Content-Type": "application/json" },
      token ? { Authorization: "Bearer " + token } : {},
      headers || {}
    ),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function expectStatus(result, status, what) {
  if (result.status !== status) {
    throw new Error(what + ": expected HTTP " + status + ", got " + result.status +
      " " + JSON.stringify(result.data));
  }
}

function connect(token) {
  const socket = io(BASE, { transports: ["websocket"], auth: { token } });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", err =>
      reject(new Error("Socket with a valid token was refused: " + err.message))
    );
  });
}

// Request and accept a ride; resolves the ride as the rider sees it.
async function startRide(rider, driver) {
  const offer = once(driver, "rider_request");
  rider.emit("rider_request", { pickup: PICKUP, dropoff: DROPOFF });
  await offer;
  const riderMatched = once(rider, "ride_matched");
  const driverMatched = once(driver, "ride_matched");
  driver.emit("accept_ride");
  const [riderRide] = await Promise.all([riderMatched, driverMatched]);
  return riderRide;
}

async function endRide(rider, driver) {
  const done = Promise.all([
    once(rider, "ride_complete"), once(driver, "ride_complete"),
    once(rider, "review_pending"), once(driver, "review_pending")
  ]);
  rider.emit("ride_complete");
  await done;
}

// Sends `event` to the server exactly as Stripe would: raw body + signature.
async function deliverWebhook(event) {
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const res = await fetch(BASE + "/api/stripe/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "stripe-signature": signature },
    body: payload
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function stripeEvent(type, object) {
  return {
    id: "evt_fairride_" + stamp + "_" + Math.random().toString(36).slice(2, 8),
    object: "event",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type,
    data: { object }
  };
}

async function databaseRows() {
  if (!process.env.DATABASE_URL) return null;
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    const rides = await pool.query(
      "SELECT id, payment_status, payment_intent_id, paid_at, completed_at " +
      "FROM rides ORDER BY matched_at"
    );
    const users = await pool.query(
      "SELECT id, name, role, stripe_account_id, stripe_payouts_enabled, total_rides " +
      "FROM users ORDER BY id"
    );
    return { rides: rides.rows, users: users.rows };
  } finally {
    await pool.end();
  }
}

async function main() {
  const fullRun = Boolean(process.env.FAIRRIDE_TEST_DRIVER_EMAIL);

  // 1. Accounts: a fresh rider and outsider; the driver is either a fresh
  //    account (first run) or the one whose Stripe sign-up was finished.
  const riderAccount = await request("POST", "/api/register", null, {
    name: "Payment Test Rider", email: `pay-rider-${stamp}@example.com`,
    password: PASSWORD, role: "rider"
  });
  expectStatus(riderAccount, 201, "Rider registration");
  let driverAccount;
  if (fullRun) {
    driverAccount = await request("POST", "/api/login", null, {
      email: process.env.FAIRRIDE_TEST_DRIVER_EMAIL,
      password: process.env.FAIRRIDE_TEST_DRIVER_PASSWORD || ""
    });
    expectStatus(driverAccount, 200, "Login of the onboarded driver");
    if (driverAccount.data.user.role !== "driver") {
      throw new Error("FAIRRIDE_TEST_DRIVER_EMAIL must belong to a driver account");
    }
  } else {
    driverAccount = await request("POST", "/api/register", null, {
      name: "Payment Test Driver", email: `pay-driver-${stamp}@example.com`,
      password: PASSWORD, role: "driver"
    });
    expectStatus(driverAccount, 201, "Driver registration");
  }
  const riderToken = riderAccount.data.token;
  const driverToken = driverAccount.data.token;
  console.log("1. " + (fullRun
    ? "Logged in as driver #" + driverAccount.data.user.id + " and registered a rider #" + riderAccount.data.user.id
    : "Registered driver #" + driverAccount.data.user.id + " and rider #" + riderAccount.data.user.id));

  // 2. The payment routes insist on a login, a ride id and the right person
  expectStatus(await request("POST", "/api/stripe/pay", null, { rideId: "x" }), 401,
    "Pay without a token");
  expectStatus(await request("POST", "/api/stripe/onboard"), 401, "Onboard without a token");
  expectStatus(await request("POST", "/api/stripe/pay", riderToken, { rideId: UNKNOWN_RIDE }), 404,
    "Pay for an unknown ride");
  expectStatus(await request("POST", "/api/stripe/pay", riderToken, {}), 400,
    "Pay without a ride id");
  expectStatus(await request("POST", "/api/stripe/onboard", riderToken,
    { returnUrl: "http://localhost:5173/" }), 403, "Onboard as a rider");
  expectStatus(await request("POST", "/api/stripe/onboard", driverToken,
    { returnUrl: "http://evil.example.com/" }), 400, "Onboard with a non-https returnUrl");
  // A correctly signed event for an unknown payment is accepted and ignored.
  const signed = await deliverWebhook(stripeEvent("payment_intent.succeeded", { id: "pi_fake" }));
  if (signed.status !== 200) {
    throw new Error("A correctly signed webhook was refused: HTTP " + signed.status);
  }
  const forged = await fetch(BASE + "/api/stripe/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
    body: JSON.stringify({ id: "evt_fake", type: "payment_intent.succeeded", data: { object: { id: "pi_fake" } } })
  });
  if (forged.status !== 400) {
    throw new Error("A webhook with a bad signature was accepted: HTTP " + forged.status);
  }
  console.log("2. Payment routes: no token -> 401, bad input -> 400, wrong role -> 403, unknown ride -> 404; bad webhook signature -> 400, signed -> 200");

  if (!fullRun) {
    // 3. A ride whose driver has no Stripe account cannot be paid by card
    const driver = await connect(driverToken);
    const rider = await connect(riderToken);
    const driverAck = once(driver, "driver_online");
    driver.emit("driver_online");
    await driverAck;
    const ride = await startRide(rider, driver);
    expectStatus(await request("POST", "/api/stripe/pay", riderToken, { rideId: ride.rideId }),
      409, "Pay while the driver has no Stripe account");
    console.log("3. A driver without a Stripe account: /api/stripe/pay -> 409");
    endRide(rider, driver).catch(() => {});
    driver.close();
    rider.close();

    // 4. The onboarding link. Stripe only creates the account once the
    //    platform profile is set to destination charges.
    const onboard = await request("POST", "/api/stripe/onboard", driverToken,
      { returnUrl: "http://localhost:5173/?stripe=return" });
    if (onboard.status === 502) {
      console.log("");
      console.log("BLOCKED: Stripe refused to create the driver's account.");
      console.log("  " + String(onboard.data.error || ""));
      console.log("  Fix it in the Stripe dashboard (Test mode): Settings > Connect > Platform profile:");
      console.log("  set Funds flow to \"Destination charges\", Continue, then acknowledge the");
      console.log("  negative balance liability. Re-run this test afterwards.");
      process.exit(3);
    }
    expectStatus(onboard, 200, "Onboard");
    if (!/^https:\/\/connect\.stripe\.com\//.test(onboard.data.url || "") || !onboard.data.accountId) {
      throw new Error("Onboard returned no Stripe link: " + JSON.stringify(onboard.data));
    }
    const account = await stripe.accounts.retrieve(onboard.data.accountId);
    console.log("4. Stripe Express account created: " + account.id);
    console.log("");
    console.log("ONBOARDING REQUIRED: finish the driver's Stripe sign-up in a browser.");
    console.log("  1. Open this link (it is valid for a few minutes; click \"Connect Bank Account\"");
    console.log("     in the app for a fresh one):");
    console.log("     " + onboard.data.url);
    console.log("  2. Use Stripe's TEST details; any test bank account number is accepted.");
    console.log("  3. Then run the full test as that driver:");
    console.log("     FAIRRIDE_TEST_DRIVER_EMAIL=" + driverAccount.data.user.email +
      " FAIRRIDE_TEST_DRIVER_PASSWORD=" + PASSWORD + " node payment-test.js");
    process.exit(4);
  }

  // Full run, with a driver whose Stripe sign-up is complete.
  const driverMe = await request("GET", "/api/me", driverToken);
  expectStatus(driverMe, 200, "GET /api/me (driver)");
  const driverUser = driverMe.data.user;
  if (!driverUser.stripeAccountId) {
    console.log("ONBOARDING REQUIRED: this driver has no Stripe account yet.");
    process.exit(4);
  }
  if (driverUser.stripePayoutsEnabled !== true) {
    console.log("ONBOARDING REQUIRED: Stripe has not finished reviewing this driver's details.");
    process.exit(4);
  }
  const outsider = await request("POST", "/api/register", null, {
    name: "Payment Test Outsider", email: `pay-outsider-${stamp}@example.com`,
    password: PASSWORD, role: "rider"
  });
  const driver = await connect(driverToken);
  const rider = await connect(riderToken);
  const driverAck = once(driver, "driver_online");
  driver.emit("driver_online");
  await driverAck;
  console.log("3. Driver #" + driverUser.id + " has a connected Stripe account (" + driverUser.stripeAccountId + ")");

  // 4. The rider pays DURING the ride
  const rideA = await startRide(rider, driver);
  const fareA = rideA.fare;
  const totalCents = Math.round(fareA.total * 100); // base fare + processing fee
  const feeCents = totalCents - Math.round(fareA.driverShare * 100); // 5% + processing fee
  // The payment_complete listeners are registered in step 6, right before the charge.
  const payA = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideA.rideId });
  expectStatus(payA, 200, "Pay during the ride");
  if (payA.data.status !== "processing" || !payA.data.clientSecret || !payA.data.paymentIntentId ||
      payA.data.amount !== fareA.total || payA.data.driverShare !== fareA.driverShare) {
    throw new Error("/api/stripe/pay returned an unexpected summary: " + JSON.stringify(payA.data));
  }
  const intentA = await stripe.paymentIntents.retrieve(payA.data.paymentIntentId);
  if (intentA.amount !== totalCents || intentA.application_fee_amount !== feeCents ||
      intentA.transfer_data.destination !== driverUser.stripeAccountId ||
      intentA.currency !== "usd" || intentA.status !== "requires_payment_method") {
    throw new Error("PaymentIntent at Stripe is not the 95/5 split: amount " + intentA.amount +
      ", fee " + intentA.application_fee_amount + ", destination " + intentA.transfer_data.destination +
      ", status " + intentA.status);
  }
  console.log("4. PaymentIntent created: $" + (totalCents / 100).toFixed(2) + " charged, $" +
    (feeCents / 100).toFixed(2) + " kept by the platform (5% + processing fee), $" +
    ((intentA.amount - intentA.application_fee_amount) / 100).toFixed(2) +
    " to the driver's account " + intentA.transfer_data.destination);

  // 5. Only the rider of this ride can pay; a repeated call reuses the intent
  expectStatus(await request("POST", "/api/stripe/pay", outsider.data.token, { rideId: rideA.rideId }),
    403, "Pay as an outsider");
  expectStatus(await request("POST", "/api/stripe/pay", driverToken, { rideId: rideA.rideId }),
    403, "Pay as the driver");
  const payAgain = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideA.rideId });
  expectStatus(payAgain, 200, "Pay again");
  if (payAgain.data.paymentIntentId !== payA.data.paymentIntentId) {
    throw new Error("A second /api/stripe/pay created a second PaymentIntent");
  }
  console.log("5. Outsider and driver -> 403; asking again reuses the same PaymentIntent");

  // 6. The test card is charged; the webhook marks the ride paid
  // Listen right before charging: on a slow backend the 20 s wait in once()
  // would run out if the listeners were registered a whole ride earlier.
  const paidA = Promise.all([once(rider, "payment_complete"), once(driver, "payment_complete")]);
  const confirmedA = await confirmIntent(intentA.id, { payment_method: "pm_card_visa" });
  if (confirmedA.status !== "succeeded") {
    throw new Error("The test card was not charged: " + confirmedA.status + " " +
      JSON.stringify(confirmedA.last_payment_error));
  }
  const stillProcessing = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideA.rideId });
  if (stillProcessing.data.status === "paid") {
    // Not a failure: Stripe delivered its own payment_intent.succeeded webhook
    // to the server before this check ran.
    console.log("   (Stripe's own webhook had already marked the ride paid)");
  }
  const hookA = await deliverWebhook(stripeEvent("payment_intent.succeeded", confirmedA));
  expectStatus(hookA, 200, "payment_intent.succeeded webhook");
  const [riderPaidA, driverPaidA] = await paidA;
  for (const info of [riderPaidA, driverPaidA]) {
    if (info.rideId !== rideA.rideId || info.status !== "paid" || info.amount !== fareA.total ||
        info.driverShare !== fareA.driverShare) {
      throw new Error("payment_complete carried the wrong figures: " + JSON.stringify(info));
    }
  }
  const afterA = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideA.rideId });
  if (afterA.data.status !== "paid" || !afterA.data.paidAt) {
    throw new Error("The ride is not marked paid after the webhook: " + JSON.stringify(afterA.data));
  }
  console.log("6. Card charged; webhook -> payment_complete on both sides; ride marked paid at " + afterA.data.paidAt);

  // 7. Ending the ride counts it once for both people
  await endRide(rider, driver);
  const driverAfterA = await request("GET", "/api/me", driverToken);
  const riderAfterA = await request("GET", "/api/me", riderToken);
  // Counted exactly once: one more ride than each account had before (the
  // test driver may already have finished rides from earlier runs).
  const ridesBeforeA = { driver: driverUser.totalRides, rider: riderAccount.data.user.totalRides };
  if (driverAfterA.data.user.totalRides !== ridesBeforeA.driver + 1 ||
      riderAfterA.data.user.totalRides !== ridesBeforeA.rider + 1) {
    throw new Error("The paid ride was not counted exactly once: driver " +
      driverAfterA.data.user.totalRides + " (was " + ridesBeforeA.driver + "), rider " + riderAfterA.data.user.totalRides);
  }
  console.log("7. Ride ended: stored once, counted once for the rider and the driver");

  // 8. A second ride, paid after it ends: declined first, then paid
  const rideB = await startRide(rider, driver);
  await endRide(rider, driver);
  const fareB = rideB.fare;
  const payB = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideB.rideId });
  expectStatus(payB, 200, "Pay after the ride");
  const riderFailed = once(rider, "payment_failed");
  let declined;
  try {
    declined = await confirmIntent(payB.data.paymentIntentId,
      { payment_method: "pm_card_chargeDeclined" });
  } catch (err) {
    // A declined confirm throws; Stripe attaches the PaymentIntent to the error.
    if (!err.payment_intent) throw err;
    declined = err.payment_intent;
  }
  if (declined.status !== "requires_payment_method") {
    throw new Error("The declined test card was not refused: " + declined.status);
  }
  const hookB = await deliverWebhook(stripeEvent("payment_intent.payment_failed", declined));
  expectStatus(hookB, 200, "payment_intent.payment_failed webhook");
  const failedInfo = await riderFailed;
  if (failedInfo.rideId !== rideB.rideId || failedInfo.status !== "failed" || !failedInfo.message) {
    throw new Error("payment_failed carried the wrong data: " + JSON.stringify(failedInfo));
  }
  const confirmB = await request("POST", "/api/stripe/confirm", riderToken, { rideId: rideB.rideId });
  if (confirmB.data.status !== "failed") {
    throw new Error("The ride is not marked failed after the decline: " + JSON.stringify(confirmB.data));
  }
  console.log("8. Declined card: payment_failed to the rider (" + failedInfo.message + "), ride marked failed");

  // 9. The retry charges the PaymentIntent again; /api/stripe/confirm also settles
  //    it when Stripe's own webhook is late
  const retryB = await request("POST", "/api/stripe/pay", riderToken, { rideId: rideB.rideId });
  expectStatus(retryB, 200, "Pay again after a decline");
  // A declined PaymentIntent can be retried with another card, so the server
  // hands back the same one (or a fresh one if Stripe cancelled it).
  if (!retryB.data.paymentIntentId || retryB.data.status !== "processing") {
    throw new Error("The retry did not restart the payment: " + JSON.stringify(retryB.data));
  }
  // Listen before charging: Stripe's real webhook can reach the server first.
  const driverPaidB = once(driver, "payment_complete");
  const confirmedRetry = await confirmIntent(retryB.data.paymentIntentId,
    { payment_method: "pm_card_visa" });
  if (confirmedRetry.status !== "succeeded") {
    throw new Error("The retry was not charged: " + confirmedRetry.status);
  }
  const confirmRetry = await request("POST", "/api/stripe/confirm", riderToken, { rideId: rideB.rideId });
  if (confirmRetry.data.status !== "paid" || !confirmRetry.data.paidAt) {
    throw new Error("/api/stripe/confirm did not mark the retry paid: " + JSON.stringify(confirmRetry.data));
  }
  const driverB = await driverPaidB;
  if (driverB.rideId !== rideB.rideId || driverB.driverShare !== fareB.driverShare) {
    throw new Error("The driver was not told about the retry: " + JSON.stringify(driverB));
  }
  console.log("9. Retry after the decline: charged, marked paid, driver told");

  // 10. What the database holds now
  const rows = await databaseRows();
  if (rows) {
    const stored = rows.rides.filter(r => r.id === rideA.rideId || r.id === rideB.rideId);
    if (stored.length !== 2 || stored.some(r => r.payment_status !== "paid" || !r.paid_at || !r.completed_at)) {
      throw new Error("The rides table does not hold two paid, completed rides: " + JSON.stringify(stored));
    }
    console.log("10. Database rows for these rides:");
    for (const r of stored) {
      console.log("    " + r.id + "  " + r.payment_status + "  intent " + r.payment_intent_id +
        "  paid " + r.paid_at.toISOString() + "  completed " + r.completed_at.toISOString());
    }
  } else {
    console.log("10. Database check skipped (DATABASE_URL is not set for this test)");
  }

  driver.close();
  rider.close();
  console.log("PAYMENT TEST PASSED");
  process.exit(0);
}

main().catch(err => {
  console.error("PAYMENT TEST FAILED:", err.message);
  process.exit(1);
});
