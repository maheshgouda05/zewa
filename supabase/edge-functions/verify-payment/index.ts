// ============================================================================
// ZEWA Supabase Edge Function: verify-payment
// Verifies payment signature/status server-side with Razorpay or Stripe,
// then calls PostgreSQL RPC `confirm_order_payment` using service_role.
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

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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
      return json(503, { error: 'Supabase environment secrets are missing.' });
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
    const provider = String(body.provider || '').toLowerCase();
    const providerOrderId = String(body.provider_order_id || '');
    let providerPaymentId = String(body.provider_payment_id || '');
    const providerSignature = String(body.provider_signature || '');

    if (!orderId || !provider || !providerOrderId) {
      return json(400, { error: 'Missing required payment verification fields.' });
    }

    const adminClient = createClient(supabaseUrl, serviceKey);
    const { data: order, error: orderErr } = await adminClient
      .from('orders')
      .select('id, customer_id, status, payment_method, total_amount')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) {
      return json(404, { error: 'Order not found.' });
    }
    if (order.customer_id !== userData.user.id) {
      return json(403, { error: 'Order does not belong to the signed-in user.' });
    }
    if (order.payment_method === 'cod') {
      return json(409, { error: 'This order is Cash on Delivery.' });
    }

    const { data: paymentRecord } = await adminClient
      .from('payments')
      .select('provider, provider_order_id, status')
      .eq('order_id', orderId)
      .maybeSingle();

    if (!paymentRecord || paymentRecord.provider !== provider || paymentRecord.provider_order_id !== providerOrderId) {
      return json(400, { error: 'Payment session does not match this order.' });
    }

    const expectedSubunits = Math.round(Number(order.total_amount) * 100);
    let verifiedAmount = Number(order.total_amount);
    let currency = 'INR';
    let metadata: Record<string, unknown> = {};

    if (provider === 'razorpay') {
      const keyId = Deno.env.get('RAZORPAY_KEY_ID') ?? '';
      const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET') ?? '';
      if (!keyId || !keySecret) {
        return json(503, { error: 'Razorpay credentials not configured on server.' });
      }
      if (!providerPaymentId || !providerSignature) {
        return json(400, { error: 'Razorpay payment_id and signature are required.' });
      }

      const expectedSig = await hmacSha256Hex(keySecret, `${providerOrderId}|${providerPaymentId}`);
      if (!timingSafeEqual(expectedSig, providerSignature)) {
        return json(400, { error: 'Invalid Razorpay payment signature.' });
      }

      // Cross-check payment status, linked order_id, currency & amount directly with Razorpay API
      const rzpRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(providerPaymentId)}`, {
        headers: { Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}` }
      });
      const rzpPay = await rzpRes.json();
      if (!rzpRes.ok || !['captured', 'authorized'].includes(rzpPay.status)) {
        return json(402, { error: 'Razorpay payment is not captured or authorized.' });
      }
      if (rzpPay.order_id && rzpPay.order_id !== providerOrderId) {
        return json(400, { error: 'Razorpay payment belongs to a different order.' });
      }
      if (Math.round(Number(rzpPay.amount)) !== expectedSubunits) {
        return json(400, { error: 'Razorpay payment amount does not match order total.' });
      }
      if (String(rzpPay.currency || 'INR').toUpperCase() !== 'INR') {
        return json(400, { error: 'Unexpected payment currency.' });
      }

      verifiedAmount = Number(rzpPay.amount) / 100;
      currency = String(rzpPay.currency || 'INR').toUpperCase();
      metadata = { rzp_status: rzpPay.status, method: rzpPay.method };
    } else if (provider === 'stripe') {
      const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
      if (!stripeSecret) {
        return json(503, { error: 'Stripe secret key not configured on server.' });
      }

      const stripeRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(providerOrderId)}`, {
        headers: { Authorization: `Bearer ${stripeSecret}` }
      });
      const session = await stripeRes.json();
      if (!stripeRes.ok || session.payment_status !== 'paid') {
        return json(402, { error: 'Stripe payment has not been completed.' });
      }
      if (session.metadata?.zewa_order_id && session.metadata.zewa_order_id !== orderId) {
        return json(400, { error: 'Stripe session does not match this order.' });
      }
      if (Math.round(Number(session.amount_total)) !== expectedSubunits) {
        return json(400, { error: 'Stripe payment amount does not match order total.' });
      }

      providerPaymentId = String(session.payment_intent || session.id);
      verifiedAmount = Number(session.amount_total) / 100;
      currency = String(session.currency || 'INR').toUpperCase();
      metadata = { stripe_status: session.payment_status };
    } else {
      return json(400, { error: `Unsupported provider: ${provider}` });
    }

    const { data: confirmed, error: confirmErr } = await adminClient.rpc('confirm_order_payment', {
      p_order_id: orderId,
      p_provider: provider,
      p_provider_order_id: providerOrderId,
      p_provider_payment_id: providerPaymentId,
      p_provider_signature: providerSignature || null,
      p_amount: verifiedAmount,
      p_currency: currency,
      p_raw_metadata: metadata
    });

    if (confirmErr) {
      return json(409, { error: confirmErr.message });
    }

    return json(200, confirmed);
  } catch (err) {
    return json(500, { error: err instanceof Error ? err.message : 'Payment verification error.' });
  }
});
