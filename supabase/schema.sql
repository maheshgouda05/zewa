-- ============================================================================
-- ZEWA Zero Waste Food Surplus Marketplace
-- Supabase PostgreSQL Schema (Tables, Constraints, Indexes, Triggers, Storage)
-- Run order: 1. schema.sql  ->  2. policies.sql  ->  3. functions.sql
-- Safe to re-run: does not drop existing tables or delete user data.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. PROFILES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  full_name text NOT NULL CHECK (char_length(trim(full_name)) >= 2),
  phone text,
  role text NOT NULL DEFAULT 'customer'
    CHECK (role IN ('restaurant', 'customer', 'delivery', 'admin')),
  is_active boolean NOT NULL DEFAULT true,
  no_show_count integer NOT NULL DEFAULT 0 CHECK (no_show_count >= 0),
  cancellation_count integer NOT NULL DEFAULT 0 CHECK (cancellation_count >= 0),
  misuse_reports_count integer NOT NULL DEFAULT 0 CHECK (misuse_reports_count >= 0),
  last_latitude double precision,
  last_longitude double precision,
  address_text text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_profiles_role ON public.profiles(role);
CREATE INDEX IF NOT EXISTS idx_profiles_active ON public.profiles(is_active);

-- ----------------------------------------------------------------------------
-- 2. RESTAURANTS / FOOD CARTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(trim(name)) >= 2),
  business_type text NOT NULL DEFAULT 'restaurant'
    CHECK (business_type IN ('restaurant', 'food_cart', 'bakery', 'cafe')),
  description text,
  address text NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  phone text,
  is_open boolean NOT NULL DEFAULT true,
  default_closing_time time,
  verified boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON public.restaurants(owner_id);
CREATE INDEX IF NOT EXISTS idx_restaurants_open ON public.restaurants(is_open);
CREATE INDEX IF NOT EXISTS idx_restaurants_coords ON public.restaurants(latitude, longitude);

-- ----------------------------------------------------------------------------
-- 3. DELIVERY PARTNERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.delivery_partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  vehicle_type text NOT NULL DEFAULT 'bike'
    CHECK (vehicle_type IN ('bicycle', 'bike', 'scooter', 'car', 'on_foot')),
  vehicle_number text,
  is_available boolean NOT NULL DEFAULT false,
  current_latitude double precision CHECK (current_latitude IS NULL OR current_latitude BETWEEN -90 AND 90),
  current_longitude double precision CHECK (current_longitude IS NULL OR current_longitude BETWEEN -180 AND 180),
  last_location_at timestamptz,
  active_order_id uuid,
  completed_deliveries integer NOT NULL DEFAULT 0 CHECK (completed_deliveries >= 0),
  rejected_assignments integer NOT NULL DEFAULT 0 CHECK (rejected_assignments >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_delivery_partners_user ON public.delivery_partners(user_id);
CREATE INDEX IF NOT EXISTS idx_delivery_partners_avail
  ON public.delivery_partners(is_available)
  WHERE active_order_id IS NULL;

-- ----------------------------------------------------------------------------
-- 4. FOOD ITEMS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.food_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(trim(name)) >= 2),
  description text,
  category text NOT NULL DEFAULT 'meals',
  dietary_tag text NOT NULL DEFAULT 'veg'
    CHECK (dietary_tag IN ('veg', 'vegan', 'non_veg', 'egg')),
  image_path text,
  image_url text,
  original_price numeric(10,2) NOT NULL CHECK (original_price > 0),
  base_discounted_price numeric(10,2) NOT NULL
    CHECK (base_discounted_price > 0 AND base_discounted_price <= original_price),
  total_quantity integer NOT NULL CHECK (total_quantity >= 0),
  available_quantity integer NOT NULL CHECK (available_quantity >= 0),
  reserved_quantity integer NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
  is_available boolean NOT NULL DEFAULT true,
  manually_disabled boolean NOT NULL DEFAULT false,
  available_from timestamptz NOT NULL DEFAULT now(),
  closing_time timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_food_closing_after_start CHECK (closing_time > available_from)
);

