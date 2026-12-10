// ============================================================================
// ZEWA Supabase Edge Function: create-payment
// Creates a payment order/session server-side for a reserved pending order.
// Secrets required (set via `supabase secrets set`):
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
//   PAYMENT_PROVIDER ('razorpay' | 'stripe')
//   RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET  (when provider = 'razorpay')
//   STRIPE_SECRET_KEY & APP_BASE_URL       (when provider = 'stripe')
// ============================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json'
};

function json(status: number, payload: Record<string, unknown>) {
  return new Response(JSON.stringify(payload), { status, headers: corsHeaders });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !anonKey || !serviceKey) {
      return json(503, { error: 'Supabase environment secrets are missing on this Edge Function.' });
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } }
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData.user) {
      return json(401, { error: 'Authentication required.' });
    }

    const body = await req.json();
    const orderId = String(body.order_id || '');
    const provider = String(body.provider || Deno.env.get('PAYMENT_PROVIDER') || 'razorpay').toLowerCase();

    if (!orderId) {
      return json(400, { error: 'order_id is required.' });
    }

    const adminClient = createClient(supabaseUrl, serviceKey);
    const { data: order, error: orderErr } = await adminClient
      .from('orders')
      .select('id, order_code, customer_id, status, payment_method, total_amount, reserved_until')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) {
      return json(404, { error: 'Order not found.' });
    }
    if (order.customer_id !== userData.user.id) {
      return json(403, { error: 'Order does not belong to the signed-in user.' });
    }
    if (order.payment_method === 'cod') {
      return json(409, { error: 'This order is configured for Cash on Delivery.' });
    }
    if (order.status !== 'pending_payment') {
      return json(409, { error: `Order is already in status "${order.status}".` });
    }
    if (order.reserved_until && new Date(order.reserved_until).getTime() <= Date.now()) {
      return json(410, { error: 'Reservation expired. Please reserve items again.' });
    }

    const amountSubunits = Math.round(Number(order.total_amount) * 100);
    if (!Number.isFinite(amountSubunits) || amountSubunits <= 0) {
      return json(400, { error: 'Invalid payable order amount.' });
    }

    if (provider === 'razorpay') {
      const keyId = Deno.env.get('RAZORPAY_KEY_ID') ?? '';
      const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET') ?? '';
      if (!keyId || !keySecret) {
        return json(503, { error: 'Razorpay credentials (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET) are not configured.' });
      }

      const authToken = btoa(`${keyId}:${keySecret}`);
      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          amount: amountSubunits,
          currency: 'INR',
          receipt: order.order_code,
          notes: { zewa_order_id: order.id }
        })
      });

      const rzpOrder = await rzpRes.json();
      if (!rzpRes.ok) {
        return json(502, { error: rzpOrder?.error?.description || 'Razorpay order creation failed.' });
      }

      const { error: payUpsertErr } = await adminClient.from('payments').upsert({
        order_id: order.id,
        customer_id: order.customer_id,
        provider: 'razorpay',
        provider_order_id: rzpOrder.id,
        amount: order.total_amount,
        currency: 'INR',
        status: 'created'
      }, { onConflict: 'order_id' });
      if (payUpsertErr) {
        return json(500, { error: `Failed to record Razorpay payment session: ${payUpsertErr.message}` });
      }

      return json(200, {
        provider: 'razorpay',
        order_id: order.id,
        order_code: order.order_code,
        provider_order_id: rzpOrder.id,
        amount_paise: amountSubunits,
        currency: 'INR'
      });
    }

    if (provider === 'stripe') {
      const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
      const appBaseUrl = (Deno.env.get('APP_BASE_URL') ?? '').replace(/\/$/, '');
      if (!stripeSecret || !appBaseUrl) {
        return json(503, { error: 'Stripe credentials (STRIPE_SECRET_KEY, APP_BASE_URL) are not configured.' });
      }

      const params = new URLSearchParams({
        mode: 'payment',
        success_url: `${appBaseUrl}/pages/customer.html?stripe_session_id={CHECKOUT_SESSION_ID}&order_id=${order.id}`,
        cancel_url: `${appBaseUrl}/pages/customer.html`,
        'line_items[0][price_data][currency]': 'inr',
        'line_items[0][price_data][product_data][name]': `ZEWA Order ${order.order_code}`,
        'line_items[0][price_data][unit_amount]': String(amountSubunits),
        'line_items[0][quantity]': '1',
        'metadata[zewa_order_id]': order.id
      });

      const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stripeSecret}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: params.toString()
      });

      const session = await stripeRes.json();
      if (!stripeRes.ok) {
        return json(502, { error: session?.error?.message || 'Stripe session creation failed.' });
      }

      const { error: payUpsertErr } = await adminClient.from('payments').upsert({
        order_id: order.id,
        customer_id: order.customer_id,
        provider: 'stripe',
        provider_order_id: session.id,
        amount: order.total_amount,
        currency: 'INR',
        status: 'created'
      }, { onConflict: 'order_id' });
      if (payUpsertErr) {
        return json(500, { error: `Failed to record Stripe payment session: ${payUpsertErr.message}` });
      }

      return json(200, {
        provider: 'stripe',
        order_id: order.id,
        order_code: order.order_code,
        provider_order_id: session.id,
        checkout_url: session.url
      });
    }

    return json(400, { error: `Unsupported payment provider: ${provider}` });
  } catch (err) {
    return json(500, { error: err instanceof Error ? err.message : 'Unexpected server error.' });
  }
});
