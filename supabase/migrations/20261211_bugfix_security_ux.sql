-- ============================================================================
-- ZEWA Incremental Security, Business Logic & Verification Migration
-- Safe to run on existing live database (preserves all tables and existing data).
-- ============================================================================

-- 1. Track explicit restaurant manual disable so cleanup/cancellations never reactivate paused items
ALTER TABLE public.food_items
  ADD COLUMN IF NOT EXISTS manually_disabled boolean NOT NULL DEFAULT false;

UPDATE public.food_items
SET manually_disabled = true
WHERE is_available = false
  AND available_quantity > 0
  AND closing_time > now()
  AND manually_disabled = false;

-- 2. Add secret customer Delivery PIN for doorstep confirmation
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS delivery_code text;

UPDATE public.orders
SET delivery_code = lpad(((floor(random() * 900000) + 100000)::integer)::text, 6, '0')
WHERE delivery_code IS NULL;

ALTER TABLE public.orders
  ALTER COLUMN delivery_code SET DEFAULT lpad(((floor(random() * 900000) + 100000)::integer)::text, 6, '0');

ALTER TABLE public.orders
  ALTER COLUMN delivery_code SET NOT NULL;

-- 3. Protect restaurants.verified and owner_id from non-admin modification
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

-- 4. Prevent accidental reactivation of manually disabled food items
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

-- 5. Respect manually_disabled during expiry cleanup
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
      is_available = CASE WHEN manually_disabled = false AND closing_time > now() THEN true ELSE false END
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

-- 6. Reject duplicate food_item_id entries in reserve_food_for_order and store delivery_code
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
  IF NOT FOUND OR NOT v_rest.is_open OR NOT v_rest.verified THEN
    RAISE EXCEPTION 'This restaurant or food cart is currently closed.';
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
    IF NOT v_food.is_available OR v_food.closing_time <= now() THEN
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
      v_food.closing_time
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

