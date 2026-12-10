// ============================================================================
// ZEWA Official Supabase Client Wrapper
// ============================================================================
import { ZEWA_CONFIG, isSupabaseConfigured, getSupabasePublicKey } from './config.js';

let clientInstance = null;

/**
 * Returns the initialized official Supabase JS client, or null if credentials
 * have not yet been configured in js/config.js.
 */
export function getSupabaseClient() {
  if (!isSupabaseConfigured()) {
    return null;
  }

  if (clientInstance) {
    return clientInstance;
  }

  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    throw new Error('Supabase JS library failed to load. Check your network connection.');
  }

  clientInstance = window.supabase.createClient(
    ZEWA_CONFIG.SUPABASE_URL,
    getSupabasePublicKey(),
    {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    }
  );

  return clientInstance;
}

/**
 * Ensures Supabase is ready before running queries; throws a clear error otherwise.
 */
export function requireSupabase() {
  const client = getSupabaseClient();
  if (!client) {
    throw new Error(
      'Supabase is not connected yet. Configure SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in js/config.js.'
    );
  }
  return client;
}

export function renderSupabaseConfigBanner(containerEl) {
  if (!containerEl || isSupabaseConfigured()) return;
  containerEl.innerHTML = `
    <div class="alert alert-warning" role="alert">
      <strong>Supabase setup required:</strong> Connect your Supabase project by adding
      <code>SUPABASE_URL</code> and <code>SUPABASE_PUBLISHABLE_KEY</code> in <code>js/config.js</code>,
      then run <code>supabase/schema.sql</code>, <code>supabase/functions.sql</code>, and
      <code>supabase/policies.sql</code> in the Supabase SQL Editor.
    </div>
  `;
  containerEl.classList.remove('hidden');
}
