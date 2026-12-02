# FairRide - P2P Rideshare Matching

> **Demo project** — fares are simulated, and card payments run through Stripe in **test mode** (no real money moves). See the [Important Disclaimer](#important-disclaimer) before running it.

FairRide is a peer-to-peer rideshare matching app. Riders request a ride and are matched in real time with an online driver — with economics designed to favor both sides of the marketplace:

- **Riders pay 20% less** than a comparable standard rideshare trip
- **Drivers keep 95%** of every fare
- **The platform takes only 5%**

By contrast, traditional rideshare platforms typically commission 25–40%+ of each fare. FairRide demonstrates how a lean matching service could pass those savings back to riders and drivers.

## The Economic Model

Fares are simulated from a baseline "standard rideshare" estimate for the route (deterministic per origin/destination pair):

```
FairFare    = baseline × 0.80   // rider pays 20% less
DriverShare = FairFare × 0.95   // driver keeps 95%
PlatformFee = FairFare × 0.05   // platform keeps 5%
ProcessingFee = ceil((2.9% × FairFare + $0.30) / 0.971)   // card fee, paid by the rider
Total       = FairFare + ProcessingFee   // what the rider pays by card
```

| Party | Share | Example — $12.00 baseline trip |
|---|---|---|
| Rider pays | 80% of baseline (the base fare) | $9.60 |
| Rider also pays | card processing fee: 2.9% + 30¢, rounded up to the cent | $0.60 |
| Rider's total | base fare + processing fee | $10.20 |
| Driver keeps | 95% of the base fare | $9.12 |
| Platform fee | 5% of the base fare | $0.48 |

The breakdown is shown for every quote and every ride, and the same split is applied when a ride is paid by card: the rider is charged the base fare plus a card processing fee through Stripe, the platform's 5% and the processing fee are taken as Stripe's application fee, and the remaining 95% of the base fare goes to the driver's own Stripe account (see [Card Payments](#card-payments-stripe-connect)).

## Features

- **Accounts for riders and drivers** — sign up with a name, email, password and role, then log in. Passwords are stored only as bcrypt hashes in PostgreSQL, and every login session and realtime connection carries a signed login token (JWT) that the backend verifies.
- **Real-time WebSocket matching** — riders and drivers connect over Socket.io; a ride request is broadcast to every online driver, and the first driver to accept wins the ride (other drivers' offers are dismissed automatically).
- **Haversine distance calculation** — pickup and dropoff addresses are geocoded via OpenStreetMap (Nominatim), and trip distance is computed with the haversine formula.
- **Simulated live GPS tracking** — the driver's browser streams interpolated route coordinates to the rider every 2 seconds, rendered as a live progress track with the driver's current position.
- **Rider and driver dashboards** — the page opens on a Login / Sign Up screen and, once signed in, shows the dashboard for that account's role: riders get a fare quote and search for drivers; drivers go online and accept ride requests from a modal that names the rider.
- **Two-way ratings** — every completed ride is stored, and the rider and the driver are then each asked to rate the other person from 1 to 5 stars with an optional comment. Each review updates the other person's average rating, and the header of each dashboard shows the signed-in user's own rating and ride count.
- **Card payments with Stripe Connect** — after a ride the rider can pay by card (optional). The backend creates a Stripe destination charge, so the fare splits exactly like the model: the platform's 5% is the application fee and 95% is routed to the driver's connected Stripe account. Drivers connect their bank account through Stripe's hosted sign-up, straight from the dashboard.

## Screenshots

![Rider View](screenshot-rider.png)

![Driver View](screenshot-driver.png)

## Tech Stack

- **Node.js** + **Express** — REST endpoints (`/api/fare`, `/api/register`, `/api/login`, `/api/me`, `/api/reviews`, `/api/stripe/*`, `/api/health`)
- **Socket.io** — real-time ride matching and GPS streaming (every connection must present a valid login token)
- **PostgreSQL** (`pg`) — user accounts, completed rides, reviews and payment status; the tables are created (and older databases upgraded) automatically at startup
- **bcrypt** + **JSON Web Tokens** (`jsonwebtoken`) — password hashing and signed login tokens
- **Stripe** (`stripe` npm package + Stripe.js Payment Element) — card payments with Stripe Connect: the rider pays, the platform takes 5% and 95% goes to the driver
- **Vanilla JS/HTML/CSS** — single-file frontend, no framework, no build step

## Project Structure

```
FairRide/
├── index.html          # Single-page frontend (login, rider and driver views)
├── README.md
└── backend/
    ├── server.js       # Express + Socket.io server: accounts, fare engine, matching, reviews, Stripe payments
    ├── smoke-test.js   # Automated end-to-end test of accounts, matching and reviews
    ├── payment-test.js # Two-stage test of the Stripe payment flow (uses your Stripe test keys)
    ├── render.yaml     # Render deployment spec (with notes for the manual setup)
    ├── package.json
    ├── .env.example    # PORT, DATABASE_URL, JWT_SECRET, STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET
    └── .gitignore
```

## How to Run

Requires **Node.js 18+** and a **PostgreSQL** database you can connect to — either one installed locally or a hosted one (for example the *External Database URL* of a Render database, which also works from a laptop). A Stripe account is optional: card payments need a **test-mode** secret key, and everything else runs without one. Python 3 is optional, for serving the frontend.

1. **Configure and start the backend** (from the repository root):

   ```bash
   cd backend
   npm install
   cp .env.example .env    # Windows: copy .env.example .env
   ```

   Edit `backend/.env` and set:

   - `DATABASE_URL` — your PostgreSQL connection string, e.g. `postgres://user:password@host:5432/fairride`
   - `JWT_SECRET` — a long random string used to sign login tokens. Generate one with:

     ```bash
     node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
     ```

   - `STRIPE_SECRET_KEY` — a Stripe **secret key in test mode** (optional: without it the payment endpoints answer `503` and everything else keeps working)
   - `STRIPE_WEBHOOK_SECRET` — the signing secret of your Stripe webhook endpoint, see [Card Payments](#card-payments-stripe-connect)

    Then start the server:

   ```bash
   node server.js
   ```

   The server listens on `http://localhost:3000`, creates (or upgrades) the `users`, `rides` and `reviews` tables automatically, and also serves the Socket.io browser client. The port can be overridden with `PORT` in the `.env` file. Without `DATABASE_URL` and `JWT_SECRET` the server still starts and quotes fares, but registration and login answer `503` and realtime connections are refused. Without `STRIPE_SECRET_KEY` the payment endpoints answer `503` as well, and everything else keeps working.

2. **Serve the frontend** (from the repository root):

   ```bash
   python -m http.server 5173
   ```

   Open `http://localhost:5173`. (Opening `index.html` directly in a browser also works.)

3. **Test the matching flow with two browser windows.** A browser profile stays signed in as one account, so use one normal window and one incognito window (or two different browsers):

   - **Window A — Driver:** on the **Sign Up** tab enter a name, email and password, choose **I am a Driver**, click **Create Account**, then click **Go Online**.
   - **Window B — Rider:** sign up the same way as **I am a Rider**, enter a pickup and dropoff (e.g. `350 5th Ave, New York, NY` → `Grand Central Terminal, NY`), click **Get Fair Fare**, then **Find a Driver**.
   - Window A shows a ride-request modal naming the rider → click **Accept Ride**. Both windows switch to **Ride in Progress**: the rider sees the driver's name, the exact 95/5 payout breakdown, and a live GPS progress track fed by the driver's simulated location stream. Either window can click **End Ride** to finish. Both windows then open a **Rate your rider** / **Rate your driver** modal: pick 1–5 stars, optionally add a comment, and submit (or skip). The rating shows up in the other person's header next to their name, e.g. `⭐ 4.8 (12 rides)`. **Log Out** (top right) signs the window out.

    **Paying by card (optional):** after the ride ends, Window B shows **Pay for your ride**. Click **Pay Now**, enter the test card `4242 4242 4242 4242` with any future expiry and any CVC, and click **Pay**. The box turns to **Payment Complete ✓** once Stripe confirms the payment, and Window A shows the driver that the ride was paid. This needs the Stripe setup described under [Card Payments](#card-payments-stripe-connect); until the driver has connected a bank account, the payment window says so instead.

**Automated test:** with the backend running and its database reachable, `cd backend && npm test` registers a driver and a rider, checks login and token validation, then drives both clients through the entire flow — fare quote → driver online → rider request → match → GPS relay → ride completion → review prompts — and finally submits reviews in both directions, including the ones the server must reject, and checks the stored averages.

**Payment test:** `cd backend && npm run test:payments` talks to the real Stripe API with your test-mode keys. Start the backend with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set, then run the test with the same `STRIPE_WEBHOOK_SECRET` in its environment. It works in two stages. The first run checks everything the payment endpoints must reject, then stops at onboarding and prints the link for the driver's Stripe sign-up. After that driver has completed the hosted sign-up, run it again with `FAIRRIDE_TEST_DRIVER_EMAIL` set to the driver's email: it then pays a ride (a signed `payment_intent.succeeded` event stands in for Stripe's webhook), tries a declined card, and retries with a new payment.

## Deployment

The demo is split into a static frontend (Netlify), a Node backend (Render) and a PostgreSQL database (Render):

1. **Backend:** `backend/render.yaml` describes a free Render web service (root directory `backend`, build `npm install`, start `node server.js`). Create it in the Render dashboard from this GitHub repository — Render adds a random suffix to the URL if the name is already taken, so copy the final URL from the dashboard.
2. **Database:** in the Render dashboard choose **New → PostgreSQL**, pick the same region as the backend, and create it. When both are in the same region, use the database's **Internal URL** from its **Connect** menu; from anywhere else, use the **External URL** (the backend handles both, with or without TLS).
3. **Environment variables:** open the backend web service → **Environment** → add `DATABASE_URL` (the database URL from step 2) , `JWT_SECRET` (a long random string) and — for card payments — `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (see [Card Payments](#card-payments-stripe-connect)) → save and deploy.
4. **Deploy the code:** push to GitHub. Render redeploys the backend on every push.
5. **Frontend:** drag-and-drop the repository folder into <https://app.netlify.com/drop>, or connect the site to the GitHub repository to deploy on every push.

The frontend connects **directly** to the Render backend in production: the Socket.io client script, the REST API and the WebSocket all go to `https://fairride-backend-4rsc.onrender.com`, with no proxy in between. (The backend accepts cross-origin requests, so any frontend domain works.) It picks the backend origin automatically: `window.FAIRRIDE_BACKEND_URL` if set, `http://localhost:3000` during local development, and the Render URL everywhere else. To use a different backend, change the URL in `index.html`.

On Render's free plan the backend sleeps after 15 minutes without traffic, so the first visit after a quiet period pauses while it wakes up. Render's free PostgreSQL databases expire 30 days after creation — upgrade the database to a paid plan before then to keep the accounts.

## Card Payments (Stripe Connect)

Paying by card is optional and happens **after** a ride. The backend uses Stripe **destination charges**, so each payment splits exactly as the fare model does:

| Party | Gets | Example — $9.60 base fare |
|---|---|---|
| Rider pays | the base fare | $9.60 |
| Rider also pays | the card processing fee (2.9% + 30¢, rounded up to the cent) | $0.60 |
| Rider's total | base fare + processing fee | $10.20 |
| Platform keeps | 5% of the base fare plus the processing fee (Stripe's `application_fee_amount`); the processing fee covers Stripe's card fee | $0.48 + $0.60 |
| Driver receives | 95% of the base fare, routed to the driver's own Stripe account | $9.12 |

Stripe's card-processing fee is billed to the platform, so the rider pays a processing fee of 2.9% + 30¢ on top of the base fare (rounded up to the cent, so it covers Stripe's charge on the whole amount). The driver still receives the full 95% of the base fare.

**How a payment flows:** the rider clicks **Pay Now** → `POST /api/stripe/pay` creates a Stripe PaymentIntent for the ride's total (base fare + processing fee) with `transfer_data.destination` set to the driver's Stripe account → the card details are entered in Stripe's Payment Element (Stripe.js, loaded from `js.stripe.com`) → Stripe notifies the backend through a signed webhook (`payment_intent.succeeded`) → the ride is marked as paid in the database and both the rider and the driver see **Payment Complete ✓**. If a webhook is delayed, `POST /api/stripe/confirm` asks Stripe for the outcome directly. A ride only counts as paid when Stripe says so.

**Setup:**

1. **Platform profile** (one-time): in the Stripe dashboard open <https://dashboard.stripe.com/settings/connect/platform-profile> with **Test mode** switched on, set **Funds flow** to **Destination charges**, then acknowledge the **negative balance liability**. Stripe refuses to create connected accounts for destination charges until both are done. Repeat this in live mode before launching.
2. **Environment variables:** set `STRIPE_SECRET_KEY` (a test-mode secret key) and `STRIPE_WEBHOOK_SECRET` on the backend. `STRIPE_COUNTRY` optionally sets the country of new driver accounts (default `US`).
3. **Webhook endpoint:** in the Stripe dashboard open *Developers → Webhooks → Add endpoint*, use `https://<your-backend>/api/stripe/webhook` and select the events `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`, `account.deauthorized` and `account.application.deauthorized` (newer Stripe dashboards list the disconnect event only under the last name; in Workbench the event search works on the *All events* tab, not on *Suggested*). Copy the endpoint's signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`. The endpoint rejects every request without a valid signature.
4. **Publishable key:** `index.html` loads Stripe.js with the key in `STRIPE_PUBLISHABLE_KEY` (overridable with `window.FAIRRIDE_STRIPE_PUBLISHABLE_KEY`). It is a **test** key. Replace it with the live publishable key — together with a live secret key — only when you launch.
5. **Drivers:** a driver clicks **Connect Bank Account** on the dashboard. That creates a Stripe Express account and redirects to Stripe's hosted sign-up, where the driver enters the bank details. The **Bank Connected ✓** badge appears once the account exists; payouts are enabled when Stripe has finished its checks.

**Testing:** in test mode use the card `4242 4242 4242 4242` with any future expiry and any CVC. `npm run test:payments` (see [How to Run](#how-to-run)) exercises the server side against the real Stripe test API.

**Not included:** refunds and cancellations, receipts, disputes, and passing Stripe's fees on to drivers. Every payment is listed in the Stripe dashboard.

## REST API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/register` | none | Create an account (`name`, `email`, `password`, `role`) and return `{ token, user }` |
| `POST /api/login` | none | Verify `email` and `password` and return `{ token, user }` |
| `GET /api/me` | JWT | The signed-in account's profile, including its rating summary |
| `POST /api/reviews` | JWT | Rate the other person after a ride: `rideId`, `rating` (1–5) and an optional `comment` (up to 500 characters) |
| `GET /api/fare` | none | Fare quote for `pickup` and `dropoff` |
| `POST /api/stripe/onboard` | JWT (driver) | Create the driver's Stripe Express account and return `{ url }`, the link to Stripe's hosted sign-up; body `{ returnUrl }` |
| `POST /api/stripe/pay` | JWT (rider) | Start the card payment for `{ rideId }`: returns the payment summary and the `clientSecret` for Stripe Elements |
| `POST /api/stripe/confirm` | JWT (rider) | Ask Stripe for the outcome of the ride's payment (the fallback when a webhook is delayed) |
| `POST /api/stripe/webhook` | Stripe signature | Receives `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`, `account.deauthorized` and `account.application.deauthorized` |
| `GET /api/health` | none | Service status |

`user` is the account's public profile, `{ id, name, email, role, createdAt, averageRating, totalRides, stripeAccountId, stripePayoutsEnabled }` (the two Stripe fields are `null` and `false` for riders). `createdAt` is the sign-up time recorded by the database; accounts created before the column existed have `null`. `totalRides` counts the account's completed rides, and `averageRating` is the mean of the reviews the account has received (1–5), or `null` before the first review.

Login tokens expire after 7 days. Realtime connections must present one: `io(backendUrl, { auth: { token } })`. A connection without a valid token is refused before any event is handled, and a client whose token is no longer valid is sent back to the login screen.

Endpoints marked **JWT** expect the header `Authorization: Bearer <token>`. A review is only accepted from the rider or the driver of that ride, once per person per ride (a second one returns `409`). Each new review recalculates the rated person's `averageRating`, and that person's open connections are notified through `profile_updated`.

## Realtime Events

| Event | Direction | Purpose |
|---|---|---|
| `driver_online` | driver → server | Register as an available driver (driver accounts only; the name comes from the account) |
| `rider_request` | rider → server → drivers | Broadcast the ride request (rider name, route and fare breakdown) |
| `accept_ride` | driver → server | Accept the ride — first driver to accept wins |
| `ride_matched` | server → rider & driver | Ride is active; both receive the names, the payout breakdown and the ride's payment status |
| `location_update` | driver → server → rider | Live driver GPS position and trip progress |
| `ride_complete` | either side → both | End the ride: it is stored, and both views reset |
| `review_pending` | server → rider & driver | Sent right after a ride ends: each side is asked to rate the other (includes the `rideId` and the other person's name and role) |
| `profile_updated` | server → account | The account's rating summary changed because someone submitted a review |
| `payment_complete` | server → rider & driver | The ride was paid by card (amount, currency and the driver's share); sent when Stripe confirms the payment |
| `payment_failed` | server → rider | The card payment was declined, with the reason |
| `stripe_account_updated` | server → driver | The driver's Stripe account was connected, finished or disconnected |

The fare attached to a ride request is computed by the server for that route. A fare supplied by the client is ignored, so the amount charged by card always equals the quote the rider saw.

## Important Disclaimer

> **FairRide is a peer-to-peer matching service. Drivers must maintain their own commercial insurance.**

This project is a **software demonstration**, not an operating transportation service:

- Fares are **simulated**. Card payments go through Stripe in **test mode**: no real money is charged or paid out. Going live needs live API keys, Stripe's approval of the platform and of every driver, and things this demo does not have (refunds, receipts, dispute handling).
- Accounts are for demonstration only: there is no email verification, no password reset, and no vetting of drivers or riders (background checks, licence or insurance validation).
- Reviews are stored exactly as submitted: there is no moderation, no filtering, and no way to report or delete a review.
- Operating a real transportation network company (TNC) or peer-to-peer rideshare service is subject to **local regulations** — including licensing, permits, background checks, vehicle inspections, and commercial insurance requirements — which vary by city, state, and country. Drivers and operators are solely responsible for compliance with all applicable laws.
- This project is **not affiliated with, endorsed by, or connected to** Uber, Lyft, or any other rideshare company.
- **Do not use this software to operate an unlicensed rideshare service.**
