"use strict";

/**
 * Automated end-to-end check of FairRide: accounts, the matching flow and
 * the ratings that follow a ride.
 * Usage: node smoke-test.js   (expects the server already running on :3000
 * with DATABASE_URL and JWT_SECRET set; FAIRRIDE_BASE overrides the origin)
 */

const { io } = require("socket.io-client");

const BASE = process.env.FAIRRIDE_BASE || "http://localhost:3000";
const PASSWORD = "correct-horse-battery";
const PICKUP = "350 5th Ave, New York, NY";
const DROPOFF = "Grand Central Terminal, New York, NY";
const stamp = Date.now().toString(36); // unique emails on every run

function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for '" + event + "'")),
      15000
    );
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Any method, with the account's token in the Authorization header.
async function api(method, path, token, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: Object.assign(
      { "Content-Type": "application/json" },
      token ? { Authorization: "Bearer " + token } : {}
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

// Request, accept and finish one ride; resolves the ride id.
async function quickRide(rider, driver) {
  const offer = once(driver, "rider_request");
  rider.emit("rider_request", { pickup: PICKUP, dropoff: DROPOFF, fare: { fairFare: 5.58 } });
  await offer;
  const riderMatched = once(rider, "ride_matched");
  const driverMatched = once(driver, "ride_matched");
  driver.emit("accept_ride");
  const [riderRide] = await Promise.all([riderMatched, driverMatched]);
  const riderDone = once(rider, "ride_complete");
  const driverDone = once(driver, "ride_complete");
  const riderReview = once(rider, "review_pending");
  const driverReview = once(driver, "review_pending");
  driver.emit("ride_complete");
  await Promise.all([riderDone, driverDone, riderReview, driverReview]);
  return riderRide.rideId;
}

function connect(token) {
  const socket = io(BASE, { transports: ["websocket"], auth: { token } });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", (err) =>
      reject(new Error("Socket with a valid token was refused: " + err.message))
    );
  });
}

function firstRefusal(socket) {
  return new Promise((resolve) => socket.once("connect_error", resolve));
}

