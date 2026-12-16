// ============================================================================
// ZEWA Shared UI Helpers
// ============================================================================
import { ZEWA_CONFIG } from './config.js';

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatCurrency(amount) {
  const num = Number(amount || 0);
  if (ZEWA_CONFIG.CURRENCY === 'INR') {
    return '₹' + num.toFixed(2);
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: ZEWA_CONFIG.CURRENCY || 'USD'
  }).format(num);
}

export function formatDateTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function formatMinutesLeft(minutes) {
  const m = Number(minutes || 0);
  if (m <= 0) return 'Closing now';
  if (m < 60) return `${m}m left`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m left` : `${h}h left`;
}

export function statusBadge(status) {
  const s = String(status || '').toLowerCase();
  const map = {
    pending_payment: ['Awaiting Payment', 'badge-warning'],
    confirmed: ['Confirmed', 'badge-info'],
    preparing: ['Preparing', 'badge-info'],
    ready_for_pickup: ['Ready for Pickup', 'badge-warning'],
    assigned: ['Partner Assigned', 'badge-info'],
    picked_up: ['Picked Up', 'badge-info'],
    out_for_delivery: ['Out for Delivery', 'badge-info'],
    delivered: ['Delivered', 'badge-success'],
    completed: ['Completed', 'badge-success'],
    cancelled: ['Cancelled', 'badge-danger'],
    no_show: ['No-Show', 'badge-danger'],
    expired: ['Expired', 'badge-neutral'],
    offered: ['Offered', 'badge-warning'],
    accepted: ['Accepted', 'badge-info'],
    rejected: ['Rejected', 'badge-danger'],
    open: ['Open Report', 'badge-warning'],
    active: ['Active Restriction', 'badge-danger'],
    resolved: ['Resolved', 'badge-success'],
    dismissed: ['Dismissed', 'badge-neutral']
  };
  const [label, cls] = map[s] || [status || 'Unknown', 'badge-neutral'];
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

function ensureToastStack() {
  let stack = document.getElementById('toast-container');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toast-container';
    stack.className = 'toast-container';
    document.body.appendChild(stack);
  }
  return stack;
}

export function showToast(message, type = 'info', durationMs = 4200) {
  const stack = ensureToastStack();
  const key = `${type}:${message}`;
  stack.querySelectorAll('.toast').forEach((existing) => {
    if (existing.dataset.toastKey === key) {
      existing.remove();
    }
  });

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.dataset.toastKey = key;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="toast-close" aria-label="Close">&times;</button>
  `;
  toast.querySelector('.toast-close').addEventListener('click', () => toast.remove());
  stack.appendChild(toast);
  if (durationMs > 0) {
    setTimeout(() => toast.remove(), durationMs);
  }
}

export function setAlert(el, message, type = 'info') {
  if (!el) return;
  if (!message) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  el.innerHTML = `<div class="alert alert-${escapeHtml(type)}">${escapeHtml(message)}</div>`;
  el.classList.remove('hidden');
}

export function getLocalhostUrlIfBlockedOrigin() {
  if (typeof window === 'undefined' || window.isSecureContext !== false) {
    return null;
  }
  const host = (window.location.hostname || '').toLowerCase();
  if (!['::', '[::]', '0.0.0.0'].includes(host)) {
    return null;
  }
  const portPart = window.location.port ? `:${window.location.port}` : '';
  return `${window.location.protocol}//localhost${portPart}${window.location.pathname}${window.location.search}`;
}