-- 7. Return delivery_code from confirm_cod_for_pending_order & respect manually_disabled on release
CREATE OR REPLACE FUNCTION public.confirm_cod_for_pending_order(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_res record;
  v_food public.food_items%ROWTYPE;
  v_assigned_partner uuid := NULL;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  PERFORM public.expire_stale_listings_and_reservations();

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.customer_id <> v_caller THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.status <> 'pending_payment' THEN
    RAISE EXCEPTION 'Only pending_payment orders can be switched to Cash on Delivery.';
  END IF;

  FOR v_res IN
    SELECT * FROM public.reservations
    WHERE order_id = p_order_id
    ORDER BY food_item_id
    FOR UPDATE
  LOOP
    SELECT * INTO v_food FROM public.food_items WHERE id = v_res.food_item_id FOR UPDATE;
    IF v_res.status = 'active' THEN
      UPDATE public.reservations SET status = 'confirmed' WHERE id = v_res.id;
      UPDATE public.food_items
      SET reserved_quantity = greatest(0, reserved_quantity - v_res.quantity)
      WHERE id = v_res.food_item_id;
    ELSIF v_res.status IN ('expired', 'released') THEN
      IF v_food.available_quantity < v_res.quantity OR NOT v_food.is_available OR v_food.closing_time <= now() THEN
        RAISE EXCEPTION 'Reservation expired and "%" no longer has enough available quantity.', v_food.name;
      END IF;
      UPDATE public.reservations SET status = 'confirmed', released_at = NULL WHERE id = v_res.id;
      UPDATE public.food_items
      SET available_quantity = available_quantity - v_res.quantity
      WHERE id = v_res.food_item_id;
    END IF;
  END LOOP;

  INSERT INTO public.payments (
    order_id, customer_id, provider, amount, currency, status
  )
  VALUES (
    p_order_id, v_order.customer_id, 'cod', v_order.total_amount, 'INR', 'cod_pending'
  )
  ON CONFLICT (order_id) DO UPDATE SET
    provider = 'cod',
    status = 'cod_pending',
    amount = EXCLUDED.amount;

  UPDATE public.orders
  SET
    payment_method = 'cod',
    status = 'confirmed',
    confirmed_at = now(),
    reserved_until = NULL
  WHERE id = p_order_id;

  IF v_order.fulfillment_type = 'delivery' THEN
    v_assigned_partner := public.assign_nearest_delivery_partner(p_order_id);
  END IF;

  RETURN jsonb_build_object(
    'confirmed', true,
    'payment_method', 'cod',
    'order_id', v_order.id,
    'order_code', v_order.order_code,
    'pickup_code', v_order.pickup_code,
    'delivery_code', v_order.delivery_code,
    'assigned_partner_id', v_assigned_partner
  );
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
      is_available = CASE WHEN manually_disabled = false AND closing_time > now() THEN true ELSE false END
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

-- 8. Fix claim_available_assignments_for_partner so rejected orders do not starve newer orders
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
  IF NOT FOUND OR NOT v_partner.is_available OR v_partner.active_order_id IS NOT NULL THEN
    RETURN 0;
  END IF;

  FOR v_order_id IN
    SELECT o.id
    FROM public.orders o
    WHERE o.fulfillment_type = 'delivery'
      AND o.status IN ('confirmed', 'preparing', 'ready_for_pickup')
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

-- 9. Tighten payment confirmation state, currency, and delivery_code return
CREATE OR REPLACE FUNCTION public.confirm_order_payment(
  p_order_id uuid,
  p_provider text,
  p_provider_order_id text,
  p_provider_payment_id text,
  p_provider_signature text,
  p_amount numeric,
  p_currency text DEFAULT 'INR',
  p_raw_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_res record;
  v_food public.food_items%ROWTYPE;
  v_assigned_partner uuid;
BEGIN
  IF current_setting('role', true) <> 'service_role' THEN
    RAISE EXCEPTION 'confirm_order_payment can only be invoked by verified server-side payment verification.';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.status IN ('confirmed', 'preparing', 'ready_for_pickup', 'assigned', 'picked_up', 'out_for_delivery', 'delivered', 'completed') THEN
    RETURN jsonb_build_object(
      'confirmed', true,
      'order_id', v_order.id,
      'order_code', v_order.order_code,
      'pickup_code', v_order.pickup_code,
      'delivery_code', v_order.delivery_code,
      'already_confirmed', true
    );
  END IF;

  IF v_order.status <> 'pending_payment' THEN
    RAISE EXCEPTION 'Order cannot be paid in status "%".', v_order.status;
  END IF;

  IF v_order.payment_method = 'cod' THEN
    RAISE EXCEPTION 'This order uses Cash on Delivery.';
  END IF;

  IF upper(coalesce(nullif(trim(p_currency), ''), 'INR')) <> 'INR' THEN
    RAISE EXCEPTION 'Unexpected payment currency (%). Expected INR.', p_currency;
  END IF;

  IF abs(p_amount - v_order.total_amount) > 0.05 THEN
    RAISE EXCEPTION 'Paid amount (%) does not match order total (%).', p_amount, v_order.total_amount;
  END IF;

  FOR v_res IN
    SELECT * FROM public.reservations
    WHERE order_id = p_order_id
    ORDER BY food_item_id
    FOR UPDATE
  LOOP
    SELECT * INTO v_food FROM public.food_items WHERE id = v_res.food_item_id FOR UPDATE;

    IF v_res.status = 'active' THEN
      UPDATE public.reservations SET status = 'confirmed' WHERE id = v_res.id;
      UPDATE public.food_items
      SET reserved_quantity = greatest(0, reserved_quantity - v_res.quantity)
      WHERE id = v_res.food_item_id;
    ELSIF v_res.status IN ('expired', 'released') THEN
      IF v_food.available_quantity < v_res.quantity OR NOT v_food.is_available OR v_food.closing_time <= now() THEN
        RAISE EXCEPTION 'Reservation expired and "%" no longer has enough available quantity.', v_food.name;
      END IF;
      UPDATE public.reservations SET status = 'confirmed', released_at = NULL WHERE id = v_res.id;
      UPDATE public.food_items
      SET available_quantity = available_quantity - v_res.quantity
      WHERE id = v_res.food_item_id;
    END IF;
  END LOOP;

  INSERT INTO public.payments (
    order_id, customer_id, provider, provider_order_id, provider_payment_id,
    provider_signature, amount, currency, status, verified_at, raw_metadata
  )
  VALUES (
    p_order_id, v_order.customer_id, p_provider, p_provider_order_id, p_provider_payment_id,
    p_provider_signature, p_amount, coalesce(nullif(p_currency, ''), 'INR'), 'verified', now(), coalesce(p_raw_metadata, '{}'::jsonb)
  )
  ON CONFLICT (order_id) DO UPDATE SET
    provider = EXCLUDED.provider,
    provider_order_id = EXCLUDED.provider_order_id,
    provider_payment_id = EXCLUDED.provider_payment_id,
    provider_signature = EXCLUDED.provider_signature,
    amount = EXCLUDED.amount,
    currency = EXCLUDED.currency,
    status = 'verified',
    verified_at = now(),
    raw_metadata = EXCLUDED.raw_metadata;

  UPDATE public.orders
  SET status = 'confirmed', confirmed_at = now()
  WHERE id = p_order_id;

  IF v_order.fulfillment_type = 'delivery' THEN
    v_assigned_partner := public.assign_nearest_delivery_partner(p_order_id);
  END IF;

  RETURN jsonb_build_object(
    'confirmed', true,
    'order_id', v_order.id,
    'order_code', v_order.order_code,
    'pickup_code', v_order.pickup_code,
    'delivery_code', v_order.delivery_code,
    'assigned_partner_id', v_assigned_partner
  );
END;
$$;

-- 10. Keep kitchen preparation states intact when partner accepts delivery
CREATE OR REPLACE FUNCTION public.respond_to_delivery_assignment(
  p_assignment_id uuid,
  p_accept boolean,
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
  v_assign public.delivery_assignments%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_next_partner uuid;
BEGIN
  SELECT * INTO v_partner FROM public.delivery_partners WHERE user_id = v_caller FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery partner profile not found.';
  END IF;

  SELECT * INTO v_assign FROM public.delivery_assignments WHERE id = p_assignment_id FOR UPDATE;
  IF NOT FOUND OR v_assign.partner_id <> v_partner.id THEN
    RAISE EXCEPTION 'Assignment not found for your account.';
  END IF;

  IF v_assign.status <> 'offered' THEN
    RAISE EXCEPTION 'This assignment is no longer awaiting a response (status: %).', v_assign.status;
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_assign.order_id FOR UPDATE;

  IF p_accept THEN
    IF v_partner.active_order_id IS NOT NULL THEN
      RAISE EXCEPTION 'You already have an active confirmed delivery.';
    END IF;

    IF v_order.status IN ('cancelled', 'no_show', 'expired', 'completed', 'delivered') THEN
      RAISE EXCEPTION 'Order is no longer active.';
    END IF;

    UPDATE public.delivery_assignments
    SET status = 'accepted', responded_at = now()
    WHERE id = p_assignment_id;

    UPDATE public.delivery_partners
    SET active_order_id = v_order.id
    WHERE id = v_partner.id;

    UPDATE public.orders
    SET
      delivery_partner_id = v_partner.id,
      status = CASE
        WHEN status = 'confirmed' THEN 'assigned'
        ELSE status
      END
    WHERE id = v_order.id;

    RETURN jsonb_build_object('accepted', true, 'order_id', v_order.id);
  ELSE
    UPDATE public.delivery_assignments
    SET
      status = 'rejected',
      responded_at = now(),
      rejection_reason = nullif(trim(p_reason), '')
    WHERE id = p_assignment_id;

    UPDATE public.delivery_partners
    SET rejected_assignments = rejected_assignments + 1
    WHERE id = v_partner.id;

    v_next_partner := public.assign_nearest_delivery_partner(v_order.id);

    RETURN jsonb_build_object(
      'accepted', false,
      'order_id', v_order.id,
      'reassigned_partner_id', v_next_partner
    );
  END IF;
END;
$$;

-- 11. Enforce ready_for_pickup + strict PINs on pickup & delivery + customer confirmation + inventory restoration
DROP FUNCTION IF EXISTS public.update_delivery_status(uuid, text, text);

CREATE OR REPLACE FUNCTION public.update_delivery_status(
  p_assignment_id uuid,
  p_new_status text,
  p_pickup_code text DEFAULT NULL,
  p_delivery_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_partner public.delivery_partners%ROWTYPE;
  v_assign public.delivery_assignments%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_clean_pickup text := nullif(trim(coalesce(p_pickup_code, '')), '');
  v_clean_delivery text := nullif(trim(coalesce(p_delivery_code, '')), '');
BEGIN
  SELECT * INTO v_partner FROM public.delivery_partners WHERE user_id = v_caller FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery partner profile not found.';
  END IF;

  SELECT * INTO v_assign FROM public.delivery_assignments WHERE id = p_assignment_id FOR UPDATE;
  IF NOT FOUND OR v_assign.partner_id <> v_partner.id THEN
    RAISE EXCEPTION 'Assignment not found.';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_assign.order_id FOR UPDATE;

  IF v_order.status IN ('cancelled', 'no_show', 'expired', 'completed') THEN
    RAISE EXCEPTION 'Order is already closed (%).', v_order.status;
  END IF;

  IF p_new_status = 'picked_up' THEN
    IF v_assign.status <> 'accepted' THEN
      RAISE EXCEPTION 'Order must be accepted before marking picked up.';
    END IF;
    IF v_order.status <> 'ready_for_pickup' THEN
      RAISE EXCEPTION 'Kitchen must mark food "Ready for Pickup" before pickup.';
    END IF;
    IF v_clean_pickup IS NULL OR v_clean_pickup <> v_order.pickup_code THEN
      RAISE EXCEPTION 'Valid 6-digit restaurant pickup PIN is required.';
    END IF;

    UPDATE public.delivery_assignments
    SET status = 'picked_up', picked_up_at = now()
    WHERE id = p_assignment_id;

    UPDATE public.orders
    SET status = 'picked_up', picked_up_at = now()
    WHERE id = v_order.id;

  ELSIF p_new_status = 'out_for_delivery' THEN
    IF v_assign.status <> 'picked_up' OR v_order.status <> 'picked_up' THEN
      RAISE EXCEPTION 'Confirm pickup with the kitchen first before starting delivery.';
    END IF;
    UPDATE public.orders SET status = 'out_for_delivery' WHERE id = v_order.id;

  ELSIF p_new_status = 'delivered' THEN
    IF v_assign.status <> 'picked_up' OR v_order.status NOT IN ('out_for_delivery', 'delivered') THEN
      RAISE EXCEPTION 'Mark order Out for Delivery before completing delivery.';
    END IF;
    IF v_clean_delivery IS NULL OR v_clean_delivery <> v_order.delivery_code THEN
      RAISE EXCEPTION 'Valid 6-digit customer delivery PIN is required to complete delivery.';
    END IF;

    UPDATE public.delivery_assignments
    SET status = 'delivered', delivered_at = now()
    WHERE id = p_assignment_id;

    UPDATE public.orders
    SET status = 'completed', completed_at = now()
    WHERE id = v_order.id;

    UPDATE public.delivery_partners
    SET active_order_id = NULL, completed_deliveries = completed_deliveries + 1
    WHERE id = v_partner.id;

    UPDATE public.payments
    SET status = 'verified', verified_at = now()
    WHERE order_id = v_order.id AND provider = 'cod' AND status = 'cod_pending';

  ELSE
    RAISE EXCEPTION 'Unsupported delivery status: %', p_new_status;
  END IF;

  RETURN jsonb_build_object('updated', true, 'order_id', v_order.id, 'status', p_new_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_delivery_by_customer(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_assign public.delivery_assignments%ROWTYPE;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.customer_id <> v_caller THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.fulfillment_type <> 'delivery' THEN
    RAISE EXCEPTION 'Only delivery orders use customer delivery confirmation.';
  END IF;

  IF v_order.status NOT IN ('out_for_delivery', 'delivered') THEN
    RAISE EXCEPTION 'Delivery can only be confirmed once your order is out for delivery.';
  END IF;

  SELECT * INTO v_assign
  FROM public.delivery_assignments
  WHERE order_id = p_order_id AND status = 'picked_up'
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.delivery_assignments
    SET status = 'delivered', delivered_at = now()
    WHERE id = v_assign.id;

    UPDATE public.delivery_partners
    SET active_order_id = NULL, completed_deliveries = completed_deliveries + 1
    WHERE id = v_assign.partner_id;
  ELSIF v_order.delivery_partner_id IS NOT NULL THEN
    UPDATE public.delivery_partners
    SET active_order_id = NULL
    WHERE id = v_order.delivery_partner_id AND active_order_id = v_order.id;
  END IF;

  UPDATE public.orders
  SET status = 'completed', completed_at = now()
  WHERE id = p_order_id;

  UPDATE public.payments
  SET status = 'verified', verified_at = now()
  WHERE order_id = p_order_id AND provider = 'cod' AND status = 'cod_pending';

  RETURN jsonb_build_object('confirmed', true, 'order_id', p_order_id, 'status', 'completed');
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
      is_available = CASE WHEN manually_disabled = false AND closing_time > now() THEN true ELSE false END
    WHERE id = v_oi.food_item_id;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_order_status_by_restaurant(
  p_order_id uuid,
  p_new_status text,
  p_reason text DEFAULT NULL,
  p_pickup_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_rest public.restaurants%ROWTYPE;
  v_no_shows integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  SELECT * INTO v_rest FROM public.restaurants WHERE id = v_order.restaurant_id;
  IF NOT FOUND OR v_rest.owner_id <> v_caller THEN
    RAISE EXCEPTION 'Only the restaurant owner can update this order.';
  END IF;

  IF p_new_status = 'preparing' THEN
    IF v_order.status NOT IN ('confirmed', 'assigned') THEN
      RAISE EXCEPTION 'Order cannot transition to preparing from status "%".', v_order.status;
    END IF;
    UPDATE public.orders SET status = 'preparing' WHERE id = p_order_id;

    IF v_order.fulfillment_type = 'delivery' AND v_order.delivery_partner_id IS NULL THEN
      PERFORM public.assign_nearest_delivery_partner(p_order_id);
    END IF;

  ELSIF p_new_status = 'ready_for_pickup' THEN
    IF v_order.status NOT IN ('confirmed', 'assigned', 'preparing') THEN
      RAISE EXCEPTION 'Order cannot be marked ready from status "%".', v_order.status;
    END IF;
    UPDATE public.orders SET status = 'ready_for_pickup' WHERE id = p_order_id;

    IF v_order.fulfillment_type = 'delivery' AND v_order.delivery_partner_id IS NULL THEN
      PERFORM public.assign_nearest_delivery_partner(p_order_id);
    END IF;

  ELSIF p_new_status = 'completed' THEN
    IF v_order.fulfillment_type <> 'pickup' THEN
      RAISE EXCEPTION 'Delivery orders are completed after delivery confirmation.';
    END IF;
    IF v_order.status NOT IN ('confirmed', 'preparing', 'ready_for_pickup') THEN
      RAISE EXCEPTION 'Self-pickup order cannot be completed from status "%".', v_order.status;
    END IF;
    IF nullif(trim(coalesce(p_pickup_code, '')), '') IS NULL OR trim(p_pickup_code) <> v_order.pickup_code THEN
      RAISE EXCEPTION 'Valid 6-digit customer pickup PIN is required.';
    END IF;
    UPDATE public.orders SET status = 'completed', completed_at = now() WHERE id = p_order_id;
    UPDATE public.payments
    SET status = 'verified', verified_at = now()
    WHERE order_id = p_order_id AND provider = 'cod' AND status = 'cod_pending';

  ELSIF p_new_status = 'cancelled' THEN
    IF v_order.status IN ('picked_up', 'out_for_delivery', 'delivered', 'completed', 'cancelled', 'no_show', 'expired') THEN
      RAISE EXCEPTION 'Cannot cancel order in status %.', v_order.status;
    END IF;
    UPDATE public.orders
    SET
      status = 'cancelled',
      cancellation_reason = coalesce(nullif(trim(p_reason), ''), 'Cancelled by restaurant'),
      cancelled_by = v_caller
    WHERE id = p_order_id;

    IF v_order.status IN ('confirmed', 'preparing', 'ready_for_pickup', 'assigned') THEN
      PERFORM public.restore_order_inventory(p_order_id);
    END IF;

    UPDATE public.delivery_assignments
    SET status = 'cancelled', responded_at = now()
    WHERE order_id = p_order_id AND status IN ('offered', 'accepted');

    UPDATE public.delivery_partners
    SET active_order_id = NULL
    WHERE active_order_id = p_order_id;

    UPDATE public.payments
    SET status = 'failed'
    WHERE order_id = p_order_id AND provider = 'cod' AND status = 'cod_pending';

  ELSIF p_new_status = 'no_show' THEN
    IF v_order.status NOT IN ('confirmed', 'preparing', 'ready_for_pickup', 'assigned') THEN
      RAISE EXCEPTION 'Order cannot be marked as no-show in current state.';
    END IF;
    UPDATE public.orders
    SET
      status = 'no_show',
      cancellation_reason = coalesce(nullif(trim(p_reason), ''), 'Customer no-show'),
      cancelled_by = v_caller
    WHERE id = p_order_id;

    UPDATE public.delivery_assignments
    SET status = 'cancelled', responded_at = now()
    WHERE order_id = p_order_id AND status IN ('offered', 'accepted');

    UPDATE public.delivery_partners
    SET active_order_id = NULL
    WHERE active_order_id = p_order_id;

    UPDATE public.payments
    SET status = 'failed'
    WHERE order_id = p_order_id AND provider = 'cod' AND status = 'cod_pending';

    UPDATE public.profiles
    SET no_show_count = no_show_count + 1
    WHERE id = v_order.customer_id
    RETURNING no_show_count INTO v_no_shows;

    INSERT INTO public.user_restrictions (
      user_id, reported_by, order_id, reason, restriction_type, status, restricted_until
    )
    VALUES (
      v_order.customer_id,
      v_caller,
      p_order_id,
      coalesce(nullif(trim(p_reason), ''), 'Customer no-show on confirmed order'),
      CASE WHEN v_no_shows >= 3 THEN 'temp_purchase_ban' ELSE 'warning' END,
      CASE WHEN v_no_shows >= 3 THEN 'active' ELSE 'open' END,
      CASE WHEN v_no_shows >= 3 THEN now() + interval '24 hours' ELSE NULL END
    );
  ELSE
    RAISE EXCEPTION 'Invalid status transition: %', p_new_status;
  END IF;

  RETURN jsonb_build_object('updated', true, 'order_id', p_order_id, 'status', p_new_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_order_by_customer(
  p_order_id uuid,
  p_reason text DEFAULT 'Cancelled by customer'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_cancellations integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.customer_id <> v_caller THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF v_order.status = 'pending_payment' THEN
    RETURN public.cancel_pending_reservation(p_order_id, p_reason);
  END IF;

  IF v_order.status NOT IN ('confirmed', 'preparing', 'ready_for_pickup', 'assigned') THEN
    RAISE EXCEPTION 'Order cannot be cancelled once picked up or completed.';
  END IF;

  UPDATE public.orders
  SET
    status = 'cancelled',
    cancellation_reason = coalesce(nullif(trim(p_reason), ''), 'Cancelled by customer'),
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

  UPDATE public.profiles
  SET cancellation_count = cancellation_count + 1
  WHERE id = v_caller
  RETURNING cancellation_count INTO v_cancellations;

  IF v_cancellations >= 4 THEN
    INSERT INTO public.user_restrictions (
      user_id, reported_by, order_id, reason, restriction_type, status, restricted_until
    )
    VALUES (
      v_caller,
      v_caller,
      p_order_id,
      format('Repeated cancellations after confirmation (%s cancellations)', v_cancellations),
      'temp_purchase_ban',
      'active',
      now() + interval '24 hours'
    );
  END IF;

  RETURN jsonb_build_object('cancelled', true, 'order_id', p_order_id);
END;
$$;

-- 12. Restrict misuse reporting strictly to actual co-participants of an order
CREATE OR REPLACE FUNCTION public.report_user_misuse(
  p_reported_user_id uuid,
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
  v_is_involved boolean := false;
  v_target_involved boolean := false;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF p_reported_user_id IS NULL OR p_reported_user_id = v_caller THEN
    RAISE EXCEPTION 'Choose another involved user to report.';
  END IF;

  IF nullif(trim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Please provide a clear reason for reporting misuse.';
  END IF;

  IF p_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
    IF FOUND THEN
      SELECT (
        EXISTS (SELECT 1 FROM public.restaurants r WHERE r.id = v_order.restaurant_id AND r.owner_id = v_caller)
        OR EXISTS (SELECT 1 FROM public.delivery_partners dp WHERE dp.id = v_order.delivery_partner_id AND dp.user_id = v_caller)
        OR v_order.customer_id = v_caller
        OR public.is_admin()
      ) INTO v_is_involved;

      SELECT (
        EXISTS (SELECT 1 FROM public.restaurants r WHERE r.id = v_order.restaurant_id AND r.owner_id = p_reported_user_id)
        OR EXISTS (SELECT 1 FROM public.delivery_partners dp WHERE dp.id = v_order.delivery_partner_id AND dp.user_id = p_reported_user_id)
        OR v_order.customer_id = p_reported_user_id
      ) INTO v_target_involved;
    END IF;
  END IF;

  IF NOT public.is_admin() AND (NOT v_is_involved OR NOT v_target_involved) THEN
    RAISE EXCEPTION 'You can only report another participant from an order you share.';
  END IF;

  UPDATE public.profiles
  SET misuse_reports_count = misuse_reports_count + 1
  WHERE id = p_reported_user_id;

  INSERT INTO public.user_restrictions (
    user_id, reported_by, order_id, reason, restriction_type, status
  )
  VALUES (
    p_reported_user_id, v_caller, p_order_id, trim(p_reason), 'warning', 'open'
  );

  RETURN jsonb_build_object('reported', true);
END;
$$;

-- 13. Updated RPC privileges
REVOKE ALL ON FUNCTION public.restore_order_inventory(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_order_inventory(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.update_delivery_status(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_delivery_status(uuid, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.confirm_delivery_by_customer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_delivery_by_customer(uuid) TO authenticated, service_role;
