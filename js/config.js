// ============================================================================
// ZEWA Configuration
// Fill in your public Supabase Project URL and Anon Key from:
// Supabase Dashboard -> Project Settings -> API
// NEVER place your Supabase service_role key or payment secret keys here.
// ============================================================================

export const ZEWA_CONFIG = {
  SUPABASE_URL: 'https://uvfxwpsnaxpacuubakdw.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_ff5cMGHC2UJSW77dIBkP0g_dL3I4-VN',

  // Payment Gateway Configuration ('razorpay' or 'stripe')
  // Only the public publishable key goes here; secret verification runs in
  // Supabase Edge Functions (supabase/edge-functions/*).
  PAYMENT_PROVIDER: 'razorpay',
  PAYMENT_PUBLIC_KEY: '',
  CURRENCY: 'INR',

  // Marketplace Rules (enforced server-side in PostgreSQL as well)
  MAX_ITEMS_PER_ORDER: 2,
  RESERVATION_TIMEOUT_MINUTES: 10,
  FOOD_IMAGES_BUCKET: 'food-images'
};

export function getSupabasePublicKey() {
  return (ZEWA_CONFIG.SUPABASE_PUBLISHABLE_KEY || ZEWA_CONFIG.SUPABASE_ANON_KEY || '').trim();
}

export function isSupabaseConfigured() {
  const url = (ZEWA_CONFIG.SUPABASE_URL || '').trim();
  const key = getSupabasePublicKey();
  return (
    url.startsWith('https://') &&
    !url.includes('YOUR_SUPABASE_URL') &&
    key.length > 20 &&
    !key.includes('YOUR_SUPABASE_PUBLISHABLE_KEY') &&
    !key.includes('YOUR_SUPABASE_ANON_KEY')
  );
}

export function isPaymentConfigured() {
  const provider = (ZEWA_CONFIG.PAYMENT_PROVIDER || '').toLowerCase();
  const key = (ZEWA_CONFIG.PAYMENT_PUBLIC_KEY || '').trim();
  return (provider === 'razorpay' || provider === 'stripe') && key.length > 8;
}
