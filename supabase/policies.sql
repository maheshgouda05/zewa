-- ============================================================================
-- ZEWA Zero Waste Food Surplus Marketplace
-- Row Level Security (RLS), Access Helper Functions & Storage Policies
-- Run order: 1. schema.sql  ->  2. policies.sql  ->  3. functions.sql
-- Safe to re-run: does not drop existing tables or delete user data.
-- ============================================================================

-- Schema & least-privilege table grants (RLS policies still enforce row access)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT ALL ON public.profiles, public.restaurants, public.delivery_partners,
  public.food_items, public.orders, public.order_items,
  public.reservations, public.payments, public.delivery_assignments,
  public.user_restrictions TO service_role;

REVOKE ALL ON public.profiles, public.restaurants, public.delivery_partners,
  public.food_items, public.orders, public.order_items,
  public.reservations, public.payments, public.delivery_assignments,
  public.user_restrictions FROM PUBLIC, anon;

GRANT SELECT, UPDATE ON public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.restaurants TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.delivery_partners TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.food_items TO authenticated;
GRANT SELECT ON public.orders TO authenticated;
GRANT SELECT ON public.order_items TO authenticated;
GRANT SELECT ON public.reservations TO authenticated;
GRANT SELECT ON public.payments TO authenticated;
GRANT SELECT ON public.delivery_assignments TO authenticated;
GRANT SELECT ON public.user_restrictions TO authenticated;

-- Enable RLS on all application tables
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.restaurants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.food_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_restrictions ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- SECURITY DEFINER RLS HELPER FUNCTIONS
-- Defined here before policies to prevent missing-function errors (42883)
-- and to avoid infinite recursive RLS evaluation (42P17) across joined tables.
-- ----------------------------------------------------------------------------

-- Trusted database-side admin check (never reads frontend or JWT metadata role)
CREATE OR REPLACE FUNCTION public.is_admin()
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
  );
$$;

-- Checks whether the authenticated user may read a specific profile row
CREATE OR REPLACE FUNCTION public.can_access_profile(p_profile_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    p_profile_id = auth.uid()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.orders o
      WHERE o.customer_id = p_profile_id
        AND (
          EXISTS (
            SELECT 1 FROM public.restaurants r
            WHERE r.id = o.restaurant_id AND r.owner_id = auth.uid()
          )
          OR EXISTS (
            SELECT 1 FROM public.delivery_partners dp
            WHERE dp.id = o.delivery_partner_id AND dp.user_id = auth.uid()
          )
          OR EXISTS (
            SELECT 1
            FROM public.delivery_assignments da
            JOIN public.delivery_partners dp ON dp.id = da.partner_id
            WHERE da.order_id = o.id
              AND dp.user_id = auth.uid()
              AND da.status IN ('offered', 'accepted', 'picked_up', 'delivered')
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.delivery_partners dp
      JOIN public.orders o ON o.delivery_partner_id = dp.id
      WHERE dp.user_id = p_profile_id
        AND (
          o.customer_id = auth.uid()
          OR EXISTS (
            SELECT 1 FROM public.restaurants r
            WHERE r.id = o.restaurant_id AND r.owner_id = auth.uid()
          )
        )
    )
  );
$$;

-- Checks whether the authenticated user may view a restaurant row
CREATE OR REPLACE FUNCTION public.can_access_restaurant(p_restaurant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.restaurants r
    WHERE r.id = p_restaurant_id
      AND (
        (r.verified = true AND r.is_open = true)
        OR r.owner_id = auth.uid()
        OR public.is_admin()
        OR EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.restaurant_id = r.id
            AND (
              o.customer_id = auth.uid()
              OR EXISTS (
                SELECT 1
                FROM public.delivery_assignments da
                JOIN public.delivery_partners dp ON dp.id = da.partner_id
                WHERE da.order_id = o.id AND dp.user_id = auth.uid()
              )
            )
        )
      )
  );
$$;

-- Checks whether the authenticated user may view a delivery partner row
CREATE OR REPLACE FUNCTION public.can_access_delivery_partner(p_partner_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.delivery_partners dp
    WHERE dp.id = p_partner_id
      AND (
        dp.user_id = auth.uid()
        OR public.is_admin()
        OR EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.delivery_partner_id = dp.id
            AND (
              o.customer_id = auth.uid()
              OR EXISTS (
                SELECT 1 FROM public.restaurants r
                WHERE r.id = o.restaurant_id AND r.owner_id = auth.uid()
              )
            )
        )
      )
  );
$$;

