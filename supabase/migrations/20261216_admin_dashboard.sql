-- ============================================================================
-- ZEWA Complete Admin Dashboard & Audit Log Migration
-- Additive and idempotent: safe to run on existing live database without
-- dropping tables or losing existing Customer, Restaurant, or Delivery data.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. SCHEMA ADDITIONS (Profiles, Restaurants, Delivery Partners, Food Items)
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_super_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspended_until timestamptz,
  ADD COLUMN IF NOT EXISTS suspension_reason text,
  ADD COLUMN IF NOT EXISTS suspended_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz;

ALTER TABLE public.restaurants
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS min_selling_price numeric(10,2);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_restaurants_approval_status') THEN
    ALTER TABLE public.restaurants
      ADD CONSTRAINT chk_restaurants_approval_status
      CHECK (approval_status IN ('pending', 'approved', 'rejected', 'suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_restaurants_min_selling_price') THEN
    ALTER TABLE public.restaurants
      ADD CONSTRAINT chk_restaurants_min_selling_price
      CHECK (min_selling_price IS NULL OR min_selling_price > 0);
  END IF;
END $$;

-- Preserve all existing active restaurants as approved
UPDATE public.restaurants
SET approval_status = CASE WHEN verified THEN 'approved' ELSE 'pending' END
WHERE approval_status = 'pending' AND verified = true;

ALTER TABLE public.delivery_partners
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_until timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_delivery_partners_approval_status') THEN
    ALTER TABLE public.delivery_partners
      ADD CONSTRAINT chk_delivery_partners_approval_status
      CHECK (approval_status IN ('pending', 'approved', 'rejected', 'suspended'));
  END IF;
END $$;

-- Preserve existing delivery partners so current delivery workflows continue seamlessly
UPDATE public.delivery_partners
SET approval_status = 'approved'
WHERE approval_status = 'pending';

ALTER TABLE public.food_items
  ADD COLUMN IF NOT EXISTS min_selling_price numeric(10,2),
  ADD COLUMN IF NOT EXISTS removed_by_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS admin_removal_reason text,
  ADD COLUMN IF NOT EXISTS removed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS removed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_food_items_min_selling_price') THEN
    ALTER TABLE public.food_items
      ADD CONSTRAINT chk_food_items_min_selling_price
      CHECK (min_selling_price IS NULL OR min_selling_price > 0);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. GLOBAL DISCOUNT SETTINGS TABLE (Versioned with effective dates)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.discount_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  starting_extra_discount_pct numeric(5,2) NOT NULL DEFAULT 0.00
    CHECK (starting_extra_discount_pct >= 0 AND starting_extra_discount_pct <= 70),
  discount_after_2h_pct numeric(5,2) NOT NULL DEFAULT 5.00
    CHECK (discount_after_2h_pct >= 0 AND discount_after_2h_pct <= 80),
  discount_after_1h_pct numeric(5,2) NOT NULL DEFAULT 10.00
    CHECK (discount_after_1h_pct >= 0 AND discount_after_1h_pct <= 80),
  discount_after_30m_pct numeric(5,2) NOT NULL DEFAULT 20.00
    CHECK (discount_after_30m_pct >= 0 AND discount_after_30m_pct <= 85),
  discount_after_15m_pct numeric(5,2) NOT NULL DEFAULT 30.00
    CHECK (discount_after_15m_pct >= 0 AND discount_after_15m_pct <= 90),
  max_discount_pct numeric(5,2) NOT NULL DEFAULT 45.00
    CHECK (max_discount_pct >= 0 AND max_discount_pct <= 90),
  min_selling_price numeric(10,2) NOT NULL DEFAULT 1.00
    CHECK (min_selling_price >= 1.00),
  effective_from timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_discount_settings_active
  ON public.discount_settings(is_active, effective_from DESC, created_at DESC);

INSERT INTO public.discount_settings (
  starting_extra_discount_pct, discount_after_2h_pct, discount_after_1h_pct,
  discount_after_30m_pct, discount_after_15m_pct, max_discount_pct,
  min_selling_price, notes, is_active
)
SELECT 0.00, 5.00, 10.00, 20.00, 30.00, 45.00, 1.00, 'Default ZEWA clearance discount schedule', true
WHERE NOT EXISTS (SELECT 1 FROM public.discount_settings);

-- ----------------------------------------------------------------------------
-- 3. IMMUTABLE ADMIN AUDIT LOG TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  previous_values jsonb,
  new_values jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON public.admin_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_admin ON public.admin_audit_logs(admin_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_entity ON public.admin_audit_logs(entity_type, entity_id);

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Admin audit log records are immutable and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_immutable_admin_audit_logs ON public.admin_audit_logs;
CREATE TRIGGER trg_immutable_admin_audit_logs
  BEFORE UPDATE OR DELETE ON public.admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- ----------------------------------------------------------------------------
-- 4. RLS & PERMISSIONS FOR NEW TABLES & SUPER ADMIN HELPER
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role = 'admin'
      AND is_active = true
      AND is_super_admin = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_super_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated, service_role;

ALTER TABLE public.discount_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.discount_settings FROM PUBLIC, anon;
GRANT SELECT ON public.discount_settings TO authenticated;
GRANT ALL ON public.discount_settings TO service_role;

REVOKE ALL ON public.admin_audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.admin_audit_logs TO authenticated;
GRANT SELECT, INSERT ON public.admin_audit_logs TO service_role;

DROP POLICY IF EXISTS "discount_settings_select_authenticated" ON public.discount_settings;
CREATE POLICY "discount_settings_select_authenticated" ON public.discount_settings
FOR SELECT TO authenticated
USING (true);

DROP POLICY IF EXISTS "admin_audit_logs_select_admin" ON public.admin_audit_logs;
CREATE POLICY "admin_audit_logs_select_admin" ON public.admin_audit_logs
FOR SELECT TO authenticated
USING (public.is_admin());

-- Internal audit logger (not directly callable from client roles)
CREATE OR REPLACE FUNCTION public.log_admin_action(
  p_admin_id uuid,
  p_action text,
  p_entity_type text,
  p_entity_id text,
  p_previous_values jsonb DEFAULT NULL,
  p_new_values jsonb DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.admin_audit_logs (
    admin_id, action, entity_type, entity_id, previous_values, new_values, reason
  )
  VALUES (
    p_admin_id, p_action, p_entity_type, p_entity_id,
    p_previous_values, p_new_values, nullif(trim(coalesce(p_reason, '')), '')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.log_admin_action(uuid, text, text, text, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_admin_action(uuid, text, text, text, jsonb, jsonb, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. HARDENED COLUMN TRIGGERS & NEW REGISTRATION DEFAULTS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_profile_privileged_columns()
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
    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.is_active IS DISTINCT FROM OLD.is_active
       OR NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin
       OR NEW.suspended_until IS DISTINCT FROM OLD.suspended_until
       OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
       OR NEW.suspended_by IS DISTINCT FROM OLD.suspended_by
       OR NEW.no_show_count IS DISTINCT FROM OLD.no_show_count
       OR NEW.cancellation_count IS DISTINCT FROM OLD.cancellation_count
       OR NEW.misuse_reports_count IS DISTINCT FROM OLD.misuse_reports_count THEN
      RAISE EXCEPTION 'Only administrators can modify role, account status, or misuse counters.';
    END IF;
  ELSIF NOT public.is_super_admin() THEN
    -- Ordinary admins cannot promote/demote admins or grant super admin
    IF NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin
       OR (NEW.role IS DISTINCT FROM OLD.role AND (NEW.role = 'admin' OR OLD.role = 'admin')) THEN
      RAISE EXCEPTION 'Only a super administrator or SQL database operation can modify administrator roles.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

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
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
       OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
      RAISE EXCEPTION 'Only administrators can modify restaurant approval or ownership.';
    END IF;
    IF NEW.is_open = true AND OLD.approval_status <> 'approved' THEN
      RAISE EXCEPTION 'Kitchen cannot open until registration is approved by an administrator.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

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
       OR NEW.rejected_assignments IS DISTINCT FROM OLD.rejected_assignments
       OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       OR NEW.suspended_until IS DISTINCT FROM OLD.suspended_until THEN
      RAISE EXCEPTION 'Protected delivery partner approval and counter columns can only be updated by workflow/admin functions.';
    END IF;
    IF NEW.is_available = true AND OLD.approval_status <> 'approved' THEN
      RAISE EXCEPTION 'Delivery account must be approved by an administrator before going online.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_food_item_admin_columns()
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
    IF NEW.removed_by_admin IS DISTINCT FROM OLD.removed_by_admin
       OR NEW.admin_removal_reason IS DISTINCT FROM OLD.admin_removal_reason
       OR NEW.removed_by IS DISTINCT FROM OLD.removed_by
       OR NEW.removed_at IS DISTINCT FROM OLD.removed_at THEN
      RAISE EXCEPTION 'Only administrators can modify listing moderation removal state.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_food_admin_columns ON public.food_items;
CREATE TRIGGER trg_protect_food_admin_columns
  BEFORE UPDATE ON public.food_items
  FOR EACH ROW EXECUTE FUNCTION public.protect_food_item_admin_columns();

CREATE OR REPLACE FUNCTION public.sync_food_item_availability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.manually_disabled OR NEW.removed_by_admin THEN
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

-- New restaurant and delivery signups require admin approval
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_requested_role text;
  v_safe_role text;
  v_full_name text;
  v_phone text;
BEGIN
  v_requested_role := lower(coalesce(NEW.raw_user_meta_data->>'role', 'customer'));
  -- Never allow self-registration as admin
  IF v_requested_role IN ('restaurant', 'customer', 'delivery') THEN
    v_safe_role := v_requested_role;
  ELSE
    v_safe_role := 'customer';
  END IF;

  v_full_name := coalesce(nullif(trim(NEW.raw_user_meta_data->>'full_name'), ''), split_part(NEW.email, '@', 1));
  v_phone := nullif(trim(NEW.raw_user_meta_data->>'phone'), '');

  INSERT INTO public.profiles (id, email, full_name, phone, role)
  VALUES (NEW.id, NEW.email, v_full_name, v_phone, v_safe_role)
  ON CONFLICT (id) DO NOTHING;

  IF v_safe_role = 'delivery' THEN
    INSERT INTO public.delivery_partners (user_id, vehicle_type, vehicle_number, is_available, approval_status)
    VALUES (
      NEW.id,
      CASE
        WHEN (NEW.raw_user_meta_data->>'vehicle_type') IN ('bicycle', 'bike', 'scooter', 'car', 'on_foot')
        THEN NEW.raw_user_meta_data->>'vehicle_type'
        ELSE 'bike'
      END,
      nullif(trim(NEW.raw_user_meta_data->>'vehicle_number'), ''),
      false,
      'pending'
    )
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  IF v_safe_role = 'restaurant'
     AND nullif(trim(NEW.raw_user_meta_data->>'restaurant_name'), '') IS NOT NULL
     AND nullif(trim(NEW.raw_user_meta_data->>'restaurant_address'), '') IS NOT NULL THEN
    INSERT INTO public.restaurants (
      owner_id, name, business_type, address, latitude, longitude, phone, verified, approval_status, is_open
    )
    VALUES (
      NEW.id,
      trim(NEW.raw_user_meta_data->>'restaurant_name'),
      CASE
        WHEN (NEW.raw_user_meta_data->>'business_type') IN ('restaurant', 'food_cart', 'bakery', 'cafe')
        THEN NEW.raw_user_meta_data->>'business_type'
        ELSE 'restaurant'
      END,
      trim(NEW.raw_user_meta_data->>'restaurant_address'),
      coalesce((NEW.raw_user_meta_data->>'latitude')::double precision, 0),
      coalesce((NEW.raw_user_meta_data->>'longitude')::double precision, 0),
      v_phone,
      false,
      'pending',
      false
    )
    ON CONFLICT (owner_id) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. GLOBAL DISCOUNT ENGINE + RESPECTING RESTAURANT MINIMUM PRICE
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calculate_dynamic_price(
  p_original_price numeric,
  p_base_discounted_price numeric,
  p_available_quantity integer,
  p_total_quantity integer,
  p_closing_time timestamptz,
  p_min_selling_price numeric DEFAULT NULL
)
RETURNS numeric
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_cfg public.discount_settings%ROWTYPE;
  v_minutes_left double precision;
  v_surplus_ratio double precision;
  v_time_extra_pct numeric := 0;
  v_qty_extra_pct numeric := 0;
  v_combined_extra_pct numeric := 0;
  v_max_extra_pct numeric := 0.45;
  v_global_min_price numeric := 1.00;
  v_max_discount_floor numeric := 1.00;
  v_floor_price numeric;
  v_dynamic_price numeric;
BEGIN
  IF p_closing_time <= now() THEN
    RETURN p_base_discounted_price;
  END IF;

  SELECT * INTO v_cfg
  FROM public.discount_settings
  WHERE is_active = true AND effective_from <= now()
  ORDER BY effective_from DESC, created_at DESC
  LIMIT 1;

  v_minutes_left := extract(epoch FROM (p_closing_time - now())) / 60.0;
  v_surplus_ratio := CASE
    WHEN coalesce(p_total_quantity, 0) <= 0 THEN 0
    ELSE least(1.0, greatest(0.0, p_available_quantity::double precision / p_total_quantity::double precision))
  END;

  IF FOUND THEN
    v_time_extra_pct := coalesce(v_cfg.starting_extra_discount_pct, 0) / 100.0;
    IF v_minutes_left <= 15 THEN
      v_time_extra_pct := greatest(v_time_extra_pct, coalesce(v_cfg.discount_after_15m_pct, 30) / 100.0);
    ELSIF v_minutes_left <= 30 THEN
      v_time_extra_pct := greatest(v_time_extra_pct, coalesce(v_cfg.discount_after_30m_pct, 20) / 100.0);
    ELSIF v_minutes_left <= 60 THEN
      v_time_extra_pct := greatest(v_time_extra_pct, coalesce(v_cfg.discount_after_1h_pct, 10) / 100.0);
    ELSIF v_minutes_left <= 120 THEN
      v_time_extra_pct := greatest(v_time_extra_pct, coalesce(v_cfg.discount_after_2h_pct, 5) / 100.0);
    END IF;
    v_max_extra_pct := least(0.90, greatest(0.0, coalesce(v_cfg.max_discount_pct, 45) / 100.0));
    v_global_min_price := greatest(1.00, coalesce(v_cfg.min_selling_price, 1.00));
  ELSE
    IF v_minutes_left <= 15 THEN
      v_time_extra_pct := 0.30;
    ELSIF v_minutes_left <= 30 THEN
      v_time_extra_pct := 0.20;
    ELSIF v_minutes_left <= 60 THEN
      v_time_extra_pct := 0.10;
    ELSIF v_minutes_left <= 120 THEN
      v_time_extra_pct := 0.05;
    END IF;
  END IF;

  IF p_available_quantity >= 8 OR v_surplus_ratio >= 0.65 THEN
    v_qty_extra_pct := 0.10;
  ELSIF p_available_quantity >= 4 OR v_surplus_ratio >= 0.40 THEN
    v_qty_extra_pct := 0.05;
  END IF;

  IF v_minutes_left > 180 THEN
    v_qty_extra_pct := 0;
  END IF;

  v_combined_extra_pct := least(v_max_extra_pct, v_time_extra_pct + v_qty_extra_pct);
  v_max_discount_floor := greatest(v_global_min_price, round(p_original_price * (1.0 - v_max_extra_pct), 2));
  -- Never drop below restaurant/listing configured minimum selling price
  v_floor_price := least(
    p_base_discounted_price,
    greatest(v_max_discount_floor, coalesce(p_min_selling_price, 0))
  );
  v_dynamic_price := round(p_base_discounted_price * (1.0 - v_combined_extra_pct), 2);

  RETURN least(p_base_discounted_price, greatest(v_floor_price, v_dynamic_price));
END;
$$;

-- Keep 5-arg overload unambiguous by dropping 5-arg and relying on DEFAULT NULL 6-arg
DROP FUNCTION IF EXISTS public.calculate_dynamic_price(numeric, numeric, integer, integer, timestamptz);

-- Update get_available_food, reserve_food_for_order, expire_stale, cancel_pending_reservation,
-- restore_order_inventory, and delivery partner assignment to respect removed_by_admin & approval_status
CREATE OR REPLACE FUNCTION public.expire_stale_listings_and_reservations()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expired_res_count integer := 0;
  v_expired_orders_count integer := 0;
  v_closed_items_count integer := 0;
  v_rec record;
BEGIN
  FOR v_rec IN
    SELECT r.id AS reservation_id, r.order_id, r.food_item_id, r.quantity
    FROM public.reservations r
    WHERE r.status = 'active' AND r.expires_at <= now()
    ORDER BY r.food_item_id, r.id
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.reservations
    SET status = 'expired', released_at = now()
    WHERE id = v_rec.reservation_id;

    UPDATE public.food_items
    SET
      available_quantity = available_quantity + v_rec.quantity,
      reserved_quantity = greatest(0, reserved_quantity - v_rec.quantity),
      is_available = CASE WHEN manually_disabled = false AND removed_by_admin = false AND closing_time > now() THEN true ELSE false END
    WHERE id = v_rec.food_item_id;

    v_expired_res_count := v_expired_res_count + 1;
  END LOOP;

  UPDATE public.orders o
  SET status = 'expired'
  WHERE o.status = 'pending_payment'
    AND o.reserved_until IS NOT NULL
    AND o.reserved_until <= now()
    AND NOT EXISTS (
      SELECT 1 FROM public.reservations r
      WHERE r.order_id = o.id AND r.status = 'active'
    );
  GET DIAGNOSTICS v_expired_orders_count = ROW_COUNT;

  UPDATE public.food_items
  SET is_available = false
  WHERE is_available = true AND closing_time <= now();
  GET DIAGNOSTICS v_closed_items_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'expired_reservations', v_expired_res_count,
    'expired_orders', v_expired_orders_count,
    'closed_items', v_closed_items_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_order_inventory(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_oi record;
BEGIN
  FOR v_oi IN
    SELECT oi.food_item_id, oi.quantity
    FROM public.order_items oi
    WHERE oi.order_id = p_order_id
      AND oi.food_item_id IS NOT NULL
    ORDER BY oi.food_item_id
  LOOP
    UPDATE public.food_items
    SET
      available_quantity = available_quantity + v_oi.quantity,
      is_available = CASE WHEN manually_disabled = false AND removed_by_admin = false AND closing_time > now() THEN true ELSE false END
    WHERE id = v_oi.food_item_id;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_pending_reservation(
  p_order_id uuid,
  p_reason text DEFAULT 'Cancelled before payment'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_res record;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_caller IS NOT NULL AND current_setting('role', true) <> 'service_role' THEN
    IF v_order.customer_id <> v_caller AND NOT public.is_admin() THEN
      RAISE EXCEPTION 'Not authorized to cancel this reservation.';
    END IF;
  END IF;

  IF v_order.status <> 'pending_payment' THEN
    RAISE EXCEPTION 'Only unpaid pending reservations can be released this way.';
  END IF;

  FOR v_res IN
    SELECT * FROM public.reservations
    WHERE order_id = p_order_id AND status = 'active'
    ORDER BY food_item_id
    FOR UPDATE
  LOOP
    UPDATE public.reservations
    SET status = 'released', released_at = now()
    WHERE id = v_res.id;

    UPDATE public.food_items
    SET
      available_quantity = available_quantity + v_res.quantity,
      reserved_quantity = greatest(0, reserved_quantity - v_res.quantity),
      is_available = CASE WHEN manually_disabled = false AND removed_by_admin = false AND closing_time > now() THEN true ELSE false END
    WHERE id = v_res.food_item_id;
  END LOOP;

  UPDATE public.orders
  SET
    status = 'cancelled',
    cancellation_reason = coalesce(nullif(trim(p_reason), ''), 'Cancelled before payment'),
    cancelled_by = coalesce(v_caller, v_order.customer_id)
  WHERE id = p_order_id;

  RETURN jsonb_build_object('cancelled', true, 'order_id', p_order_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_available_food(
  p_lat double precision DEFAULT NULL,
  p_lon double precision DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_category text DEFAULT NULL,
  p_dietary text DEFAULT NULL,
  p_max_distance_km double precision DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  restaurant_id uuid,
  restaurant_name text,
  business_type text,
  restaurant_address text,
  restaurant_lat double precision,
  restaurant_lon double precision,
  distance_km numeric,
  name text,
  description text,
  category text,
  dietary_tag text,
  image_path text,
  image_url text,
  original_price numeric,
  base_discounted_price numeric,
  dynamic_price numeric,
  discount_percent integer,
  available_quantity integer,
  total_quantity integer,
  closing_time timestamptz,
  minutes_left integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.expire_stale_listings_and_reservations();

  RETURN QUERY
  SELECT
    fi.id,
    r.id AS restaurant_id,
    r.name AS restaurant_name,
    r.business_type,
    r.address AS restaurant_address,
    r.latitude AS restaurant_lat,
    r.longitude AS restaurant_lon,
    public.haversine_km(p_lat, p_lon, r.latitude, r.longitude) AS distance_km,
    fi.name,
    fi.description,
    fi.category,
    fi.dietary_tag,
    fi.image_path,
    fi.image_url,
    fi.original_price,
    fi.base_discounted_price,
    dp.dyn_price AS dynamic_price,
    round(((fi.original_price - dp.dyn_price) / fi.original_price) * 100)::integer AS discount_percent,
    fi.available_quantity,
    fi.total_quantity,
    fi.closing_time,
    greatest(0, floor(extract(epoch FROM (fi.closing_time - now())) / 60.0)::integer) AS minutes_left
  FROM public.food_items fi
  JOIN public.restaurants r ON r.id = fi.restaurant_id
  CROSS JOIN LATERAL (
    SELECT public.calculate_dynamic_price(
      fi.original_price,
      fi.base_discounted_price,
      fi.available_quantity,
      fi.total_quantity,
      fi.closing_time,
      coalesce(fi.min_selling_price, r.min_selling_price)
    ) AS dyn_price
  ) dp
  WHERE fi.is_available = true
    AND fi.manually_disabled = false
    AND fi.removed_by_admin = false
    AND fi.available_quantity > 0
    AND fi.closing_time > now()
    AND r.is_open = true
    AND r.verified = true
    AND r.approval_status = 'approved'
    AND (
      p_search IS NULL OR trim(p_search) = '' OR
      fi.name ILIKE '%' || trim(p_search) || '%' OR
      coalesce(fi.description, '') ILIKE '%' || trim(p_search) || '%' OR
      r.name ILIKE '%' || trim(p_search) || '%'
    )
    AND (p_category IS NULL OR p_category = 'all' OR fi.category = p_category)
    AND (p_dietary IS NULL OR p_dietary = 'all' OR fi.dietary_tag = p_dietary)
    AND (
      p_max_distance_km IS NULL OR p_lat IS NULL OR p_lon IS NULL OR
      public.haversine_km(p_lat, p_lon, r.latitude, r.longitude) <= p_max_distance_km
    )
  ORDER BY
    CASE WHEN p_lat IS NOT NULL AND p_lon IS NOT NULL
      THEN public.haversine_km(p_lat, p_lon, r.latitude, r.longitude)
      ELSE 0
    END ASC,
    fi.closing_time ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_food_for_order(
  p_restaurant_id uuid,
  p_items jsonb,
  p_fulfillment_type text DEFAULT 'delivery',
  p_delivery_address text DEFAULT NULL,
  p_delivery_lat double precision DEFAULT NULL,
  p_delivery_lon double precision DEFAULT NULL,
  p_customer_notes text DEFAULT NULL,
  p_payment_method text DEFAULT 'online'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_customer_id uuid := auth.uid();
  v_role text;
  v_elig jsonb;
  v_total_qty integer := 0;
  v_subtotal numeric(10,2) := 0;
  v_delivery_fee numeric(10,2) := 0;
  v_total numeric(10,2) := 0;
  v_order_id uuid;
  v_order_code text;
  v_pickup_code text;
  v_delivery_code text;
  v_is_cod boolean := (lower(coalesce(p_payment_method, 'online')) = 'cod');
  v_expires_at timestamptz := CASE WHEN lower(coalesce(p_payment_method, 'online')) = 'cod' THEN NULL ELSE now() + interval '10 minutes' END;
  v_assigned_partner uuid := NULL;
  v_rest public.restaurants%ROWTYPE;
  v_item jsonb;
  v_food public.food_items%ROWTYPE;
  v_unit_price numeric(10,2);
  v_line_total numeric(10,2);
  v_qty integer;
  v_food_id uuid;
  v_seen_food_ids uuid[] := ARRAY[]::uuid[];
  v_existing_pending uuid;
BEGIN
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF lower(coalesce(p_payment_method, 'online')) NOT IN ('online', 'cod') THEN
    RAISE EXCEPTION 'Invalid payment method. Choose online or cod.';
  END IF;

  SELECT role INTO v_role FROM public.profiles WHERE id = v_customer_id;
  IF v_role <> 'customer' THEN
    RAISE EXCEPTION 'Only customer accounts can place food orders.';
  END IF;

  PERFORM public.expire_stale_listings_and_reservations();

  v_elig := public.check_customer_purchase_eligibility(v_customer_id);
  IF NOT coalesce((v_elig->>'eligible')::boolean, false) THEN
    RAISE EXCEPTION '%', v_elig->>'reason';
  END IF;

  SELECT id INTO v_existing_pending
  FROM public.orders
  WHERE customer_id = v_customer_id
    AND status = 'pending_payment'
    AND reserved_until > now()
  LIMIT 1;

  IF v_existing_pending IS NOT NULL THEN
    RAISE EXCEPTION 'You already have an unpaid reservation awaiting payment. Please complete, switch to COD, or cancel it first.';
  END IF;

  IF p_fulfillment_type NOT IN ('delivery', 'pickup') THEN
    RAISE EXCEPTION 'Invalid fulfillment type.';
  END IF;

  IF p_fulfillment_type = 'delivery' AND nullif(trim(coalesce(p_delivery_address, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Delivery address is required for delivery orders.';
  END IF;

  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one food item must be selected.';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    IF (v_item->>'food_item_id') IS NULL OR trim(v_item->>'food_item_id') = '' THEN
      RAISE EXCEPTION 'Invalid food item selected.';
    END IF;
    v_food_id := (v_item->>'food_item_id')::uuid;
    IF v_food_id = ANY(v_seen_food_ids) THEN
      RAISE EXCEPTION 'Duplicate food items in request. Adjust quantity cleanly on the cart item instead.';
    END IF;
    v_seen_food_ids := array_append(v_seen_food_ids, v_food_id);

    v_qty := coalesce((v_item->>'quantity')::integer, 0);
    IF v_qty < 1 OR v_qty > 2 THEN
      RAISE EXCEPTION 'Each item quantity must be 1 or 2.';
    END IF;
    v_total_qty := v_total_qty + v_qty;
  END LOOP;

  IF v_total_qty < 1 OR v_total_qty > 2 THEN
    RAISE EXCEPTION 'Maximum 2 food items allowed per customer per order.';
  END IF;

  SELECT * INTO v_rest FROM public.restaurants WHERE id = p_restaurant_id FOR SHARE;
  IF NOT FOUND OR NOT v_rest.is_open OR NOT v_rest.verified OR v_rest.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'This restaurant or food cart is currently closed or pending verification.';
  END IF;

  v_delivery_fee := CASE WHEN p_fulfillment_type = 'delivery' THEN 25.00 ELSE 0.00 END;
  v_order_code := 'ZEWA-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_pickup_code := lpad(((floor(random() * 900000) + 100000)::integer)::text, 6, '0');
  v_delivery_code := lpad(((floor(random() * 900000) + 100000)::integer)::text, 6, '0');

  INSERT INTO public.orders (
    order_code, pickup_code, delivery_code, customer_id, restaurant_id, fulfillment_type, payment_method,
    status, total_items, subtotal_amount, delivery_fee, total_amount,
    delivery_address, delivery_latitude, delivery_longitude, customer_notes, reserved_until, confirmed_at
  )
  VALUES (
    v_order_code, v_pickup_code, v_delivery_code, v_customer_id, p_restaurant_id, p_fulfillment_type,
    CASE WHEN v_is_cod THEN 'cod' ELSE 'online' END,
    CASE WHEN v_is_cod THEN 'confirmed' ELSE 'pending_payment' END,
    v_total_qty, 0, v_delivery_fee, 0,
    nullif(trim(p_delivery_address), ''), p_delivery_lat, p_delivery_lon,
    nullif(trim(p_customer_notes), ''), v_expires_at,
    CASE WHEN v_is_cod THEN now() ELSE NULL END
  )
  RETURNING id INTO v_order_id;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(p_items) elem
    ORDER BY (elem->>'food_item_id')::uuid
  LOOP
    v_food_id := (v_item->>'food_item_id')::uuid;
    v_qty := (v_item->>'quantity')::integer;

    SELECT * INTO v_food FROM public.food_items WHERE id = v_food_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Food item no longer exists.';
    END IF;
    IF v_food.restaurant_id <> p_restaurant_id THEN
      RAISE EXCEPTION 'All items in one order must come from the same restaurant.';
    END IF;
    IF NOT v_food.is_available OR v_food.manually_disabled OR v_food.removed_by_admin OR v_food.closing_time <= now() THEN
      RAISE EXCEPTION '"%" is no longer available or has passed closing time.', v_food.name;
    END IF;
    IF v_food.available_quantity < v_qty THEN
      RAISE EXCEPTION 'Only % portion(s) of "%" left.', v_food.available_quantity, v_food.name;
    END IF;

    v_unit_price := public.calculate_dynamic_price(
      v_food.original_price,
      v_food.base_discounted_price,
      v_food.available_quantity,
      v_food.total_quantity,
      v_food.closing_time,
      coalesce(v_food.min_selling_price, v_rest.min_selling_price)
    );
    v_line_total := round(v_unit_price * v_qty, 2);
    v_subtotal := v_subtotal + v_line_total;

    UPDATE public.food_items
    SET
      available_quantity = available_quantity - v_qty,
      reserved_quantity = CASE WHEN v_is_cod THEN reserved_quantity ELSE reserved_quantity + v_qty END
    WHERE id = v_food_id;

    INSERT INTO public.order_items (
      order_id, food_item_id, food_name, quantity,
      original_unit_price, unit_price, line_total
    )
    VALUES (
      v_order_id, v_food_id, v_food.name, v_qty,
      v_food.original_price, v_unit_price, v_line_total
    );

    INSERT INTO public.reservations (
      order_id, customer_id, food_item_id, quantity, status, expires_at
    )
    VALUES (
      v_order_id, v_customer_id, v_food_id, v_qty,
      CASE WHEN v_is_cod THEN 'confirmed' ELSE 'active' END,
      coalesce(v_expires_at, now())
    );
  END LOOP;

  v_total := round(v_subtotal + v_delivery_fee, 2);

  UPDATE public.orders
  SET subtotal_amount = v_subtotal, total_amount = v_total
  WHERE id = v_order_id;

  IF v_is_cod THEN
    INSERT INTO public.payments (
      order_id, customer_id, provider, amount, currency, status
    )
    VALUES (
      v_order_id, v_customer_id, 'cod', v_total, 'INR', 'cod_pending'
    );

    IF p_fulfillment_type = 'delivery' THEN
      v_assigned_partner := public.assign_nearest_delivery_partner(v_order_id);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'order_id', v_order_id,
    'order_code', v_order_code,
    'pickup_code', CASE WHEN v_is_cod THEN v_pickup_code ELSE NULL END,
    'delivery_code', CASE WHEN v_is_cod THEN v_delivery_code ELSE NULL END,
    'payment_method', CASE WHEN v_is_cod THEN 'cod' ELSE 'online' END,
    'status', CASE WHEN v_is_cod THEN 'confirmed' ELSE 'pending_payment' END,
    'total_items', v_total_qty,
    'subtotal_amount', v_subtotal,
    'delivery_fee', v_delivery_fee,
    'total_amount', v_total,
    'reserved_until', v_expires_at,
    'assigned_partner_id', v_assigned_partner
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.assign_nearest_delivery_partner(p_order_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_rest public.restaurants%ROWTYPE;
  v_partner record;
  v_existing_active uuid;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.fulfillment_type <> 'delivery' THEN
    RETURN NULL;
  END IF;

  IF v_order.status NOT IN ('confirmed', 'assigned', 'preparing', 'ready_for_pickup') THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_existing_active
  FROM public.delivery_assignments
  WHERE order_id = p_order_id
    AND status IN ('offered', 'accepted', 'picked_up')
  LIMIT 1;

  IF v_existing_active IS NOT NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_rest FROM public.restaurants WHERE id = v_order.restaurant_id;

  SELECT
    dp.id AS partner_id,
    public.haversine_km(
      v_rest.latitude, v_rest.longitude,
      dp.current_latitude, dp.current_longitude
    ) AS dist_km
  INTO v_partner
  FROM public.delivery_partners dp
  JOIN public.profiles p ON p.id = dp.user_id
  WHERE dp.is_available = true
    AND dp.approval_status = 'approved'
    AND (dp.suspended_until IS NULL OR dp.suspended_until <= now())
    AND p.is_active = true
    AND dp.active_order_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.delivery_assignments da
      WHERE da.order_id = p_order_id
        AND da.partner_id = dp.id
        AND da.status IN ('rejected', 'offered', 'accepted', 'picked_up')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.delivery_assignments da2
      WHERE da2.partner_id = dp.id
        AND da2.status IN ('accepted', 'picked_up')
    )
  ORDER BY
    public.haversine_km(v_rest.latitude, v_rest.longitude, dp.current_latitude, dp.current_longitude) ASC NULLS LAST,
    dp.completed_deliveries ASC,
    dp.updated_at ASC
  LIMIT 1
  FOR UPDATE OF dp SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.delivery_assignments (order_id, partner_id, status, distance_km)
  VALUES (p_order_id, v_partner.partner_id, 'offered', v_partner.dist_km);

  RETURN v_partner.partner_id;
EXCEPTION
  WHEN unique_violation THEN
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_available_assignments_for_partner()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_partner public.delivery_partners%ROWTYPE;
  v_order_id uuid;
  v_count integer := 0;
BEGIN
  SELECT * INTO v_partner FROM public.delivery_partners WHERE user_id = v_caller;
  IF NOT FOUND
     OR NOT v_partner.is_available
     OR v_partner.approval_status <> 'approved'
     OR (v_partner.suspended_until IS NOT NULL AND v_partner.suspended_until > now())
     OR v_partner.active_order_id IS NOT NULL THEN
    RETURN 0;
  END IF;

  FOR v_order_id IN
    SELECT o.id
    FROM public.orders o
    WHERE o.fulfillment_type = 'delivery'
      AND o.status IN ('confirmed', 'assigned', 'preparing', 'ready_for_pickup')
      AND o.delivery_partner_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.delivery_assignments da
        WHERE da.order_id = o.id
          AND da.status IN ('offered', 'accepted', 'picked_up')
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.delivery_assignments da2
        WHERE da2.order_id = o.id
          AND da2.partner_id = v_partner.id
          AND da2.status = 'rejected'
      )
    ORDER BY o.created_at ASC
    LIMIT 20
  LOOP
    IF public.assign_nearest_delivery_partner(v_order_id) IS NOT NULL THEN
      v_count := v_count + 1;
      EXIT;
    END IF;
  END LOOP;

  RETURN v_count;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. ADMIN DASHBOARD RPCs (Authorized Server-Side + Immutable Audit Logging)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_dashboard_stats()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stats jsonb;
  v_sold integer;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT coalesce(sum(o.total_items), 0)::integer
  INTO v_sold
  FROM public.orders o
  WHERE o.status IN ('delivered', 'completed');

  SELECT jsonb_build_object(
    'total_users', (SELECT count(*) FROM public.profiles),
    'customers_count', (SELECT count(*) FROM public.profiles WHERE role = 'customer'),
    'restaurants_count', (SELECT count(*) FROM public.restaurants),
    'pending_restaurants_count', (SELECT count(*) FROM public.restaurants WHERE approval_status = 'pending'),
    'delivery_partners_count', (SELECT count(*) FROM public.delivery_partners),
    'pending_partners_count', (SELECT count(*) FROM public.delivery_partners WHERE approval_status = 'pending'),
    'online_partners_count', (SELECT count(*) FROM public.delivery_partners WHERE is_available = true AND approval_status = 'approved'),
    'active_food_items', (SELECT count(*) FROM public.food_items fi JOIN public.restaurants r ON r.id = fi.restaurant_id WHERE fi.is_available = true AND fi.manually_disabled = false AND fi.removed_by_admin = false AND fi.available_quantity > 0 AND fi.closing_time > now() AND r.approval_status = 'approved'),
    'active_orders', (SELECT count(*) FROM public.orders WHERE status IN ('pending_payment', 'confirmed', 'preparing', 'ready_for_pickup', 'assigned', 'picked_up', 'out_for_delivery')),
    'pending_orders', (SELECT count(*) FROM public.orders WHERE status IN ('pending_payment', 'confirmed', 'preparing', 'ready_for_pickup', 'assigned')),
    'completed_orders', (SELECT count(*) FROM public.orders WHERE status IN ('delivered', 'completed')),
    'cancelled_orders', (SELECT count(*) FROM public.orders WHERE status IN ('cancelled', 'no_show', 'expired')),
    'open_misuse_reports', (SELECT count(*) FROM public.user_restrictions WHERE status IN ('open', 'active')),
    'successful_payments_count', (SELECT count(*) FROM public.payments WHERE status = 'verified'),
    'verified_revenue', (SELECT coalesce(sum(amount), 0) FROM public.payments WHERE status = 'verified'),
    'portions_saved', v_sold,
    'estimated_waste_kg', round((v_sold * 0.40)::numeric, 2),
    'kg_per_portion_assumption', 0.40
  ) INTO v_stats;

  RETURN v_stats;
END;
$$;

-- Check temporary profile suspension in purchase eligibility too
CREATE OR REPLACE FUNCTION public.check_customer_purchase_eligibility(p_customer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_restriction public.user_restrictions%ROWTYPE;
BEGIN
  SELECT * INTO v_profile FROM public.profiles WHERE id = p_customer_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'Customer profile not found.');
  END IF;

  IF NOT v_profile.is_active THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'Account is currently suspended.');
  END IF;

  IF v_profile.suspended_until IS NOT NULL AND v_profile.suspended_until > now() THEN
    RETURN jsonb_build_object(
      'eligible', false,
      'reason', format(
        'Account temporarily suspended (%s) until %s',
        coalesce(v_profile.suspension_reason, 'Policy violation'),
        to_char(v_profile.suspended_until AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI UTC')
      ),
      'restricted_until', v_profile.suspended_until
    );
  END IF;

  SELECT * INTO v_restriction
  FROM public.user_restrictions
  WHERE user_id = p_customer_id
    AND status = 'active'
    AND restriction_type IN ('temp_purchase_ban', 'account_suspended')
    AND (restricted_until IS NULL OR restricted_until > now())
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'eligible', false,
      'reason', format(
        'Ordering restricted (%s): %s%s',
        v_restriction.restriction_type,
        v_restriction.reason,
        CASE WHEN v_restriction.restricted_until IS NOT NULL
          THEN ' until ' || to_char(v_restriction.restricted_until AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI UTC')
          ELSE ''
        END
      ),
      'restricted_until', v_restriction.restricted_until
    );
  END IF;

  RETURN jsonb_build_object('eligible', true, 'reason', null);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_user_status(
  p_user_id uuid,
  p_is_active boolean,
  p_hours integer DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_target public.profiles%ROWTYPE;
  v_until timestamptz;
  v_next_active boolean;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_target FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found.';
  END IF;

  IF v_target.id = v_caller AND NOT p_is_active THEN
    RAISE EXCEPTION 'You cannot suspend your own active admin account.';
  END IF;

  IF v_target.role = 'admin' AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Only a super administrator can modify another administrator account.';
  END IF;

  IF NOT p_is_active AND nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Please provide a reason for suspending this account.';
  END IF;

  v_until := CASE
    WHEN p_is_active THEN NULL
    WHEN p_hours IS NOT NULL AND p_hours > 0 THEN now() + make_interval(hours => p_hours)
    ELSE NULL
  END;
  -- Temporary suspensions allow login to view status/orders while blocking purchases & deliveries until v_until
  v_next_active := CASE
    WHEN p_is_active THEN true
    WHEN v_until IS NOT NULL THEN true
    ELSE false
  END;

  UPDATE public.profiles
  SET
    is_active = v_next_active,
    suspended_until = v_until,
    suspension_reason = CASE WHEN p_is_active THEN NULL ELSE trim(p_reason) END,
    suspended_by = CASE WHEN p_is_active THEN NULL ELSE v_caller END,
    suspended_at = CASE WHEN p_is_active THEN NULL ELSE now() END
  WHERE id = p_user_id;

  IF NOT p_is_active AND v_target.role = 'delivery' THEN
    UPDATE public.delivery_partners
    SET is_available = false, suspended_until = v_until
    WHERE user_id = p_user_id;
  ELSIF p_is_active AND v_target.role = 'delivery' THEN
    UPDATE public.delivery_partners
    SET suspended_until = NULL
    WHERE user_id = p_user_id;
  END IF;

  PERFORM public.log_admin_action(
    v_caller,
    CASE WHEN p_is_active THEN 'user_reactivated' WHEN v_until IS NOT NULL THEN 'user_temporarily_suspended' ELSE 'user_suspended' END,
    'profile',
    p_user_id::text,
    jsonb_build_object('is_active', v_target.is_active, 'suspended_until', v_target.suspended_until),
    jsonb_build_object('is_active', v_next_active, 'suspended_until', v_until),
    p_reason
  );

  RETURN jsonb_build_object('updated', true, 'user_id', p_user_id, 'is_active', v_next_active, 'suspended_until', v_until);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_review_restaurant(
  p_restaurant_id uuid,
  p_action text, -- 'approve' | 'reject' | 'suspend' | 'reactivate'
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_rest public.restaurants%ROWTYPE;
  v_next_status text;
  v_next_verified boolean;
  v_next_open boolean;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_rest FROM public.restaurants WHERE id = p_restaurant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Restaurant not found.';
  END IF;

  IF p_action IN ('approve', 'reactivate') THEN
    v_next_status := 'approved';
    v_next_verified := true;
    v_next_open := v_rest.is_open;
  ELSIF p_action = 'reject' THEN
    IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Please provide a rejection reason.';
    END IF;
    v_next_status := 'rejected';
    v_next_verified := false;
    v_next_open := false;
  ELSIF p_action = 'suspend' THEN
    IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Please provide a suspension reason.';
    END IF;
    v_next_status := 'suspended';
    v_next_verified := false;
    v_next_open := false;
  ELSE
    RAISE EXCEPTION 'Unsupported restaurant action: %', p_action;
  END IF;

  UPDATE public.restaurants
  SET
    approval_status = v_next_status,
    verified = v_next_verified,
    is_open = v_next_open,
    rejection_reason = CASE WHEN p_action IN ('approve', 'reactivate') THEN NULL ELSE trim(p_reason) END,
    reviewed_by = v_caller,
    reviewed_at = now()
  WHERE id = p_restaurant_id;

  PERFORM public.log_admin_action(
    v_caller,
    'restaurant_' || p_action,
    'restaurant',
    p_restaurant_id::text,
    jsonb_build_object('approval_status', v_rest.approval_status, 'verified', v_rest.verified, 'is_open', v_rest.is_open),
    jsonb_build_object('approval_status', v_next_status, 'verified', v_next_verified, 'is_open', v_next_open),
    p_reason
  );

  RETURN jsonb_build_object('updated', true, 'restaurant_id', p_restaurant_id, 'approval_status', v_next_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_review_delivery_partner(
  p_partner_id uuid,
  p_action text, -- 'approve' | 'reject' | 'suspend' | 'reactivate'
  p_hours integer DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_partner public.delivery_partners%ROWTYPE;
  v_next_status text;
  v_until timestamptz := NULL;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_partner FROM public.delivery_partners WHERE id = p_partner_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery partner not found.';
  END IF;

  IF p_action IN ('approve', 'reactivate') THEN
    v_next_status := 'approved';
    UPDATE public.profiles SET is_active = true, suspended_until = NULL, suspension_reason = NULL WHERE id = v_partner.user_id;
  ELSIF p_action = 'reject' THEN
    IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Please provide a rejection reason.';
    END IF;
    v_next_status := 'rejected';
  ELSIF p_action = 'suspend' THEN
    IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Please provide a suspension reason.';
    END IF;
    v_next_status := 'suspended';
    v_until := CASE WHEN p_hours IS NOT NULL AND p_hours > 0 THEN now() + make_interval(hours => p_hours) ELSE NULL END;
  ELSE
    RAISE EXCEPTION 'Unsupported delivery partner action: %', p_action;
  END IF;

  UPDATE public.delivery_partners
  SET
    approval_status = v_next_status,
    is_available = CASE WHEN v_next_status = 'approved' THEN is_available ELSE false END,
    rejection_reason = CASE WHEN v_next_status = 'approved' THEN NULL ELSE trim(p_reason) END,
    suspended_until = v_until,
    reviewed_by = v_caller,
    reviewed_at = now()
  WHERE id = p_partner_id;

  PERFORM public.log_admin_action(
    v_caller,
    'delivery_partner_' || p_action,
    'delivery_partner',
    p_partner_id::text,
    jsonb_build_object('approval_status', v_partner.approval_status, 'is_available', v_partner.is_available),
    jsonb_build_object('approval_status', v_next_status, 'suspended_until', v_until),
    p_reason
  );

  RETURN jsonb_build_object('updated', true, 'partner_id', p_partner_id, 'approval_status', v_next_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_remove_food_item(
  p_food_item_id uuid,
  p_reason text DEFAULT 'Removed by administrator for policy/quality review'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_food public.food_items%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Please specify a reason for removing this listing.';
  END IF;

  SELECT * INTO v_food FROM public.food_items WHERE id = p_food_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Food listing not found.';
  END IF;

  UPDATE public.food_items
  SET
    is_available = false,
    manually_disabled = true,
    removed_by_admin = true,
    admin_removal_reason = trim(p_reason),
    removed_by = v_caller,
    removed_at = now()
  WHERE id = p_food_item_id;

  PERFORM public.log_admin_action(
    v_caller,
    'food_listing_removed',
    'food_item',
    p_food_item_id::text,
    jsonb_build_object('is_available', v_food.is_available, 'removed_by_admin', v_food.removed_by_admin),
    jsonb_build_object('is_available', false, 'removed_by_admin', true),
    p_reason
  );

  RETURN jsonb_build_object('removed', true, 'food_item_id', p_food_item_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_restore_food_item(
  p_food_item_id uuid,
  p_reason text DEFAULT 'Restored by administrator'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_food public.food_items%ROWTYPE;
  v_next_avail boolean;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_food FROM public.food_items WHERE id = p_food_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Food listing not found.';
  END IF;

  v_next_avail := (NOT v_food.manually_disabled) AND v_food.available_quantity > 0 AND v_food.closing_time > now();

  UPDATE public.food_items
  SET
    removed_by_admin = false,
    admin_removal_reason = NULL,
    removed_by = NULL,
    removed_at = NULL,
    manually_disabled = false,
    is_available = (available_quantity > 0 AND closing_time > now())
  WHERE id = p_food_item_id;

  PERFORM public.log_admin_action(
    v_caller,
    'food_listing_restored',
    'food_item',
    p_food_item_id::text,
    jsonb_build_object('removed_by_admin', v_food.removed_by_admin),
    jsonb_build_object('removed_by_admin', false, 'is_available', (v_food.available_quantity > 0 AND v_food.closing_time > now())),
    p_reason
  );

  RETURN jsonb_build_object('restored', true, 'food_item_id', p_food_item_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_retry_delivery_assignment(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_partner_id uuid;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.fulfillment_type <> 'delivery' THEN
    RAISE EXCEPTION 'Only delivery orders can be assigned to a delivery partner.';
  END IF;

  IF v_order.status NOT IN ('confirmed', 'assigned', 'preparing', 'ready_for_pickup') THEN
    RAISE EXCEPTION 'Order cannot be re-assigned in status "%".', v_order.status;
  END IF;

  v_partner_id := public.assign_nearest_delivery_partner(p_order_id);

  PERFORM public.log_admin_action(
    v_caller,
    'delivery_assignment_retried',
    'order',
    p_order_id::text,
    jsonb_build_object('delivery_partner_id', v_order.delivery_partner_id),
    jsonb_build_object('offered_partner_id', v_partner_id),
    NULL
  );

  RETURN jsonb_build_object('assigned', v_partner_id IS NOT NULL, 'partner_id', v_partner_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_cancel_order(
  p_order_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Cancellation reason is required.';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.status = 'pending_payment' THEN
    PERFORM public.cancel_pending_reservation(p_order_id, trim(p_reason));
  ELSIF v_order.status IN ('confirmed', 'preparing', 'ready_for_pickup', 'assigned') THEN
    UPDATE public.orders
    SET
      status = 'cancelled',
      cancellation_reason = trim(p_reason),
      cancelled_by = v_caller
    WHERE id = p_order_id;

    PERFORM public.restore_order_inventory(p_order_id);

    UPDATE public.delivery_assignments
    SET status = 'cancelled', responded_at = now()
    WHERE order_id = p_order_id AND status IN ('offered', 'accepted');

    UPDATE public.delivery_partners
    SET active_order_id = NULL
    WHERE active_order_id = p_order_id;

    UPDATE public.payments
    SET status = 'failed'
    WHERE order_id = p_order_id AND provider = 'cod' AND status = 'cod_pending';
  ELSE
    RAISE EXCEPTION 'Cannot cancel order in status "%".', v_order.status;
  END IF;

  PERFORM public.log_admin_action(
    v_caller,
    'order_cancelled_by_admin',
    'order',
    p_order_id::text,
    jsonb_build_object('status', v_order.status),
    jsonb_build_object('status', 'cancelled'),
    p_reason
  );

  RETURN jsonb_build_object('cancelled', true, 'order_id', p_order_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_save_discount_settings(
  p_starting_pct numeric,
  p_2h_pct numeric,
  p_1h_pct numeric,
  p_30m_pct numeric,
  p_15m_pct numeric,
  p_max_pct numeric,
  p_min_price numeric,
  p_effective_from timestamptz DEFAULT now(),
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_prev public.discount_settings%ROWTYPE;
  v_new_id uuid;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_max_pct < p_starting_pct OR p_max_pct < p_15m_pct OR p_max_pct < p_30m_pct OR p_max_pct < p_1h_pct OR p_max_pct < p_2h_pct THEN
    RAISE EXCEPTION 'Maximum discount percentage must be greater than or equal to every tier percentage.';
  END IF;
  IF p_min_price < 1.00 THEN
    RAISE EXCEPTION 'Minimum allowed selling price must be at least ₹1.00.';
  END IF;

  SELECT * INTO v_prev
  FROM public.discount_settings
  WHERE is_active = true
  ORDER BY effective_from DESC, created_at DESC
  LIMIT 1;

  UPDATE public.discount_settings SET is_active = false WHERE is_active = true;

  INSERT INTO public.discount_settings (
    starting_extra_discount_pct,
    discount_after_2h_pct,
    discount_after_1h_pct,
    discount_after_30m_pct,
    discount_after_15m_pct,
    max_discount_pct,
    min_selling_price,
    effective_from,
    is_active,
    updated_by,
    notes
  )
  VALUES (
    p_starting_pct, p_2h_pct, p_1h_pct, p_30m_pct, p_15m_pct,
    p_max_pct, p_min_price, coalesce(p_effective_from, now()),
    true, v_caller, nullif(trim(coalesce(p_notes, '')), '')
  )
  RETURNING id INTO v_new_id;

  PERFORM public.log_admin_action(
    v_caller,
    'discount_settings_updated',
    'discount_settings',
    v_new_id::text,
    CASE WHEN v_prev.id IS NOT NULL THEN jsonb_build_object(
      'starting', v_prev.starting_extra_discount_pct,
      '2h', v_prev.discount_after_2h_pct,
      '1h', v_prev.discount_after_1h_pct,
      '30m', v_prev.discount_after_30m_pct,
      '15m', v_prev.discount_after_15m_pct,
      'max', v_prev.max_discount_pct,
      'min_price', v_prev.min_selling_price
    ) ELSE NULL END,
    jsonb_build_object(
      'starting', p_starting_pct,
      '2h', p_2h_pct,
      '1h', p_1h_pct,
      '30m', p_30m_pct,
      '15m', p_15m_pct,
      'max', p_max_pct,
      'min_price', p_min_price,
      'effective_from', coalesce(p_effective_from, now())
    ),
    p_notes
  );

  RETURN jsonb_build_object('saved', true, 'id', v_new_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_reports(
  p_start_date date DEFAULT NULL,
  p_end_date date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_start timestamptz := CASE WHEN p_start_date IS NOT NULL THEN p_start_date::timestamptz ELSE '-infinity'::timestamptz END;
  v_end timestamptz := CASE WHEN p_end_date IS NOT NULL THEN (p_end_date + 1)::timestamptz ELSE 'infinity'::timestamptz END;
  v_summary jsonb;
  v_rest_sales jsonb;
  v_popular_items jsonb;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  WITH filtered_orders AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.created_at >= v_start AND o.created_at < v_end
  ),
  completed_orders AS (
    SELECT * FROM filtered_orders WHERE status IN ('delivered', 'completed')
  )
  SELECT jsonb_build_object(
    'total_orders', (SELECT count(*) FROM filtered_orders),
    'completed_orders', (SELECT count(*) FROM completed_orders),
    'cancelled_orders', (SELECT count(*) FROM filtered_orders WHERE status IN ('cancelled', 'no_show', 'expired')),
    'total_portions_sold', (SELECT coalesce(sum(total_items), 0) FROM completed_orders),
    'total_successful_sales', (
      SELECT coalesce(sum(p.amount), 0)
      FROM public.payments p
      JOIN filtered_orders o ON o.id = p.order_id
      WHERE p.status = 'verified'
    ),
    'estimated_food_waste_kg', round((coalesce((SELECT sum(total_items) FROM completed_orders), 0) * 0.40)::numeric, 2),
    'kg_per_portion_assumption', 0.40
  ) INTO v_summary;

  SELECT coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_rest_sales
  FROM (
    SELECT
      r.id AS restaurant_id,
      r.name AS restaurant_name,
      count(o.id) FILTER (WHERE o.status IN ('delivered', 'completed')) AS completed_orders,
      count(o.id) FILTER (WHERE o.status IN ('cancelled', 'no_show', 'expired')) AS cancelled_orders,
      coalesce(sum(o.total_items) FILTER (WHERE o.status IN ('delivered', 'completed')), 0) AS portions_sold,
      coalesce(sum(p.amount) FILTER (WHERE p.status = 'verified'), 0) AS revenue
    FROM public.restaurants r
    LEFT JOIN public.orders o
      ON o.restaurant_id = r.id
      AND o.created_at >= v_start AND o.created_at < v_end
    LEFT JOIN public.payments p ON p.order_id = o.id
    GROUP BY r.id, r.name
    ORDER BY revenue DESC, portions_sold DESC, r.name ASC
  ) t;

  SELECT coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_popular_items
  FROM (
    SELECT
      oi.food_name,
      r.name AS restaurant_name,
      sum(oi.quantity) AS total_quantity_sold,
      sum(oi.line_total) AS total_sales_amount
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    JOIN public.restaurants r ON r.id = o.restaurant_id
    WHERE o.created_at >= v_start AND o.created_at < v_end
      AND o.status IN ('delivered', 'completed')
    GROUP BY oi.food_name, r.name
    ORDER BY total_quantity_sold DESC, total_sales_amount DESC
    LIMIT 15
  ) t;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'restaurant_sales', v_rest_sales,
    'popular_items', v_popular_items
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_grant_admin_role(
  p_target_user_id uuid,
  p_make_admin boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_target public.profiles%ROWTYPE;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Only a super administrator can grant or revoke admin access.';
  END IF;

  SELECT * INTO v_target FROM public.profiles WHERE id = p_target_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found.';
  END IF;
  IF v_target.is_super_admin THEN
    RAISE EXCEPTION 'Super administrator privileges cannot be altered from the UI.';
  END IF;

  UPDATE public.profiles
  SET role = CASE WHEN p_make_admin THEN 'admin' ELSE 'customer' END
  WHERE id = p_target_user_id;

  PERFORM public.log_admin_action(
    v_caller,
    CASE WHEN p_make_admin THEN 'admin_role_granted' ELSE 'admin_role_revoked' END,
    'profile',
    p_target_user_id::text,
    jsonb_build_object('role', v_target.role),
    jsonb_build_object('role', CASE WHEN p_make_admin THEN 'admin' ELSE 'customer' END),
    NULL
  );

  RETURN jsonb_build_object('updated', true, 'user_id', p_target_user_id, 'role', CASE WHEN p_make_admin THEN 'admin' ELSE 'customer' END);
END;
$$;

-- Log existing restriction actions too
CREATE OR REPLACE FUNCTION public.admin_manage_restriction(
  p_restriction_id uuid,
  p_action text,
  p_restriction_type text DEFAULT 'temp_purchase_ban',
  p_hours integer DEFAULT 24,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_rest public.user_restrictions%ROWTYPE;
  v_until timestamptz;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_rest FROM public.user_restrictions WHERE id = p_restriction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Restriction record not found.';
  END IF;

  IF p_action = 'enforce' THEN
    IF p_restriction_type NOT IN ('warning', 'temp_purchase_ban', 'account_suspended') THEN
      RAISE EXCEPTION 'Invalid restriction type.';
    END IF;
    v_until := CASE
      WHEN p_restriction_type = 'temp_purchase_ban' THEN now() + make_interval(hours => greatest(1, coalesce(p_hours, 24)))
      ELSE NULL
    END;

    UPDATE public.user_restrictions
    SET
      restriction_type = p_restriction_type,
      status = 'active',
      restricted_until = v_until,
      resolved_by = v_caller,
      admin_notes = coalesce(nullif(trim(p_notes), ''), admin_notes)
    WHERE id = p_restriction_id;

    IF p_restriction_type = 'account_suspended' THEN
      UPDATE public.profiles SET is_active = false WHERE id = v_rest.user_id;
    END IF;

  ELSIF p_action IN ('resolve', 'dismiss') THEN
    UPDATE public.user_restrictions
    SET
      status = CASE WHEN p_action = 'resolve' THEN 'resolved' ELSE 'dismissed' END,
      resolved_by = v_caller,
      admin_notes = coalesce(nullif(trim(p_notes), ''), admin_notes)
    WHERE id = p_restriction_id;

    IF NOT EXISTS (
      SELECT 1 FROM public.user_restrictions
      WHERE user_id = v_rest.user_id
        AND id <> p_restriction_id
        AND status = 'active'
        AND restriction_type = 'account_suspended'
    ) THEN
      UPDATE public.profiles SET is_active = true WHERE id = v_rest.user_id;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported admin action: %', p_action;
  END IF;

  PERFORM public.log_admin_action(
    v_caller,
    'restriction_' || p_action,
    'user_restriction',
    p_restriction_id::text,
    jsonb_build_object('status', v_rest.status, 'restriction_type', v_rest.restriction_type),
    jsonb_build_object('action', p_action, 'restriction_type', p_restriction_type, 'restricted_until', v_until),
    p_notes
  );

  RETURN jsonb_build_object('updated', true, 'restriction_id', p_restriction_id);
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. RPC EXECUTE PERMISSIONS
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.admin_set_user_status(uuid, boolean, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_user_status(uuid, boolean, integer, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_review_restaurant(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_review_restaurant(uuid, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_review_delivery_partner(uuid, text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_review_delivery_partner(uuid, text, integer, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_remove_food_item(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_remove_food_item(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_restore_food_item(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_restore_food_item(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_retry_delivery_assignment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_retry_delivery_assignment(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_cancel_order(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_cancel_order(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_save_discount_settings(numeric, numeric, numeric, numeric, numeric, numeric, numeric, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_save_discount_settings(numeric, numeric, numeric, numeric, numeric, numeric, numeric, timestamptz, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_get_reports(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_reports(date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_grant_admin_role(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_grant_admin_role(uuid, boolean) TO authenticated, service_role;
