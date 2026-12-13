<div align="center">

# WedPlan API

### The secure backend for the WedPlan wedding marketplace.

Express API for service discovery, vendor operations, booking workflows, administrator tools, ImgBB uploads, and Stripe Premium subscriptions.

[![Live website](https://img.shields.io/badge/Live%20website-wed--plan--client--beta.vercel.app-31584a?style=for-the-badge)](https://wed-plan-client-beta.vercel.app/)
[![Express](https://img.shields.io/badge/Express-5-111827?logo=express&logoColor=white&style=flat-square)](https://expressjs.com/)
[![MongoDB](https://img.shields.io/badge/MongoDB-7-47A248?logo=mongodb&logoColor=white&style=flat-square)](https://www.mongodb.com/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-5FA04E?logo=nodedotjs&logoColor=white&style=flat-square)](https://nodejs.org/)

</div>

---

## Overview

WedPlan API powers the separate [Next.js client](https://github.com/BadhonPain/WedPlan-client). It shares the Better Auth MongoDB database, verifies signed JWTs against the auth application's JWKS, and enforces roles, account status, and resource ownership on protected operations.

## Links

- **Live client:** [wed-plan-client-beta.vercel.app](https://wed-plan-client-beta.vercel.app/)
- **Live API health:** [wed-plan-server-three.vercel.app/health](https://wed-plan-server-three.vercel.app/health)
- **Client repository:** [BadhonPain/WedPlan-client](https://github.com/BadhonPain/WedPlan-client)
- **API repository:** [BadhonPain/WedPlan-server](https://github.com/BadhonPain/WedPlan-server)
- **Design reference:** [Customer Specification plus AI suggestion plus Self-Thinking]

## Capabilities

- Public service browsing with name, category, location, and budget filters.
- Newest, ascending-price, descending-price, and featured sorting.
- Vendor-owned service creation, editing, availability controls, and deletion.
- Customer booking requests with ownership checks and duplicate active-request prevention.
- Vendor acceptance/rejection and customer cancellation of pending requests.
- Admin user blocking, service moderation, and read-only transaction reporting.
- ImgBB image uploads with server-side validation and file-size limits.
- Stripe Checkout subscriptions; Premium changes only after verified webhook events.
- JWT authentication, database-backed roles, blocked-account checks, and resource authorization.

## Technology

| Area | Technologies |
| --- | --- |
| Runtime and API | Node.js 20+, Express 5 |
| Database | MongoDB Node.js driver |
| Authentication | Better Auth JWT, JWKS, `jose` |
| Payments | Stripe Checkout and signed webhooks |
| Images | ImgBB |
| Hosting | Vercel serverless function |

## Local development

### Requirements

- Node.js 20 or newer
- npm
- A MongoDB database shared with the client
- Optional ImgBB and Stripe credentials for those integrations

Install dependencies and create a local environment file:

```powershell
npm install
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Configure `.env`:

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Yes, unless using `DB_USER` and `DB_PASSWORD` | MongoDB connection string |
| `MONGODB_DATABASE` | No | Shared database name; defaults to `wedplan-db` |
| `PORT` | No | Local server port; defaults to `5000` |
| `CLIENT_URL` | Yes | Exact client origin allowed by CORS and used for Stripe return URLs |
| `BETTER_AUTH_URL` | Yes | Client/auth origin used to resolve Better Auth JWKS |
| `BETTER_AUTH_JWT_AUDIENCE` | Yes | JWT audience; must match the client setting |
| `IMGBB_API_KEY` | For image uploads | ImgBB server-side API key |
| `STRIPE_SECRET_KEY` | For Checkout | Stripe secret API key |
| `STRIPE_WEBHOOK_SECRET` | For webhooks | Stripe endpoint signing secret |
| `STRIPE_PREMIUM_PRICE_ID` | For Premium Checkout | Recurring Stripe Price ID, beginning with `price_` |
| `DB_USER`, `DB_PASSWORD` | Alternative to `MONGODB_URI` | Atlas credentials used by the legacy URI fallback |

Start the API:

```powershell
npm run dev
```

The API starts at `http://localhost:5000`. Check `http://localhost:5000/health` for a JSON health response.

## API reference

All protected routes require:

```text
Authorization: Bearer <Better Auth JWT>
```

| Method and route | Access | Description |
| --- | --- | --- |
| `GET /health` | Public | Health check |
| `GET /api/services` | Public | Search approved and active listings |
| `GET /api/services/:id` | Signed-in user | Read an approved, active listing |
| `POST /api/services` | Vendor | Submit a listing for administrator review |
| `GET /api/vendor/services` | Vendor | List the signed-in vendor's services |
| `PATCH /api/services/:id` | Owning vendor | Edit a listing or its availability |
| `DELETE /api/services/:id` | Owning vendor | Delete a listing |
| `GET /api/dashboard/summary` | Signed-in user | Role-specific dashboard statistics |
| `GET /api/bookings` | Customer or vendor | List requests owned by the signed-in user |
| `POST /api/bookings` | Customer | Create a booking request |
| `PATCH /api/bookings/:id` | Booking owner/vendor | Cancel a pending request or respond to one |
| `PATCH /api/profile` | Customer or vendor | Update permitted profile fields |
| `/api/admin/users/*` | Admin | Search accounts and block/unblock users |
| `/api/admin/services/*` | Admin | Search, review, and remove services |
| `GET /api/admin/transactions` | Admin | View verified Stripe transactions |
| `POST /api/uploads/images` | Customer or vendor | Upload an image to ImgBB (4 MB max) |
| `POST /api/subscriptions/checkout` | Vendor | Create a Premium Stripe Checkout session |
| `POST /api/stripe/webhook` | Stripe signature | Process subscription events |

The API derives identity and role from the verified token and MongoDB user record; it does not trust a client-supplied user ID or role.

## Data model

Better Auth manages the authentication collections. The API uses the marketplace collections below:

- **`services`** — vendor reference, category, description, price, location, image URLs, review status, availability, timestamps.
- **`bookings`** — service, vendor, and customer references; event details; message; status; timestamps.
- **`transactions`** — vendor reference, plan, amount/currency, Stripe session/subscription IDs, payment status, timestamp.

Indexes are created for service discovery, booking lookups, and idempotent Stripe session records at API startup.

## Security and business rules

- Protected API routes verify JWT signature, issuer, audience, and expiry.
- Roles and blocked status are read from MongoDB for every authenticated request.
- Vendor service and booking operations check ownership on the server.
- Free vendors may have up to three active approved services; Premium vendors may have more.
- Duplicate active booking requests for the same service and event date are rejected.
- Only pending bookings can be accepted, rejected, or cancelled.
- Stripe Checkout is created for the authenticated vendor; the client cannot select a vendor account.
- Premium activation requires a valid Stripe signature and a paid Checkout completion event.
- Admin transaction tools are read-only; payment status is not editable through the API.
- Never commit `.env` files, API keys, OAuth secrets, database credentials, or Stripe secrets.

## Stripe test mode

1. Create a recurring Premium Price in Stripe Test mode.
2. Set its `price_...` identifier as `STRIPE_PREMIUM_PRICE_ID`.
3. Configure `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` on the server only.
4. Register the webhook endpoint for:
   - `checkout.session.completed`
   - `customer.subscription.deleted`

For local development, forward events to the local API:

```powershell
stripe listen --forward-to localhost:5000/api/stripe/webhook
```

Use the signing secret printed by Stripe CLI as `STRIPE_WEBHOOK_SECRET`. Payment return URLs never grant Premium access by themselves.

## Deploy to Vercel

The API is configured as a Vercel serverless function through `api/index.js` and `vercel.json`.

1. Import `BadhonPain/WedPlan-server` as a Vercel project.
2. Set the framework preset to **Other** and the project root to the repository root.
3. Add `MONGODB_URI`, `MONGODB_DATABASE`, `CLIENT_URL`, `BETTER_AUTH_URL`, and `BETTER_AUTH_JWT_AUDIENCE`.
4. Add `IMGBB_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PREMIUM_PRICE_ID` when enabling those features.
5. Add the client production origin to CORS via `CLIENT_URL`. Use that same client origin for `BETTER_AUTH_URL`.
6. Configure MongoDB Atlas network access for the deployed API.
7. Set the Stripe webhook URL to `https://your-api-domain/api/stripe/webhook` and subscribe to the events listed above.
8. Set the deployed API origin as `NEXT_PUBLIC_API_URL` in the client Vercel project, then redeploy the client.
9. Verify `https://your-api-domain/health`, auth/JWKS requests, image uploads, booking permissions, and Stripe test events.

See the client repository's [Vercel setup](https://github.com/BadhonPain/WedPlan-client#deploy-to-vercel) for frontend deployment instructions.

## Administrator provisioning

Administrator accounts cannot be created through public registration. Register the account, then assign `role: "admin"` to its Better Auth user record using a trusted database session. Keep evaluation credentials private and provide them only through an approved submission channel.

## Operational notes

- The shared development database contains fictional preview listings; remove demo records before a production launch if they are not wanted.
- Image uploads require `IMGBB_API_KEY`.
- Premium checkout requires the Stripe secret, recurring Price ID, and webhook signing secret.
- Keep the client and API on the same MongoDB database with matching auth issuer/audience values.