async function main() {
  // 1. Register a driver and a rider; each response carries a login token
  const driverAccount = await post("/api/register", {
    name: "Smoke Test Driver",
    email: `smoke-driver-${stamp}@example.com`,
    password: PASSWORD,
    role: "driver"
  });
  const riderAccount = await post("/api/register", {
    name: "Smoke Test Rider",
    email: `smoke-rider-${stamp}@example.com`,
    password: PASSWORD,
    role: "rider"
  });
  for (const account of [driverAccount, riderAccount]) {
    if (account.status !== 201 || !account.data.token || !account.data.user) {
      throw new Error("Register failed: " + JSON.stringify(account));
    }
    // The sign-up time comes from the database clock, so allow some slack.
    const ageMs = Date.now() - Date.parse(account.data.user.createdAt);
    if (!(Math.abs(ageMs) < 5 * 60 * 1000)) {
      throw new Error("Register returned no current createdAt: " +
        JSON.stringify(account.data.user));
    }
  }
  console.log("1. Registered driver #" + driverAccount.data.user.id +
    " and rider #" + riderAccount.data.user.id + ", both with tokens and sign-up times");

  // 2. Login checks
  const good = await post("/api/login", {
    email: `smoke-driver-${stamp}@example.com`, password: PASSWORD
  });
  if (good.status !== 200 || good.data.user.name !== "Smoke Test Driver") {
    throw new Error("Login with the right password failed: " + JSON.stringify(good));
  }
  if (good.data.user.createdAt !== driverAccount.data.user.createdAt) {
    throw new Error("Login returned a different sign-up time than register");
  }
  if ("password_hash" in good.data.user) {
    throw new Error("Login response exposes the password hash");
  }
  const wrong = await post("/api/login", {
    email: `smoke-driver-${stamp}@example.com`, password: "not-the-password"
  });
  if (wrong.status !== 401) throw new Error("Wrong password was accepted");
  const duplicate = await post("/api/register", {
    name: "Someone Else",
    email: `smoke-driver-${stamp}@example.com`,
    password: PASSWORD,
    role: "rider"
  });
  if (duplicate.status !== 409) throw new Error("Duplicate email was accepted");
  console.log("2. Login OK; wrong password -> 401; duplicate email -> 409");

  // 3. Sockets need the token
  const anonymous = io(BASE, { transports: ["websocket"], reconnection: false });
  const refusal = await firstRefusal(anonymous);
  anonymous.close();
  const forged = io(BASE, {
    transports: ["websocket"], reconnection: false, auth: { token: "not.a.jwt" }
  });
  const forgedRefusal = await firstRefusal(forged);
  forged.close();
  for (const err of [refusal, forgedRefusal]) {
    if (!err || !err.data || err.data.code !== "invalid_token") {
      throw new Error("A socket without a valid token was accepted");
    }
  }
  console.log("3. Sockets without a valid token are refused");

  // 4. Driver connects and goes online (the name comes from the account)
  const driver = await connect(driverAccount.data.token);
  const driverAck = once(driver, "driver_online");
  driver.emit("driver_online", { name: "Ignored Client-Sent Name" });
  await driverAck;
  console.log("4. Driver online");

  // 5. Rider requests a ride -> driver receives the offer
  const rider = await connect(riderAccount.data.token);
  const driverOffer = once(driver, "rider_request");
  rider.emit("rider_request", { pickup: PICKUP, dropoff: DROPOFF, fare: { fairFare: 5.58 } });
  const offer = await driverOffer;
  if (offer.pickup !== PICKUP || offer.dropoff !== DROPOFF || offer.riderName !== "Smoke Test Rider") {
    throw new Error("driver received wrong request payload: " + JSON.stringify({
      pickup: offer.pickup, dropoff: offer.dropoff, riderName: offer.riderName
    }));
  }
  console.log("5. Driver received rider_request");

  // 6. Driver accepts -> both sides get ride_matched
  const riderMatched = once(rider, "ride_matched");
  const driverMatched = once(driver, "ride_matched");
  driver.emit("accept_ride");
  const [riderRide] = await Promise.all([riderMatched, driverMatched]);
  if (riderRide.driver.name !== "Smoke Test Driver") {
    throw new Error("rider got wrong driver name: " + riderRide.driver.name);
  }
  if (typeof riderRide.rideId !== "string") throw new Error("ride_matched carries no rideId");
  console.log("6. Ride matched: rider sees driver '" + riderRide.driver.name + "'");

  // 7. Driver GPS streams -> rider receives location_update
  const locPromise = once(rider, "location_update");
  driver.emit("location_update", { location: { lat: 40.7, lng: -73.9 }, progress: 0.3 });
  const loc = await locPromise;
  if (!loc.driverLocation || loc.driverLocation.lat !== 40.7) {
    throw new Error("location_update not relayed to rider");
  }
  console.log("7. location_update relayed to rider");

  // 8. Ride ends -> both sides get ride_complete, then review_pending
  const riderDone = once(rider, "ride_complete");
  const driverDone = once(driver, "ride_complete");
  const riderReview = once(rider, "review_pending");
  const driverReview = once(driver, "review_pending");
  rider.emit("ride_complete");
  await Promise.all([riderDone, driverDone, riderReview, driverReview]);
  const riderPending = await riderReview;
  const driverPending = await driverReview;
  const driverId = driverAccount.data.user.id;
  const riderId = riderAccount.data.user.id;
  if (typeof riderPending.rideId !== "string" || riderPending.rideId !== driverPending.rideId ||
      riderPending.rideId !== riderRide.rideId) {
    throw new Error("review_pending does not describe the same ride on both sides");
  }
  if (riderPending.reviewee.id !== driverId || riderPending.reviewee.name !== "Smoke Test Driver" ||
      riderPending.reviewee.role !== "driver") {
    throw new Error("rider was asked to review the wrong person: " + JSON.stringify(riderPending));
  }
  if (driverPending.reviewee.id !== riderId || driverPending.reviewee.name !== "Smoke Test Rider") {
    throw new Error("driver was asked to review the wrong person: " + JSON.stringify(driverPending));
  }
  console.log("8. ride_complete delivered to both sides; each side got review_pending");

  // 9. The rider account cannot act as a driver
  let wentOnline = false;
  rider.once("driver_online", () => { wentOnline = true; });
  rider.emit("driver_online");
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (wentOnline) throw new Error("a rider account was allowed to go online as a driver");
  console.log("9. Rider account cannot go online as a driver");

  const driverToken = driverAccount.data.token;
  const riderToken = riderAccount.data.token;
  const rideId = riderPending.rideId;

  // 10. The finished ride counts for both people
  const driverMe = await api("GET", "/api/me", driverToken);
  const riderMe = await api("GET", "/api/me", riderToken);
  expectStatus(driverMe, 200, "GET /api/me (driver)");
  expectStatus(riderMe, 200, "GET /api/me (rider)");
  if (driverMe.data.user.totalRides !== 1 || driverMe.data.user.averageRating !== null ||
      riderMe.data.user.totalRides !== 1 || "password_hash" in riderMe.data.user) {
    throw new Error("profile does not show 1 ride and no rating yet: " +
      JSON.stringify(driverMe.data) + JSON.stringify(riderMe.data));
  }
  console.log("10. GET /api/me: driver and rider each have 1 ride, no rating yet");

  // 11. /api/reviews needs a token and a whole-number rating from 1 to 5
  expectStatus(await api("POST", "/api/reviews"), 401, "Review without a token");
  expectStatus(await api("GET", "/api/me"), 401, "GET /api/me without a token");
  for (const rating of [0, 6, 4.5, "5", null]) {
    expectStatus(await api("POST", "/api/reviews", riderToken, { rideId, rating }),
      400, "Review with rating " + JSON.stringify(rating));
  }
  expectStatus(await api("POST", "/api/reviews", riderToken, { rating: 5 }), 400,
    "Review without a ride id");
  expectStatus(await api("POST", "/api/reviews", riderToken,
    { rideId, rating: 5, comment: "x".repeat(501) }), 400, "Over-long comment");
  console.log("11. Reviews without a token -> 401; bad rating, missing ride, long comment -> 400");

  // 12. Rider rates the driver; the driver's summary follows
  const profileEvent = once(driver, "profile_updated");
  const riderReviewSaved = await api("POST", "/api/reviews", riderToken,
    { rideId, rating: 5, comment: "Great ride!" });
  expectStatus(riderReviewSaved, 201, "Rider's review");
  const profile = await profileEvent;
  if (riderReviewSaved.data.review.revieweeId !== driverId ||
      riderReviewSaved.data.reviewee.averageRating !== 5 ||
      profile.averageRating !== 5 || profile.totalRides !== 1) {
    throw new Error("driver's rating was not updated to 5: " + JSON.stringify(riderReviewSaved.data));
  }
  const driverAfter = await api("GET", "/api/me", driverToken);
  if (driverAfter.data.user.averageRating !== 5 || driverAfter.data.user.totalRides !== 1) {
    throw new Error("GET /api/me does not show the driver's new rating");
  }
  console.log("12. Rider rated the driver 5: driver average 5.0 (1 ride)");

  // 13. The same person can't review the same ride twice
  expectStatus(await api("POST", "/api/reviews", riderToken, { rideId, rating: 1 }),
    409, "Second review of the same ride");
  console.log("13. A second review of the same ride -> 409");

  // 14. The driver rates the rider back
  expectStatus(await api("POST", "/api/reviews", driverToken, { rideId, rating: 3 }),
    201, "Driver's review");
  const riderAfter = await api("GET", "/api/me", riderToken);
  if (riderAfter.data.user.averageRating !== 3) {
    throw new Error("rider's rating was not updated to 3: " + JSON.stringify(riderAfter.data));
  }
  console.log("14. Driver rated the rider 3: rider average 3.0 (1 ride)");

  // 15. Only the two people on a ride may review it
  const outsider = await post("/api/register", {
    name: "Smoke Test Outsider",
    email: `smoke-outsider-${stamp}@example.com`,
    password: PASSWORD,
    role: "rider"
  });
  expectStatus(outsider, 201, "Outsider registration");
  expectStatus(await api("POST", "/api/reviews", outsider.data.token, { rideId, rating: 5 }),
    403, "Review by someone who was not on the ride");
  expectStatus(await api("POST", "/api/reviews", riderToken,
    { rideId: "00000000-0000-4000-8000-000000000000", rating: 5 }),
    404, "Review of an unknown ride");
  console.log("15. Someone who was not on the ride -> 403; unknown ride -> 404");

  // 16. A second ride between the same two people: counted and averaged in
  const secondRideId = await quickRide(rider, driver);
  expectStatus(await api("POST", "/api/reviews", riderToken,
    { rideId: secondRideId, rating: 4 }), 201, "Review of the second ride");
  const driverFinal = await api("GET", "/api/me", driverToken);
  const riderFinal = await api("GET", "/api/me", riderToken);
  if (driverFinal.data.user.averageRating !== 4.5 || driverFinal.data.user.totalRides !== 2 ||
      riderFinal.data.user.totalRides !== 2) {
    throw new Error("second ride/review not reflected: " +
      JSON.stringify(driverFinal.data) + JSON.stringify(riderFinal.data));
  }
  console.log("16. Second ride counted; driver average is now 4.5 (2 rides)");

  driver.close();
  rider.close();
  console.log("SMOKE TEST PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error("SMOKE TEST FAILED:", err.message);
  process.exit(1);
});
