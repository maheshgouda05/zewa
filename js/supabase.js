// ============================================================================
// ZEWA Official Supabase Client Wrapper
// ============================================================================
import { ZEWA_CONFIG, isSupabaseConfigured, getSupabasePublicKey } from './config.js';

const clientsByScope = new Map();

/**
 * Isolates Supabase browser storage per dashboard role so Customer,
 * Restaurant, Delivery, and Admin tabs can stay signed in simultaneously
 * on the same origin without overwriting one another's JWTs.
 */
export function getPageAuthRoleScope() {
  const path = (window.location.pathname || '').toLowerCase();
  if (path.endsWith('/restaurant.html') || path.endsWith('restaurant.html')) return 'restaurant';
  if (path.endsWith('/customer.html') || path.endsWith('customer.html')) return 'customer';
  if (path.endsWith('/delivery.html') || path.endsWith('delivery.html')) return 'delivery';
  if (path === '/admin' || path.startsWith('/admin/') || path.endsWith('/admin.html') || path.endsWith('admin.html')) return 'admin';
  return 'shared';
}

export function getAuthStorageKey(roleScope = getPageAuthRoleScope()) {
  const safeScope = roleScope || 'shared';
  return `zewa-auth-${safeScope}`;
}

export function syncRoleSessionFromShared(role) {
  if (!role) return;
  try {
    const raw = window.localStorage.getItem(getAuthStorageKey('shared'));
    if (raw) {
      window.localStorage.setItem(getAuthStorageKey(role), raw);
    }
  } catch {
    // Ignore storage access errors
  }
}

export function clearMatchingSharedSession(userId) {
  try {
    const sharedKey = getAuthStorageKey('shared');
    const raw = window.localStorage.getItem(sharedKey);
    if (!raw) return;
    if (!userId) {
      window.localStorage.removeItem(sharedKey);
      return;
    }
    const parsed = JSON.parse(raw);
    if (parsed?.user?.id === userId) {
      window.localStorage.removeItem(sharedKey);
    }
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Returns the initialized official Supabase JS client, or null if credentials
 * have not yet been configured in js/config.js.
 */
export function getSupabaseClient(roleScope = getPageAuthRoleScope()) {
  if (!isSupabaseConfigured()) {
    return null;
  }

  const scope = roleScope || 'shared';
  if (clientsByScope.has(scope)) {
    return clientsByScope.get(scope);
  }

  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    throw new Error('Supabase JS library failed to load. Check your network connection.');
  }

  const client = window.supabase.createClient(
    ZEWA_CONFIG.SUPABASE_URL,
    getSupabasePublicKey(),
    {
      auth: {
        storageKey: getAuthStorageKey(scope),
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    }
  );

  clientsByScope.set(scope, client);
  return client;
}

/**
 * Ensures Supabase is ready before running queries; throws a clear error otherwise.
 */
export function requireSupabase(roleScope = getPageAuthRoleScope()) {
  const client = getSupabaseClient(roleScope);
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