export function getBrowserLocation() {
  return new Promise((resolve, reject) => {
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      const localhostUrl = getLocalhostUrlIfBlockedOrigin();
      if (localhostUrl) {
        const shouldSwitch = window.confirm(
          `Chrome blocks browser GPS on ${window.location.origin}.\n\n` +
          `Click OK to open ${localhostUrl} so browser GPS works (you will sign in once on localhost).`
        );
        if (shouldSwitch) {
          window.location.href = localhostUrl;
          return;
        }
        reject(new Error(`Open ${localhostUrl} or HTTPS to enable browser GPS.`));
        return;
      }
      reject(new Error(
        `Browser GPS requires HTTPS or http://localhost (blocked on ${window.location.origin}).`
      ));
      return;
    }
    if (!navigator.geolocation) {
      reject(new Error('Geolocation is not supported by your browser.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({
        latitude: Number(pos.coords.latitude.toFixed(6)),
        longitude: Number(pos.coords.longitude.toFixed(6))
      }),
      (err) => {
        const msg = err.code === 1
          ? 'Location permission was denied. Please enable location access in your browser.'
          : 'Unable to determine current location.';
        reject(new Error(msg));
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  });
}

export function wireTabs(container = document) {
  const buttons = container.querySelectorAll('.tab-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.tab;
      const tabGroup = btn.closest('.tabs');
      if (tabGroup) {
        tabGroup.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      }
      btn.classList.add('active');
      container.querySelectorAll('.tab-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.id === targetId);
      });
    });
  });
}

let networkWatcherInitialized = false;

export function initNetworkStatusWatcher() {
  if (networkWatcherInitialized || typeof window === 'undefined') return;
  networkWatcherInitialized = true;

  window.addEventListener('offline', () => {
    showToast('You appear to be offline. Reconnect to load or update live orders.', 'warning', 7000);
  });
  window.addEventListener('online', () => {
    showToast('Internet connection restored.', 'success', 3200);
  });
}

export function formatFriendlyError(err, fallback = 'Something went wrong. Please try again.') {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'No internet connection. Please reconnect and try again.';
  }
  const raw = typeof err === 'string' ? err : (err?.message || err?.error_description || '');
  if (!raw) return fallback;

  const lower = raw.toLowerCase();
  if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed')) {
    return 'Unable to reach ZEWA servers. Check your internet connection and try again.';
  }
  if (lower.includes('jwt expired') || lower.includes('invalid jwt') || lower.includes('session_not_found')) {
    return 'Your session has expired. Please sign in again.';
  }
  if (lower.includes('invalid login credentials')) {
    return 'Incorrect email or password. Please check your credentials and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address before signing in.';
  }
  if (lower.includes('user already registered')) {
    return 'An account with this email already exists. Please sign in instead.';
  }
  if (lower.includes('row-level security')) {
    return 'You do not have permission to perform this action.';
  }
  return raw;
}

export async function withButtonLock(triggerBtn, busyLabel, fn) {
  if (triggerBtn?.disabled) return undefined;
  const container = triggerBtn?.closest('.order-actions, .order-card, form') || null;
  const groupBtns = container
    ? Array.from(container.querySelectorAll('button')).filter((b) => b === triggerBtn || !b.disabled)
    : (triggerBtn ? [triggerBtn] : []);
  const prevText = triggerBtn ? triggerBtn.textContent : '';

  groupBtns.forEach((b) => {
    b.disabled = true;
  });
  if (triggerBtn && busyLabel) {
    triggerBtn.textContent = busyLabel;
  }

  try {
    return await fn();
  } finally {
    groupBtns.forEach((b) => {
      if (b.isConnected) b.disabled = false;
    });
    if (triggerBtn && triggerBtn.isConnected && busyLabel) {
      triggerBtn.textContent = prevText;
    }
  }
}

const ZEWA_THEME_KEY = 'zewa-theme';
let themeStorageBound = false;

export function getStoredTheme() {
  try {
    const saved = window.localStorage?.getItem(ZEWA_THEME_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function updateThemeToggleButtons(theme) {
  const isDark = theme === 'dark';
  const label = isDark ? 'Light Mode' : 'Dark Mode';
  const title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
  const iconSvg = isDark
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

  document.querySelectorAll('[data-theme-toggle], #theme-toggle-btn').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(isDark));
    btn.setAttribute('aria-label', title);
    btn.setAttribute('title', title);
    btn.innerHTML = `${iconSvg}<span class="theme-toggle-label">${label}</span>`;
  });
}

