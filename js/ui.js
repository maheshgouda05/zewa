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
