# WedPlan API

Express API for the [WedPlan client](https://github.com/BadhonPain/WedPlan-client). It reads Better Auth users from the shared MongoDB database, verifies Better Auth JWTs with the auth server's public JWKS, and enforces account role, blocked status, and resource ownership on protected routes.

## Features

- Public approved-service listing with search, category, location, budget, and price sorting.
- Vendor service CRUD, ImgBB image uploads, customer bookings, and role-restricted booking updates.
- Admin user blocking, service review, and read-only Stripe transaction reporting.
- Stripe subscription Checkout and signature-verified webhooks for Premium activation and expiration.
- MongoDB indexes for marketplace queries, booking lookups, and idempotent Stripe transaction records.

## Stack

Express 5, MongoDB Node.js driver, Better Auth JWT/JWKS, `jose`, Stripe, and ImgBB.

## Local setup

Use Node.js 20 or newer. Install dependencies in this repository:

```powershell
npm install
```

Keep the existing `.env` file and merge in any missing entries from `.env.example`:

- `MONGODB_URI`, or existing `DB_USER` and `DB_PASSWORD`; both apps must use the same database.
- `MONGODB_DATABASE` (defaults to `wedplan-db`).
- `BETTER_AUTH_URL` (the client/auth origin) and `BETTER_AUTH_JWT_AUDIENCE` (must match the client).
- `CLIENT_URL` (allowed browser origin).
- Optional `IMGBB_API_KEY` for image uploads.
- Optional `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and recurring `STRIPE_PREMIUM_PRICE_ID`. Keep the secret key only in this server `.env`; the publishable key is not used by the Checkout redirect flow.

Start the API:

```powershell
npm run dev
```

Health check: `GET http://localhost:5000/health`.

## API overview

| Route | Access | Purpose |
| --- | --- | --- |
| `GET /api/services` | Public | Search approved and active listings |
| `GET /api/services/:id` | Signed-in | Read an approved service |
| `POST /api/services` | Vendor | Submit a listing for review |
| `GET /api/vendor/services` | Vendor | Read owned listings |
| `PATCH`, `DELETE /api/services/:id` | Owning vendor | Manage owned listings |
| `GET`, `POST /api/bookings` | Customer/vendor | Read role-owned requests or create a request |
| `PATCH /api/bookings/:id` | Booking owner/vendor | Cancel pending or respond to a pending request |
| `/api/admin/*` | Admin | Manage accounts/listings and view transactions |
| `POST /api/subscriptions/checkout` | Vendor | Create a Stripe Checkout session |
| `POST /api/stripe/webhook` | Stripe signature | Verify subscription payment events |
| `POST /api/uploads/images` | Customer/vendor | Upload profile or service photos to ImgBB |

Protected API requests use `Authorization: Bearer <Better Auth JWT>`. The client obtains that short-lived token from its Better Auth `/api/auth/token` endpoint. The API reads role and blocked status from MongoDB for every authenticated request rather than trusting client-supplied values.

## Stripe

Create a recurring Premium price in Stripe Test mode, configure the three Stripe variables, and register `POST /api/stripe/webhook` for `checkout.session.completed` and `customer.subscription.deleted`. For local development:

```powershell
stripe listen --forward-to localhost:5000/api/stripe/webhook
```

Set `STRIPE_PREMIUM_PRICE_ID` to the recurring test Price ID from Stripe (the value beginning with `price_`), not the Product ID. Set the signing secret printed by the Stripe CLI as `STRIPE_WEBHOOK_SECRET`. Premium is activated only after a verified, paid `checkout.session.completed` webhook. Return URLs do not change a user's plan.

## Repositories and deployment

- Client: [BadhonPain/WedPlan-client](https://github.com/BadhonPain/WedPlan-client)
- Server: [BadhonPain/WedPlan-server](https://github.com/BadhonPain/WedPlan-server)
- Live site: not deployed yet.
- Reference UI: [wedplan.nazmussakib.dev](https://wedplan.nazmussakib.dev/)

Configure `NEXT_PUBLIC_API_URL`, `CLIENT_URL`, and `BETTER_AUTH_URL` for the deployed origins. Never commit `.env` files or credentials.

## Vercel deployment

Deploy the client and server as separate Vercel projects:

1. Import `WedPlan-client` and set the framework preset to Next.js.
2. In the client project, set `MONGODB_URI`, `MONGODB_DATABASE`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_JWT_AUDIENCE`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `NEXT_PUBLIC_API_URL`.
3. Import `WedPlan-server` and use the repository root as the project root. The included `api/index.js` and `vercel.json` expose the Express app as a serverless function.
4. In the server project, set `MONGODB_URI`, `MONGODB_DATABASE`, `CLIENT_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_JWT_AUDIENCE`, `IMGBB_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PREMIUM_PRICE_ID`.
5. Add the deployed server URL to MongoDB Atlas Network Access and configure the Stripe webhook endpoint as `https://your-api.vercel.app/api/stripe/webhook`.
6. Redeploy both projects after changing environment variables, then verify `/health`, sign-in/JWT API requests, image upload, and a Stripe test checkout.