export function applyTheme(theme, { persist = true } = {}) {
  const next = theme === 'dark' ? 'dark' : 'light';
  if (typeof document !== 'undefined' && document.documentElement) {
    if (next === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }
  if (persist) {
    try {
      window.localStorage?.setItem(ZEWA_THEME_KEY, next);
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }
  if (typeof document !== 'undefined') {
    updateThemeToggleButtons(next);
  }
  return next;
}

export function initThemeToggle() {
  const current = applyTheme(getStoredTheme(), { persist: false });

  if (typeof document !== 'undefined') {
    let existing = document.getElementById('theme-toggle-btn');
    if (!existing) {
      const targetContainer =
        document.querySelector('.admin-topbar-right') ||
        document.querySelector('.nav-actions');
      if (targetContainer) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'theme-toggle-btn';
        btn.className = 'btn btn-secondary btn-sm theme-toggle-btn';
        btn.setAttribute('data-theme-toggle', 'true');
        targetContainer.prepend(btn);
        existing = btn;
      }
    }

    document.querySelectorAll('[data-theme-toggle], #theme-toggle-btn').forEach((btn) => {
      if (btn.dataset.themeBound === 'true') return;
      btn.dataset.themeBound = 'true';
      btn.addEventListener('click', () => {
        const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        applyTheme(next);
      });
    });

    updateThemeToggleButtons(current);
  }

  if (typeof window !== 'undefined' && !themeStorageBound) {
    themeStorageBound = true;
    window.addEventListener('storage', (event) => {
      if (event.key === ZEWA_THEME_KEY) {
        applyTheme(event.newValue === 'dark' ? 'dark' : 'light', { persist: false });
      }
    });
  }

  return current;
}

export function isValidCoordinatePair(lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return false;
  if (lat === '' || lon === '') return false;
  const la = Number(lat);
  const lo = Number(lon);
  return Number.isFinite(la) && Number.isFinite(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180 && (la !== 0 || lo !== 0);
}

export function parseGoogleMapsOrCoords(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  const patterns = [
    /@(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
    /[?&](?:q|query|ll|center|destination|saddr|daddr)=(-?\d+(?:\.\d+)?)\s*(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i,
    /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/
  ];

  for (const re of patterns) {
    const match = raw.match(re);
    if (!match) continue;
    const lat = Number(match[1]);
    const lon = Number(match[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return {
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lon.toFixed(6))
      };
    }
  }
  return null;
}

export function buildGoogleMapsSearchUrl(lat, lon, address = '') {
  if (isValidCoordinatePair(lat, lon)) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${Number(lat)},${Number(lon)}`)}`;
  }
  const cleanAddr = String(address || '').trim();
  return cleanAddr
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleanAddr)}`
    : null;
}

export function buildGoogleMapsDirectionsUrl({
  originLat = null,
  originLon = null,
  destLat = null,
  destLon = null,
  destAddress = '',
  waypointLat = null,
  waypointLon = null,
  travelMode = 'driving'
} = {}) {
  const destination = isValidCoordinatePair(destLat, destLon)
    ? `${Number(destLat)},${Number(destLon)}`
    : String(destAddress || '').trim();
  if (!destination) return null;

  const params = new URLSearchParams({ api: '1', destination });
  if (isValidCoordinatePair(originLat, originLon)) {
    params.set('origin', `${Number(originLat)},${Number(originLon)}`);
  }
  if (isValidCoordinatePair(waypointLat, waypointLon)) {
    params.set('waypoints', `${Number(waypointLat)},${Number(waypointLon)}`);
  }
  if (['driving', 'walking', 'bicycling', 'transit'].includes(travelMode)) {
    params.set('travelmode', travelMode);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function buildGoogleMapsEmbedUrl({
  originLat = null,
  originLon = null,
  destLat = null,
  destLon = null,
  destAddress = '',
  zoom = 15
} = {}) {
  const dest = isValidCoordinatePair(destLat, destLon)
    ? `${Number(destLat)},${Number(destLon)}`
    : String(destAddress || '').trim();
  if (!dest) return null;

  if (isValidCoordinatePair(originLat, originLon)) {
    return `https://maps.google.com/maps?saddr=${encodeURIComponent(`${Number(originLat)},${Number(originLon)}`)}&daddr=${encodeURIComponent(dest)}&output=embed`;
  }
  return `https://maps.google.com/maps?q=${encodeURIComponent(dest)}&z=${zoom}&output=embed`;
}
