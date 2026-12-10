// ============================================================================
// ZEWA Admin Dashboard
// ============================================================================
import { requireRoleSession, bindSignOutButton } from './auth.js?v=5';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  wireTabs,
  formatFriendlyError,
  withButtonLock
} from './ui.js?v=5';

let sb = null;

async function loadStats() {
  const { data, error } = await sb.rpc('admin_get_dashboard_stats');
  if (error) throw error;

  document.getElementById('stat-users').textContent = data.total_users ?? 0;
  document.getElementById('stat-users-sub').textContent =
    `${data.restaurants_count ?? 0} kitchens • ${data.delivery_partners_count ?? 0} delivery (${data.online_partners_count ?? 0} online)`;
  document.getElementById('stat-orders').textContent =
    `${data.active_orders ?? 0} / ${data.completed_orders ?? 0}`;
  document.getElementById('stat-portions').textContent = `${data.portions_saved ?? 0} portions rescued`;
  document.getElementById('stat-cancelled').textContent = data.cancelled_orders ?? 0;
  document.getElementById('stat-reports-sub').textContent = `${data.open_misuse_reports ?? 0} open/active restrictions`;
  document.getElementById('stat-revenue').textContent = formatCurrency(data.verified_revenue ?? 0);
  document.getElementById('stat-listings-sub').textContent = `${data.active_food_items ?? 0} live food listings`;
}

async function loadOrders() {
  const { data, error } = await sb
    .from('orders')
    .select(`
      *,
      customer:profiles!orders_customer_id_fkey(full_name, email),
      restaurant:restaurants(name)
    `)
    .order('created_at', { ascending: false })
    .limit(200);

  if (error) throw error;
  const rows = data || [];

  const activeCompleted = rows.filter((o) => !['cancelled', 'no_show', 'expired'].includes(o.status));
  const cancelled = rows.filter((o) => ['cancelled', 'no_show', 'expired'].includes(o.status));

  renderOrdersTable(document.getElementById('admin-orders-wrap'), activeCompleted, 'No active or completed orders yet.');
  renderOrdersTable(document.getElementById('admin-cancelled-wrap'), cancelled, 'No cancelled, expired, or no-show orders.');
}

function renderOrdersTable(el, rows, emptyMsg) {
  if (rows.length === 0) {
    el.className = 'empty-box';
    el.textContent = emptyMsg;
    return;
  }

  el.className = 'table-wrap';
  el.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Order ID</th>
          <th>Customer</th>
          <th>Kitchen</th>
          <th>Items</th>
          <th>Amount</th>
          <th>Status</th>
          <th>Reason / Created</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((o) => `
          <tr>
            <td><strong>${escapeHtml(o.order_code)}</strong></td>
            <td>${escapeHtml(o.customer?.full_name || '—')}<br><span class="help-text">${escapeHtml(o.customer?.email || '')}</span></td>
            <td>${escapeHtml(o.restaurant?.name || '—')}</td>
            <td class="num">${o.total_items} (${escapeHtml(o.fulfillment_type)})</td>
            <td class="num">${formatCurrency(o.total_amount)}</td>
            <td>${statusBadge(o.status)}</td>
            <td>
              ${o.cancellation_reason ? `<div>${escapeHtml(o.cancellation_reason)}</div>` : ''}
              <span class="help-text">${escapeHtml(formatDateTime(o.created_at))}</span>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

async function loadMisuseReports() {
  const wrap = document.getElementById('admin-misuse-wrap');
  const { data, error } = await sb
    .from('user_restrictions')
    .select(`
      *,
      target:profiles!user_restrictions_user_id_fkey(full_name, email, role, no_show_count, cancellation_count),
      reporter:profiles!user_restrictions_reported_by_fkey(full_name)
    `)
    .order('created_at', { ascending: false })
    .limit(150);

  if (error) throw error;
  const rows = data || [];

  if (rows.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No misuse reports or restrictions recorded.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>User</th>
          <th>Reason</th>
          <th>Type</th>
          <th>Status</th>
          <th>Until</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r) => `
          <tr>
            <td>
              <strong>${escapeHtml(r.target?.full_name || 'User')}</strong> (${escapeHtml(r.target?.role || '')})<br>
              <span class="help-text">${escapeHtml(r.target?.email || '')} • No-shows: ${r.target?.no_show_count ?? 0}, Cancels: ${r.target?.cancellation_count ?? 0}</span>
            </td>
            <td>
              ${escapeHtml(r.reason)}<br>
              <span class="help-text">Reported by: ${escapeHtml(r.reporter?.full_name || 'System')}</span>
            </td>
            <td>${escapeHtml(r.restriction_type.replaceAll('_', ' '))}</td>
            <td>${statusBadge(r.status)}</td>
            <td>${r.restricted_until ? escapeHtml(formatDateTime(r.restricted_until)) : '—'}</td>
            <td>
              <div style="display:flex; flex-wrap:wrap; gap:6px;">
                <button class="btn btn-amber btn-sm js-ban-24" data-id="${escapeHtml(r.id)}" type="button">24h Ban</button>
                <button class="btn btn-danger btn-sm js-suspend" data-id="${escapeHtml(r.id)}" type="button">Suspend</button>
                <button class="btn btn-secondary btn-sm js-resolve" data-id="${escapeHtml(r.id)}" type="button">Resolve</button>
                <button class="btn btn-ghost btn-sm js-dismiss" data-id="${escapeHtml(r.id)}" type="button">Dismiss</button>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-ban-24').forEach((b) =>
    b.addEventListener('click', () => manageRestriction(b.dataset.id, 'enforce', 'temp_purchase_ban', 24, b))
  );
  wrap.querySelectorAll('.js-suspend').forEach((b) =>
    b.addEventListener('click', () => {
      if (!window.confirm('Suspend this user account completely?')) return;
      manageRestriction(b.dataset.id, 'enforce', 'account_suspended', null, b);
    })
  );
  wrap.querySelectorAll('.js-resolve').forEach((b) =>
    b.addEventListener('click', () => manageRestriction(b.dataset.id, 'resolve', null, null, b))
  );
  wrap.querySelectorAll('.js-dismiss').forEach((b) =>
    b.addEventListener('click', () => manageRestriction(b.dataset.id, 'dismiss', null, null, b))
  );
}

