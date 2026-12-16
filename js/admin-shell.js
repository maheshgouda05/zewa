// ============================================================================
// ZEWA Admin Portal Shell, Navigation & Authorization Guard
// ============================================================================
import { requireRoleSession, signOutUser } from './auth.js?v=7';
import { showToast, escapeHtml, formatFriendlyError, initThemeToggle } from './ui.js?v=6';

const NAV_ITEMS = [
  { key: 'overview', label: 'Overview', href: '/admin/', icon: 'grid' },
  { key: 'customers', label: 'Customers', href: '/admin/customers/', icon: 'users' },
  { key: 'restaurants', label: 'Restaurants', href: '/admin/restaurants/', icon: 'store' },
  { key: 'food', label: 'Food Listings', href: '/admin/food/', icon: 'box' },
  { key: 'orders', label: 'Orders', href: '/admin/orders/', icon: 'receipt' },
  { key: 'delivery', label: 'Delivery Partners', href: '/admin/delivery/', icon: 'truck' },
  { key: 'discounts', label: 'Discounts', href: '/admin/discounts/', icon: 'tag' },
  { key: 'reports', label: 'Reports', href: '/admin/reports/', icon: 'chart' },
  { key: 'settings', label: 'Settings', href: '/admin/settings/', icon: 'shield' }
];

function navSvg(name) {
  const paths = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    store: '<path d="M3 9l2-5h14l2 5"/><path d="M4 9v11h16V9"/><path d="M9 20v-6h6v6"/>',
    box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3.3 7L12 12l8.7-5"/><path d="M12 22V12"/>',
    receipt: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2V3z"/><path d="M9 8h6"/><path d="M9 12h6"/><path d="M9 16h4"/>',
    truck: '<rect x="1" y="3" width="15" height="13" rx="1"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>',
    tag: '<path d="M20.59 13.41L13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/>',
    chart: '<path d="M3 3v18h18"/><rect x="7" y="10" width="3" height="7"/><rect x="12" y="6" width="3" height="11"/><rect x="17" y="13" width="3" height="4"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'
  };
  return `<svg class="admin-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

export function renderAdminSidebar(activeKey, profile) {
  const sidebar = document.getElementById('admin-sidebar');
  if (!sidebar) return;

  const linksHtml = NAV_ITEMS.map((item) => {
    const activeCls = item.key === activeKey ? 'active' : '';
    return `<a class="admin-nav-link ${activeCls}" href="${item.href}">${navSvg(item.icon)}<span>${item.label}</span></a>`;
  }).join('');

  sidebar.innerHTML = `
    <div class="admin-sidebar-brand">
      <a class="admin-brand-link" href="/admin/">
        <img src="/assets/icons/zewa-mark.svg" alt="ZEWA">
        <span>ZEWA ADMIN</span>
      </a>
      <button id="admin-sidebar-close" class="admin-sidebar-close" type="button" aria-label="Close navigation">&times;</button>
    </div>
    <nav class="admin-nav" aria-label="Admin sections">
      ${linksHtml}
      <div class="admin-nav-divider"></div>
      <button id="admin-logout-btn" class="admin-nav-logout" type="button">
        ${navSvg('logout')}
        <span>Logout</span>
      </button>
    </nav>
    <div class="admin-sidebar-foot">
      <div><strong>${escapeHtml(profile.full_name)}</strong></div>
      <div>${profile.is_super_admin ? 'Super Administrator' : 'Administrator'}</div>
    </div>
  `;

  const backdrop = document.getElementById('admin-sidebar-backdrop');
  const openBtn = document.getElementById('admin-menu-btn');
  const closeBtn = document.getElementById('admin-sidebar-close');

  const setOpen = (open) => {
    sidebar.classList.toggle('open', open);
    backdrop?.classList.toggle('open', open);
  };

  openBtn?.addEventListener('click', () => setOpen(true));
  closeBtn?.addEventListener('click', () => setOpen(false));
  backdrop?.addEventListener('click', () => setOpen(false));

  document.getElementById('admin-logout-btn')?.addEventListener('click', () => {
    signOutUser('/admin/login/');
  });
}

export async function initAdminShell(activeKey) {
  initThemeToggle();
  const session = await requireRoleSession(['admin'], document.getElementById('config-banner'));
  if (!session) return null;

  renderAdminSidebar(activeKey, session.profile);

  const userEl = document.getElementById('admin-topbar-user');
  if (userEl) {
    userEl.textContent = session.profile.email;
  }

  return session;
}

export function openAdminModal(title, bodyHtml) {
  let backdrop = document.getElementById('admin-detail-modal');
  if (!backdrop) {
    backdrop = document.createElement('div');
    backdrop.id = 'admin-detail-modal';
    backdrop.className = 'admin-modal-backdrop hidden';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.innerHTML = `
      <div class="admin-modal-box">
        <div class="admin-modal-head">
          <h2 id="admin-modal-title"></h2>
          <button id="admin-modal-close" class="btn btn-ghost btn-sm" type="button" aria-label="Close">&times;</button>
        </div>
        <div id="admin-modal-body"></div>
      </div>
    `;
    document.body.appendChild(backdrop);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
    backdrop.querySelector('#admin-modal-close').addEventListener('click', () => {
      backdrop.classList.add('hidden');
    });
  }

  document.getElementById('admin-modal-title').textContent = title;
  document.getElementById('admin-modal-body').innerHTML = bodyHtml;
  backdrop.classList.remove('hidden');
  return backdrop;
}

export function closeAdminModal() {
  document.getElementById('admin-detail-modal')?.classList.add('hidden');
}

export function handleAdminError(err, fallback) {
  showToast(formatFriendlyError(err, fallback), 'error');
}