CREATE INDEX IF NOT EXISTS idx_food_items_restaurant ON public.food_items(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_food_items_active
  ON public.food_items(is_available, closing_time, available_quantity)
  WHERE is_available = true AND available_quantity > 0;

-- ----------------------------------------------------------------------------
-- 5. ORDERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_code text NOT NULL UNIQUE,
  pickup_code text NOT NULL,
  delivery_code text NOT NULL DEFAULT lpad(((floor(random() * 900000) + 100000)::integer)::text, 6, '0'),
  customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE RESTRICT,
  delivery_partner_id uuid REFERENCES public.delivery_partners(id) ON DELETE SET NULL,
  fulfillment_type text NOT NULL DEFAULT 'delivery'
    CHECK (fulfillment_type IN ('delivery', 'pickup')),
  payment_method text NOT NULL DEFAULT 'online'
    CHECK (payment_method IN ('online', 'cod')),
  status text NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN (
      'pending_payment',
      'confirmed',
      'preparing',
      'ready_for_pickup',
      'assigned',
      'picked_up',
      'out_for_delivery',
      'delivered',
      'completed',
      'cancelled',
      'no_show',
      'expired'
    )),
  total_items integer NOT NULL CHECK (total_items >= 1 AND total_items <= 2),
  subtotal_amount numeric(10,2) NOT NULL CHECK (subtotal_amount >= 0),
  delivery_fee numeric(10,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total_amount numeric(10,2) NOT NULL CHECK (total_amount >= 0),
  delivery_address text,
  delivery_latitude double precision,
  delivery_longitude double precision,
  customer_notes text,
  cancellation_reason text,
  cancelled_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reserved_until timestamptz,
  confirmed_at timestamptz,
  picked_up_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON public.orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON public.orders(restaurant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_partner ON public.orders(delivery_partner_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_status ON public.orders(status);

-- Add FK from delivery_partners.active_order_id -> orders.id now that orders exists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_delivery_partners_active_order'
  ) THEN
    ALTER TABLE public.delivery_partners
      ADD CONSTRAINT fk_delivery_partners_active_order
      FOREIGN KEY (active_order_id) REFERENCES public.orders(id) ON DELETE SET NULL;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. ORDER ITEMS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  food_item_id uuid REFERENCES public.food_items(id) ON DELETE SET NULL,
  food_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 1 AND quantity <= 2),
  original_unit_price numeric(10,2) NOT NULL CHECK (original_unit_price > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price > 0),
  line_total numeric(10,2) NOT NULL CHECK (line_total > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_items_order ON public.order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_food ON public.order_items(food_item_id);

-- ----------------------------------------------------------------------------
-- 7. RESERVATIONS (Atomic Inventory Hold)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  food_item_id uuid NOT NULL REFERENCES public.food_items(id) ON DELETE CASCADE,
  quantity integer NOT NULL CHECK (quantity >= 1 AND quantity <= 2),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'confirmed', 'released', 'expired')),
  expires_at timestamptz NOT NULL,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reservations_order ON public.reservations(order_id);
CREATE INDEX IF NOT EXISTS idx_reservations_active_exp
  ON public.reservations(expires_at)
  WHERE status = 'active';

-- ----------------------------------------------------------------------------
-- 8. PAYMENTS (Server-Verified Payment Records)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'cod')),
  provider_order_id text,
  provider_payment_id text UNIQUE,
  provider_signature text,
  amount numeric(10,2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'INR',
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'cod_pending', 'verified', 'failed', 'refunded')),
  verified_at timestamptz,
  raw_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payments_customer ON public.payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_status ON public.payments(status);

-- ----------------------------------------------------------------------------
-- 9. DELIVERY ASSIGNMENTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.delivery_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  partner_id uuid NOT NULL REFERENCES public.delivery_partners(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered', 'accepted', 'rejected', 'picked_up', 'delivered', 'cancelled')),
  distance_km numeric(8,2),
  offered_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Guarantees at most ONE active/offered/confirmed assignment per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_assignments_one_active_per_order
  ON public.delivery_assignments(order_id)
  WHERE status IN ('offered', 'accepted', 'picked_up');

-- Guarantees at most ONE accepted/in-progress delivery per partner
CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_assignments_one_active_per_partner
  ON public.delivery_assignments(partner_id)
  WHERE status IN ('accepted', 'picked_up');

CREATE INDEX IF NOT EXISTS idx_delivery_assignments_partner
  ON public.delivery_assignments(partner_id, status);

-- ----------------------------------------------------------------------------
-- 10. USER RESTRICTIONS & MISUSE REPORTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reported_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  reason text NOT NULL,
  restriction_type text NOT NULL DEFAULT 'warning'
    CHECK (restriction_type IN ('warning', 'temp_purchase_ban', 'account_suspended')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'active', 'resolved', 'dismissed')),
  restricted_until timestamptz,
  resolved_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  admin_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_restrictions_user ON public.user_restrictions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_user_restrictions_status ON public.user_restrictions(status, created_at DESC);