async function manageRestriction(id, action, type, hours, triggerBtn = null) {
  await withButtonLock(triggerBtn, 'Saving...', async () => {
    try {
      const { error } = await sb.rpc('admin_manage_restriction', {
        p_restriction_id: id,
        p_action: action,
        p_restriction_type: type || 'temp_purchase_ban',
        p_hours: hours || 24,
        p_notes: null
      });
      if (error) throw error;
      showToast('Restriction updated.', 'success');
      await Promise.all([loadStats(), loadMisuseReports(), loadUsers()]);
    } catch (err) {
      showToast(formatFriendlyError(err, 'Unable to update restriction.'), 'error');
    }
  });
}

async function loadUsers() {
  const wrap = document.getElementById('admin-users-wrap');
  const { data, error } = await sb
    .from('profiles')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(200);

  if (error) throw error;
  const rows = data || [];
  if (rows.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No registered users.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Name</th>
          <th>Email &amp; Phone</th>
          <th>Role</th>
          <th>Status</th>
          <th>No-Shows / Cancels / Reports</th>
          <th>Joined</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((u) => `
          <tr>
            <td><strong>${escapeHtml(u.full_name)}</strong></td>
            <td>${escapeHtml(u.email)}<br><span class="help-text">${escapeHtml(u.phone || '—')}</span></td>
            <td><span class="badge badge-neutral">${escapeHtml(u.role)}</span></td>
            <td>${u.is_active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-danger">Suspended</span>'}</td>
            <td class="num">${u.no_show_count} / ${u.cancellation_count} / ${u.misuse_reports_count}</td>
            <td>${escapeHtml(formatDateTime(u.created_at))}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

async function loadPartnersDirectory() {
  const restWrap = document.getElementById('admin-restaurants-wrap');
  const delivWrap = document.getElementById('admin-delivery-wrap');

  const [restRes, delivRes] = await Promise.all([
    sb.from('restaurants').select('*, owner:profiles(full_name, email)').order('created_at', { ascending: false }),
    sb.from('delivery_partners').select('*, user:profiles(full_name, email, phone)').order('created_at', { ascending: false })
  ]);

  if (restRes.error) throw restRes.error;
  if (delivRes.error) throw delivRes.error;

  const rests = restRes.data || [];
  if (rests.length === 0) {
    restWrap.className = 'empty-box';
    restWrap.textContent = 'No registered kitchens yet.';
  } else {
    restWrap.className = 'table-wrap';
    restWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Kitchen</th><th>Type</th><th>Owner</th><th>Address</th><th>Status</th></tr>
        </thead>
        <tbody>
          ${rests.map((r) => `
            <tr>
              <td><strong>${escapeHtml(r.name)}</strong></td>
              <td>${escapeHtml(r.business_type.replace('_', ' '))}</td>
              <td>${escapeHtml(r.owner?.full_name || '')}<br><span class="help-text">${escapeHtml(r.owner?.email || '')}</span></td>
              <td>${escapeHtml(r.address)}</td>
              <td>${r.is_open ? '<span class="badge badge-success">Open</span>' : '<span class="badge badge-neutral">Closed</span>'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  const partners = delivRes.data || [];
  if (partners.length === 0) {
    delivWrap.className = 'empty-box';
    delivWrap.textContent = 'No registered delivery partners yet.';
  } else {
    delivWrap.className = 'table-wrap';
    delivWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Partner</th><th>Vehicle</th><th>Availability</th><th>Completed / Rejected</th></tr>
        </thead>
        <tbody>
          ${partners.map((p) => `
            <tr>
              <td><strong>${escapeHtml(p.user?.full_name || '')}</strong><br><span class="help-text">${escapeHtml(p.user?.phone || p.user?.email || '')}</span></td>
              <td>${escapeHtml(p.vehicle_type)} ${p.vehicle_number ? `(${escapeHtml(p.vehicle_number)})` : ''}</td>
              <td>${p.active_order_id ? '<span class="badge badge-info">On Delivery</span>' : (p.is_available ? '<span class="badge badge-success">Online</span>' : '<span class="badge badge-neutral">Offline</span>')}</td>
              <td class="num">${p.completed_deliveries} / ${p.rejected_assignments}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }
}

async function refreshAll() {
  try {
    await Promise.all([
      loadStats(),
      loadOrders(),
      loadMisuseReports(),
      loadUsers(),
      loadPartnersDirectory()
    ]);
  } catch (err) {
    showToast(formatFriendlyError(err, 'Failed to load admin metrics.'), 'error');
  }
}

async function init() {
  const session = await requireRoleSession(['admin'], document.getElementById('config-banner'));
  if (!session) return;

  sb = session.sb;
  document.getElementById('nav-user-name').textContent = session.profile.full_name;
  wireTabs(document);
  bindSignOutButton(document.getElementById('signout-btn'));
  document.getElementById('refresh-admin-btn').addEventListener('click', refreshAll);

  await refreshAll();
}

init();