-- Checks whether the authenticated user participates in a specific order
CREATE OR REPLACE FUNCTION public.can_access_order(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.orders o
    WHERE o.id = p_order_id
      AND (
        o.customer_id = auth.uid()
        OR public.is_admin()
        OR EXISTS (
          SELECT 1 FROM public.restaurants r
          WHERE r.id = o.restaurant_id AND r.owner_id = auth.uid()
        )
        OR EXISTS (
          SELECT 1 FROM public.delivery_partners dp
          WHERE dp.id = o.delivery_partner_id AND dp.user_id = auth.uid()
        )
        OR EXISTS (
          SELECT 1
          FROM public.delivery_assignments da
          JOIN public.delivery_partners dp ON dp.id = da.partner_id
          WHERE da.order_id = o.id
            AND dp.user_id = auth.uid()
            AND da.status IN ('offered', 'accepted', 'picked_up', 'delivered')
        )
      )
  );
$$;

-- Scopes payment visibility strictly to paying customer, restaurant owner, and admin
CREATE OR REPLACE FUNCTION public.can_view_order_payment(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.orders o
    WHERE o.id = p_order_id
      AND (
        o.customer_id = auth.uid()
        OR public.is_admin()
        OR EXISTS (
          SELECT 1 FROM public.restaurants r
          WHERE r.id = o.restaurant_id AND r.owner_id = auth.uid()
        )
      )
  );
$$;

-- Checks whether the authenticated user owns the restaurant folder for a food image
CREATE OR REPLACE FUNCTION public.is_restaurant_owner_folder(p_object_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.restaurants r
    WHERE r.id::text = split_part(ltrim(p_object_name, '/'), '/', 1)
      AND r.owner_id = auth.uid()
  );
$$;

-- Restrict helper execution to authenticated users and service_role only (not PUBLIC/anon)
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_restaurant_owner_folder(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_restaurant_owner_folder(text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.can_access_profile(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_profile(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.can_access_restaurant(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_restaurant(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.can_access_delivery_partner(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_delivery_partner(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.can_access_order(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_order(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.can_view_order_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_view_order_payment(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 1. PROFILES POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "profiles_select_policy" ON public.profiles;
CREATE POLICY "profiles_select_policy" ON public.profiles
FOR SELECT TO authenticated
USING (public.can_access_profile(id));

DROP POLICY IF EXISTS "profiles_update_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_update_own_or_admin" ON public.profiles
FOR UPDATE TO authenticated
USING (id = auth.uid() OR public.is_admin())
WITH CHECK (id = auth.uid() OR public.is_admin());

-- ----------------------------------------------------------------------------
-- 2. RESTAURANTS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "restaurants_select_policy" ON public.restaurants;
CREATE POLICY "restaurants_select_policy" ON public.restaurants
FOR SELECT TO authenticated
USING (public.can_access_restaurant(id));

DROP POLICY IF EXISTS "restaurants_insert_own" ON public.restaurants;
CREATE POLICY "restaurants_insert_own" ON public.restaurants
FOR INSERT TO authenticated
WITH CHECK (
  owner_id = auth.uid()
  AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'restaurant')
);

DROP POLICY IF EXISTS "restaurants_update_own_or_admin" ON public.restaurants;
CREATE POLICY "restaurants_update_own_or_admin" ON public.restaurants
FOR UPDATE TO authenticated
USING (owner_id = auth.uid() OR public.is_admin())
WITH CHECK (owner_id = auth.uid() OR public.is_admin());

-- ----------------------------------------------------------------------------
-- 3. DELIVERY PARTNERS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "delivery_partners_select_policy" ON public.delivery_partners;
CREATE POLICY "delivery_partners_select_policy" ON public.delivery_partners
FOR SELECT TO authenticated
USING (public.can_access_delivery_partner(id));

DROP POLICY IF EXISTS "delivery_partners_insert_own" ON public.delivery_partners;
CREATE POLICY "delivery_partners_insert_own" ON public.delivery_partners
FOR INSERT TO authenticated
WITH CHECK (
  user_id = auth.uid()
  AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'delivery')
);

DROP POLICY IF EXISTS "delivery_partners_update_own_or_admin" ON public.delivery_partners;
CREATE POLICY "delivery_partners_update_own_or_admin" ON public.delivery_partners
FOR UPDATE TO authenticated
USING (user_id = auth.uid() OR public.is_admin())
WITH CHECK (user_id = auth.uid() OR public.is_admin());

-- ----------------------------------------------------------------------------
-- 4. FOOD ITEMS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "food_items_select_policy" ON public.food_items;
CREATE POLICY "food_items_select_policy" ON public.food_items
FOR SELECT TO authenticated
USING (
  (is_available = true AND available_quantity > 0 AND closing_time > now())
  OR EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = food_items.restaurant_id AND r.owner_id = auth.uid()
  )
  OR public.is_admin()
);

DROP POLICY IF EXISTS "food_items_insert_owner" ON public.food_items;
CREATE POLICY "food_items_insert_owner" ON public.food_items
FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = food_items.restaurant_id AND r.owner_id = auth.uid()
  )
);

DROP POLICY IF EXISTS "food_items_update_owner" ON public.food_items;
CREATE POLICY "food_items_update_owner" ON public.food_items
FOR UPDATE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = food_items.restaurant_id AND r.owner_id = auth.uid()
  )
  OR public.is_admin()
)
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = food_items.restaurant_id AND r.owner_id = auth.uid()
  )
  OR public.is_admin()
);

DROP POLICY IF EXISTS "food_items_delete_owner" ON public.food_items;
CREATE POLICY "food_items_delete_owner" ON public.food_items
FOR DELETE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = food_items.restaurant_id AND r.owner_id = auth.uid()
  )
  OR public.is_admin()
);