-- ----------------------------------------------------------------------------
-- COMMON TRIGGERS (updated_at & profile column protection)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_restaurants_updated_at ON public.restaurants;
CREATE TRIGGER trg_restaurants_updated_at
  BEFORE UPDATE ON public.restaurants
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_delivery_partners_updated_at ON public.delivery_partners;
CREATE TRIGGER trg_delivery_partners_updated_at
  BEFORE UPDATE ON public.delivery_partners
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_food_items_updated_at ON public.food_items;
CREATE TRIGGER trg_food_items_updated_at
  BEFORE UPDATE ON public.food_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_orders_updated_at ON public.orders;
CREATE TRIGGER trg_orders_updated_at
  BEFORE UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_payments_updated_at ON public.payments;
CREATE TRIGGER trg_payments_updated_at
  BEFORE UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_delivery_assignments_updated_at ON public.delivery_assignments;
CREATE TRIGGER trg_delivery_assignments_updated_at
  BEFORE UPDATE ON public.delivery_assignments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_user_restrictions_updated_at ON public.user_restrictions;
CREATE TRIGGER trg_user_restrictions_updated_at
  BEFORE UPDATE ON public.user_restrictions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Prevent non-admin users from escalating their role or clearing misuse counters
CREATE OR REPLACE FUNCTION public.protect_profile_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  -- Trusted callers: SECURITY DEFINER RPCs, service_role, auth triggers, SQL admin
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF NOT public.is_admin() THEN
    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.is_active IS DISTINCT FROM OLD.is_active
       OR NEW.no_show_count IS DISTINCT FROM OLD.no_show_count
       OR NEW.cancellation_count IS DISTINCT FROM OLD.cancellation_count
       OR NEW.misuse_reports_count IS DISTINCT FROM OLD.misuse_reports_count THEN
      RAISE EXCEPTION 'Only administrators can modify role, account status, or misuse counters.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_columns ON public.profiles;
CREATE TRIGGER trg_protect_profile_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_privileged_columns();

-- Prevent direct client tampering with reserved_quantity on food_items
CREATE OR REPLACE FUNCTION public.protect_food_item_reserved_quantity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF NEW.reserved_quantity IS DISTINCT FROM OLD.reserved_quantity THEN
    RAISE EXCEPTION 'reserved_quantity is managed atomically by reservation functions.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_food_reserved_qty ON public.food_items;
CREATE TRIGGER trg_protect_food_reserved_qty
  BEFORE UPDATE ON public.food_items
  FOR EACH ROW EXECUTE FUNCTION public.protect_food_item_reserved_quantity();

-- Prevent delivery partners from directly altering active_order_id or delivery counters
CREATE OR REPLACE FUNCTION public.protect_delivery_partner_counters()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF NOT public.is_admin() THEN
    IF NEW.active_order_id IS DISTINCT FROM OLD.active_order_id
       OR NEW.completed_deliveries IS DISTINCT FROM OLD.completed_deliveries
       OR NEW.rejected_assignments IS DISTINCT FROM OLD.rejected_assignments THEN
      RAISE EXCEPTION 'Delivery assignment counters and active_order_id can only be updated by workflow functions.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_delivery_partner_counters ON public.delivery_partners;
CREATE TRIGGER trg_protect_delivery_partner_counters
  BEFORE UPDATE ON public.delivery_partners
  FOR EACH ROW EXECUTE FUNCTION public.protect_delivery_partner_counters();

-- Prevent restaurant owners from self-verifying or reassigning ownership
CREATE OR REPLACE FUNCTION public.protect_restaurant_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF NOT public.is_admin() THEN
    IF NEW.verified IS DISTINCT FROM OLD.verified
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION 'Only administrators can modify restaurant verification or ownership.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_restaurant_columns ON public.restaurants;
CREATE TRIGGER trg_protect_restaurant_columns
  BEFORE UPDATE ON public.restaurants
  FOR EACH ROW EXECUTE FUNCTION public.protect_restaurant_privileged_columns();

-- Sync food availability automatically when inventory hits 0, closing_time passes, or manually disabled
CREATE OR REPLACE FUNCTION public.sync_food_item_availability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.manually_disabled THEN
    NEW.is_available := false;
  END IF;
  IF NEW.available_quantity = 0 AND NEW.reserved_quantity = 0 THEN
    NEW.is_available := false;
  END IF;
  IF NEW.closing_time <= now() THEN
    NEW.is_available := false;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_food_item_availability ON public.food_items;
CREATE TRIGGER trg_sync_food_item_availability
  BEFORE INSERT OR UPDATE ON public.food_items
  FOR EACH ROW EXECUTE FUNCTION public.sync_food_item_availability();

-- ----------------------------------------------------------------------------
-- STORAGE BUCKET SETUP (food-images)
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'food-images',
  'food-images',
  true,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ----------------------------------------------------------------------------
-- REALTIME PUBLICATION (orders, food_items, delivery_assignments)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.food_items;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.orders;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.delivery_assignments;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;
