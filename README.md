# ZEWA – Zero Waste Food Surplus Marketplace

A clean, serverless web application built strictly with **HTML, CSS, Vanilla JavaScript, and Supabase** (PostgreSQL, Auth, Storage, Realtime, and Edge Functions). No Python, FastAPI, React, or separate backend server is used.

## Project Structure

```text
ZEWA/
├── index.html
├── pages/
│   ├── login.html
│   ├── register.html
│   ├── restaurant.html
│   ├── customer.html
│   ├── delivery.html
│   └── admin.html
├── css/
│   ├── style.css
│   ├── auth.css
│   └── dashboard.css
├── js/
│   ├── config.js
│   ├── supabase.js
│   ├── ui.js
│   ├── auth.js
│   ├── restaurant.js
│   ├── customer.js
│   ├── delivery.js
│   └── admin.js
├── assets/
│   ├── icons/zewa-mark.svg
│   └── images/food-placeholder.svg
└── supabase/
    ├── schema.sql
    ├── functions.sql
    ├── policies.sql
    └── edge-functions/
        ├── create-payment/index.ts
        └── verify-payment/index.ts
```

## Setup Instructions

### 1. Create a Supabase Project & Run SQL Files
Open your Supabase Dashboard → **SQL Editor** and execute the three SQL files in order:
1. `supabase/schema.sql` — Tables, constraints, partial unique indexes, triggers, and `food-images` storage bucket.
2. `supabase/policies.sql` — Enables Row Level Security (RLS), creates non-recursive `SECURITY DEFINER` access helpers (`is_admin`, `can_access_*`), and applies table/storage policies.
3. `supabase/functions.sql` — Auth signup trigger (`handle_new_user`), dynamic supply pricing, atomic inventory reservation, expiration cleanup, delivery auto-assignment, payment confirmation, and admin/misuse RPCs.

### 2. Configure Frontend Credentials
Edit `js/config.js` and enter your **public** Supabase credentials from **Project Settings → API**:
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY` (or legacy `anon` public key)

> Never place `SUPABASE_SERVICE_ROLE_KEY` or payment gateway secrets in `js/config.js`.

### 3. Configure Server-Side Payment Verification (Supabase Edge Functions)
Deploy the two Edge Functions in `supabase/edge-functions/`:
```bash
supabase functions deploy create-payment
supabase functions deploy verify-payment
```
Set your secrets via `supabase secrets set`:
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- `PAYMENT_PROVIDER` (`razorpay` or `stripe`)
- For Razorpay: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` (and set `PAYMENT_PUBLIC_KEY` in `js/config.js` to your public Razorpay Key ID)
- For Stripe: `STRIPE_SECRET_KEY`, `APP_BASE_URL` (and set `PAYMENT_PUBLIC_KEY` in `js/config.js` to your publishable key)

### 4. Create an Admin Account
Public registration (`pages/register.html`) intentionally restricts signups to `customer`, `restaurant`, and `delivery`. To promote a user to `admin`, run this once in the Supabase SQL Editor:
```sql
UPDATE public.profiles
SET role = 'admin'
WHERE email = 'your-admin-email@example.com';
```

### 5. Run Locally
Serve the static files with any static web server (required for ES modules), for example:
```bash
npx serve .
```
Open `http://localhost:3000`.

hi, this is zewa