-- ----------------------------------------------------------------------------
-- 5. ORDERS POLICIES (Reads scoped to participants; writes via RPC only)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "orders_select_policy" ON public.orders;
CREATE POLICY "orders_select_policy" ON public.orders
FOR SELECT TO authenticated
USING (public.can_access_order(id));

-- ----------------------------------------------------------------------------
-- 6. ORDER ITEMS POLICIES (Reads scoped to order visibility; writes via RPC only)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "order_items_select_policy" ON public.order_items;
CREATE POLICY "order_items_select_policy" ON public.order_items
FOR SELECT TO authenticated
USING (public.can_access_order(order_id));

-- ----------------------------------------------------------------------------
-- 7. RESERVATIONS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "reservations_select_policy" ON public.reservations;
CREATE POLICY "reservations_select_policy" ON public.reservations
FOR SELECT TO authenticated
USING (
  customer_id = auth.uid()
  OR public.is_admin()
  OR EXISTS (
    SELECT 1 FROM public.food_items fi
    JOIN public.restaurants r ON r.id = fi.restaurant_id
    WHERE fi.id = reservations.food_item_id AND r.owner_id = auth.uid()
  )
);

-- ----------------------------------------------------------------------------
-- 8. PAYMENTS POLICIES (Read-only to customer/restaurant/admin; writes via service_role)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "payments_select_policy" ON public.payments;
CREATE POLICY "payments_select_policy" ON public.payments
FOR SELECT TO authenticated
USING (public.can_view_order_payment(order_id));

-- ----------------------------------------------------------------------------
-- 9. DELIVERY ASSIGNMENTS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "delivery_assignments_select_policy" ON public.delivery_assignments;
CREATE POLICY "delivery_assignments_select_policy" ON public.delivery_assignments
FOR SELECT TO authenticated
USING (public.can_access_order(order_id));

-- ----------------------------------------------------------------------------
-- 10. USER RESTRICTIONS POLICIES
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "user_restrictions_select_policy" ON public.user_restrictions;
CREATE POLICY "user_restrictions_select_policy" ON public.user_restrictions
FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR reported_by = auth.uid()
  OR public.is_admin()
);

-- ----------------------------------------------------------------------------
-- 11. STORAGE POLICIES (food-images bucket)
-- Path convention: <restaurant_id>/<uuid>-<filename>
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "food_images_public_read" ON storage.objects;
CREATE POLICY "food_images_public_read" ON storage.objects
FOR SELECT TO public
USING (bucket_id = 'food-images');

DROP POLICY IF EXISTS "food_images_owner_insert" ON storage.objects;
CREATE POLICY "food_images_owner_insert" ON storage.objects
FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'food-images'
  AND public.is_restaurant_owner_folder(name)
);

DROP POLICY IF EXISTS "food_images_owner_update" ON storage.objects;
CREATE POLICY "food_images_owner_update" ON storage.objects
FOR UPDATE TO authenticated
USING (
  bucket_id = 'food-images'
  AND public.is_restaurant_owner_folder(name)
)
WITH CHECK (
  bucket_id = 'food-images'
  AND public.is_restaurant_owner_folder(name)
);

DROP POLICY IF EXISTS "food_images_owner_delete" ON storage.objects;
CREATE POLICY "food_images_owner_delete" ON storage.objects
FOR DELETE TO authenticated
USING (
  bucket_id = 'food-images'
  AND public.is_restaurant_owner_folder(name)
);
