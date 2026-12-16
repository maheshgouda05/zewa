-- ============================================================================
-- ZEWA Auto-Discount Automation Migration
-- Automatically reduces food selling price every N minutes (default: 30 min)
-- by X% of original price (default: 10%), configured from /admin/discounts.
-- Safe to run on live database without losing existing tables or data.
-- ============================================================================

ALTER TABLE public.discount_settings
  ADD COLUMN IF NOT EXISTS auto_discount_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS interval_minutes integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS step_reduction_pct numeric(5,2) NOT NULL DEFAULT 10.00;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_discount_interval_minutes') THEN
    ALTER TABLE public.discount_settings
      ADD CONSTRAINT chk_discount_interval_minutes
      CHECK (interval_minutes >= 1 AND interval_minutes <= 1440);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_discount_step_reduction_pct') THEN
    ALTER TABLE public.discount_settings
      ADD CONSTRAINT chk_discount_step_reduction_pct
      CHECK (step_reduction_pct >= 0 AND step_reduction_pct <= 50);
  END IF;
END $$;

UPDATE public.discount_settings
SET
  auto_discount_enabled = true,
  interval_minutes = 30,
  step_reduction_pct = 10.00,
  max_discount_pct = CASE WHEN max_discount_pct < 80 THEN 80.00 ELSE max_discount_pct END,
  notes = 'Auto-reduce by 10% of original price every 30 minutes'
WHERE is_active = true
  AND notes = 'Default ZEWA clearance discount schedule';

-- Drop old 6-arg overload to keep function resolution unambiguous
DROP FUNCTION IF EXISTS public.calculate_dynamic_price(numeric, numeric, integer, integer, timestamptz, numeric);
DROP FUNCTION IF EXISTS public.calculate_dynamic_price(numeric, numeric, integer, integer, timestamptz);

CREATE OR REPLACE FUNCTION public.calculate_dynamic_price(
  p_original_price numeric,
  p_base_discounted_price numeric,
  p_available_quantity integer,
  p_total_quantity integer,
  p_closing_time timestamptz,
  p_min_selling_price numeric DEFAULT NULL,
  p_available_from timestamptz DEFAULT now()
)
RETURNS numeric
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_cfg public.discount_settings%ROWTYPE;
  v_enabled boolean := true;
  v_interval_min integer := 30;
  v_step_pct numeric := 10.00;
  v_max_discount_pct numeric := 80.00;
  v_global_min_price numeric := 1.00;
  v_elapsed_minutes double precision;
  v_steps integer := 0;
  v_reduction numeric := 0;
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

  IF FOUND THEN
    v_enabled := coalesce(v_cfg.auto_discount_enabled, true);
    v_interval_min := greatest(1, coalesce(v_cfg.interval_minutes, 30));
    v_step_pct := greatest(0, coalesce(v_cfg.step_reduction_pct, 10.00));
    v_max_discount_pct := least(90.00, greatest(0.00, coalesce(v_cfg.max_discount_pct, 80.00)));
    v_global_min_price := greatest(1.00, coalesce(v_cfg.min_selling_price, 1.00));
  END IF;

  IF NOT v_enabled OR v_step_pct <= 0 THEN
    RETURN p_base_discounted_price;
  END IF;

  v_elapsed_minutes := greatest(0, extract(epoch FROM (now() - coalesce(p_available_from, now()))) / 60.0);
  v_steps := floor(v_elapsed_minutes / v_interval_min::double precision)::integer;

  IF v_steps <= 0 THEN
    RETURN p_base_discounted_price;
  END IF;

  v_reduction := round(p_original_price * (v_step_pct / 100.0) * v_steps, 2);
  v_floor_price := least(
    p_base_discounted_price,
    greatest(
      v_global_min_price,
      round(p_original_price * (1.0 - (v_max_discount_pct / 100.0)), 2),
      coalesce(p_min_selling_price, 0)
    )
  );
  v_dynamic_price := round(p_base_discounted_price - v_reduction, 2);

  RETURN least(p_base_discounted_price, greatest(v_floor_price, v_dynamic_price));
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
      coalesce(fi.min_selling_price, r.min_selling_price),
      fi.available_from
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

-- Update reserve_food_for_order to pass fi.available_from to calculate_dynamic_price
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
      coalesce(v_food.min_selling_price, v_rest.min_selling_price),
      v_food.available_from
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

CREATE OR REPLACE FUNCTION public.admin_save_auto_discount(
  p_enabled boolean,
  p_interval_minutes integer,
  p_step_pct numeric,
  p_max_discount_pct numeric,
  p_min_price numeric DEFAULT 1.00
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
  v_note text;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_interval_minutes < 1 OR p_interval_minutes > 1440 THEN
    RAISE EXCEPTION 'Interval must be between 1 and 1440 minutes.';
  END IF;
  IF p_step_pct < 0 OR p_step_pct > 50 THEN
    RAISE EXCEPTION 'Step reduction percentage must be between 0%% and 50%%.';
  END IF;
  IF p_max_discount_pct < p_step_pct OR p_max_discount_pct > 90 THEN
    RAISE EXCEPTION 'Maximum total discount must be between step percentage and 90%%.';
  END IF;
  IF p_min_price < 1.00 THEN
    RAISE EXCEPTION 'Minimum selling price must be at least ₹1.00.';
  END IF;

  SELECT * INTO v_prev
  FROM public.discount_settings
  WHERE is_active = true
  ORDER BY effective_from DESC, created_at DESC
  LIMIT 1;

  UPDATE public.discount_settings SET is_active = false WHERE is_active = true;

  v_note := CASE
    WHEN p_enabled THEN format('Auto-reduce by %s%% of original price every %s min (max %s%% off)', p_step_pct, p_interval_minutes, p_max_discount_pct)
    ELSE 'Auto-discount paused'
  END;

  INSERT INTO public.discount_settings (
    auto_discount_enabled,
    interval_minutes,
    step_reduction_pct,
    max_discount_pct,
    min_selling_price,
    effective_from,
    is_active,
    updated_by,
    notes
  )
  VALUES (
    p_enabled,
    p_interval_minutes,
    p_step_pct,
    p_max_discount_pct,
    p_min_price,
    now(),
    true,
    v_caller,
    v_note
  )
  RETURNING id INTO v_new_id;

  PERFORM public.log_admin_action(
    v_caller,
    'auto_discount_updated',
    'discount_settings',
    v_new_id::text,
    CASE WHEN v_prev.id IS NOT NULL THEN jsonb_build_object(
      'enabled', v_prev.auto_discount_enabled,
      'interval_minutes', v_prev.interval_minutes,
      'step_pct', v_prev.step_reduction_pct,
      'max_pct', v_prev.max_discount_pct,
      'min_price', v_prev.min_selling_price
    ) ELSE NULL END,
    jsonb_build_object(
      'enabled', p_enabled,
      'interval_minutes', p_interval_minutes,
      'step_pct', p_step_pct,
      'max_pct', p_max_discount_pct,
      'min_price', p_min_price
    ),
    v_note
  );

  RETURN jsonb_build_object('saved', true, 'id', v_new_id);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_save_auto_discount(boolean, integer, numeric, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_save_auto_discount(boolean, integer, numeric, numeric, numeric) TO authenticated, service_role;

-- Refresh PostgREST schema cache so the RPC is immediately callable from the browser
NOTIFY pgrst, 'reload schema';
