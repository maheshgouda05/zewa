// ============================================================================
// ZEWA Admin – Customer Management (/admin/customers)
// ============================================================================
import { initAdminShell, openAdminModal, handleAdminError } from '../admin-shell.js?v=1';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  withButtonLock
} from '../ui.js?v=5';

let sb = null;
let customers = [];

function isTempSuspended(u) {
  return u.suspended_until && new Date(u.suspended_until).getTime() > Date.now();
}

function renderStatusBadge(u) {
  if (!u.is_active) return '<span class="badge badge-danger">Suspended</span>';
  if (isTempSuspended(u)) return `<span class="badge badge-warning">Temp Suspended until ${escapeHtml(formatDateTime(u.suspended_until))}</span>`;
  if (u.no_show_count >= 3 || u.cancellation_count >= 4 || u.misuse_reports_count > 0) {
    return '<span class="badge badge-warning">Flagged / History</span>';
  }
  return '<span class="badge badge-success">Active</span>';
}

function renderCustomers() {
  const wrap = document.getElementById('customers-table-wrap');
  const query = document.getElementById('cust-search').value.trim().toLowerCase();
  const statusFilter = document.getElementById('cust-status-filter').value;

  const filtered = customers.filter((u) => {
    const matchesSearch = !query
      || u.full_name.toLowerCase().includes(query)
      || u.email.toLowerCase().includes(query)
      || u.id.toLowerCase().includes(query);

    const suspended = !u.is_active || isTempSuspended(u);
    const flagged = u.no_show_count > 0 || u.cancellation_count > 0 || u.misuse_reports_count > 0;

    if (statusFilter === 'active' && suspended) return false;
    if (statusFilter === 'suspended' && !suspended) return false;
    if (statusFilter === 'restricted' && !flagged && !suspended) return false;
    return matchesSearch;
  });

  if (filtered.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No customer accounts match your filters.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Customer</th>
          <th>Email &amp; Phone</th>
          <th>Status</th>
          <th>Cancels / No-Shows / Reports</th>
          <th>Joined</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((u) => {
          const isRestrictedOrSuspended = !u.is_active || isTempSuspended(u);
          return `
            <tr>
              <td>
                <strong>${escapeHtml(u.full_name)}</strong><br>
                <span class="help-text num">${escapeHtml(u.id.slice(0, 8))}</span>
              </td>
              <td>${escapeHtml(u.email)}<br><span class="help-text">${escapeHtml(u.phone || '—')}</span></td>
              <td class="admin-nowrap">${renderStatusBadge(u)}</td>
              <td class="num admin-nowrap">${u.cancellation_count} / ${u.no_show_count} / ${u.misuse_reports_count}</td>
              <td class="admin-nowrap">${escapeHtml(formatDateTime(u.created_at))}</td>
              <td>
                <div class="admin-actions-cell">
                  <button class="btn btn-secondary btn-sm js-view-cust" data-id="${escapeHtml(u.id)}" type="button">Inspect</button>
                  ${isRestrictedOrSuspended
                    ? `<button class="btn btn-primary btn-sm js-reactivate-cust" data-id="${escapeHtml(u.id)}" type="button">Reactivate</button>`
                    : `<button class="btn btn-amber btn-sm js-temp-suspend" data-id="${escapeHtml(u.id)}" type="button">24h Ban</button>
                       <button class="btn btn-danger btn-sm js-suspend-cust" data-id="${escapeHtml(u.id)}" type="button">Suspend</button>`}
                </div>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-view-cust').forEach((btn) =>
    btn.addEventListener('click', () => inspectCustomer(btn.dataset.id, btn))
  );
  wrap.querySelectorAll('.js-temp-suspend').forEach((btn) =>
    btn.addEventListener('click', () => updateCustomerStatus(btn.dataset.id, false, 24, btn))
  );
  wrap.querySelectorAll('.js-suspend-cust').forEach((btn) =>
    btn.addEventListener('click', () => updateCustomerStatus(btn.dataset.id, false, null, btn))
  );
  wrap.querySelectorAll('.js-reactivate-cust').forEach((btn) =>
    btn.addEventListener('click', () => updateCustomerStatus(btn.dataset.id, true, null, btn))
  );
}

async function updateCustomerStatus(userId, activate, hours, triggerBtn) {
  let reason = 'Reactivated by administrator';
  if (!activate) {
    const label = hours ? `temporarily suspend this customer for ${hours} hours` : 'suspend this customer account';
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    const input = window.prompt('Enter suspension reason:', 'Policy violation / repeated misuse');
    if (input === null || !input.trim()) {
      showToast('A reason is required to suspend an account.', 'warning');
      return;
    }
    reason = input.trim();
  } else if (!window.confirm('Reactivate this customer account?')) {
    return;
  }

  await withButtonLock(triggerBtn, 'Updating...', async () => {
    try {
      const { error } = await sb.rpc('admin_set_user_status', {
        p_user_id: userId,
        p_is_active: activate,
        p_hours: hours,
        p_reason: reason
      });
      if (error) throw error;
      showToast(activate ? 'Customer account reactivated.' : 'Customer account suspended.', 'success');
      await loadCustomers();
    } catch (err) {
      handleAdminError(err, 'Unable to update customer status.');
    }
  });
}

async function inspectCustomer(userId, triggerBtn) {
  const user = customers.find((c) => c.id === userId);
  if (!user) return;

  await withButtonLock(triggerBtn, 'Loading...', async () => {
    try {
      const [ordersRes, restrictionsRes] = await Promise.all([
        sb.from('orders')
          .select('id, order_code, status, total_amount, total_items, fulfillment_type, cancellation_reason, created_at, restaurant:restaurants(name)')
          .eq('customer_id', userId)
          .order('created_at', { ascending: false })
          .limit(30),
        sb.from('user_restrictions')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(20)
      ]);
      if (ordersRes.error) throw ordersRes.error;
      if (restrictionsRes.error) throw restrictionsRes.error;

      const custOrders = ordersRes.data || [];
      const cancellations = custOrders.filter((o) => ['cancelled', 'no_show', 'expired'].includes(o.status));
      const restrictions = restrictionsRes.data || [];

      const html = `
        <div class="admin-kv-grid">
          <div><div class="help-text">Customer ID</div><strong class="num">${escapeHtml(user.id)}</strong></div>
          <div><div class="help-text">Email</div><strong>${escapeHtml(user.email)}</strong></div>
          <div><div class="help-text">Phone</div><strong>${escapeHtml(user.phone || '—')}</strong></div>
          <div><div class="help-text">Status</div>${renderStatusBadge(user)}</div>
          <div><div class="help-text">Address</div><span>${escapeHtml(user.address_text || 'Not saved')}</span></div>
          <div><div class="help-text">Suspension Note</div><span>${escapeHtml(user.suspension_reason || 'None')}</span></div>
        </div>

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Order History (${custOrders.length})</h3>
        ${custOrders.length === 0
          ? '<div class="empty-box" style="margin-bottom:14px;">No orders placed by this customer.</div>'
          : `<div class="table-wrap" style="margin-bottom:16px;"><table>
              <thead><tr><th>Order</th><th>Kitchen</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
              <tbody>
                ${custOrders.map((o) => `
                  <tr>
                    <td><strong>${escapeHtml(o.order_code)}</strong></td>
                    <td>${escapeHtml(o.restaurant?.name || '—')}</td>
                    <td class="num">${formatCurrency(o.total_amount)} (${o.total_items})</td>
                    <td>${statusBadge(o.status)}</td>
                    <td>${escapeHtml(formatDateTime(o.created_at))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Cancellation &amp; Restriction History (${cancellations.length} cancellations, ${restrictions.length} reports)</h3>
        ${cancellations.length === 0 && restrictions.length === 0
          ? '<div class="empty-box">No cancellations or misuse restrictions recorded.</div>'
          : `<div class="table-wrap"><table>
              <thead><tr><th>Type</th><th>Reason / Details</th><th>Status</th><th>Date</th></tr></thead>
              <tbody>
                ${cancellations.map((c) => `
                  <tr>
                    <td>Order ${escapeHtml(c.order_code)}</td>
                    <td>${escapeHtml(c.cancellation_reason || 'Cancelled')}</td>
                    <td>${statusBadge(c.status)}</td>
                    <td>${escapeHtml(formatDateTime(c.created_at))}</td>
                  </tr>
                `).join('')}
                ${restrictions.map((r) => `
                  <tr>
                    <td>${escapeHtml(r.restriction_type.replaceAll('_', ' '))}</td>
                    <td>${escapeHtml(r.reason)}</td>
                    <td>${statusBadge(r.status)}</td>
                    <td>${escapeHtml(formatDateTime(r.created_at))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}
      `;

      openAdminModal(`Customer: ${user.full_name}`, html);
    } catch (err) {
      handleAdminError(err, 'Unable to inspect customer history.');
    }
  });
}

async function loadCustomers() {
  const { data, error } = await sb
    .from('profiles')
    .select('id, email, full_name, phone, role, is_active, no_show_count, cancellation_count, misuse_reports_count, address_text, suspended_until, suspension_reason, created_at')
    .eq('role', 'customer')
    .order('created_at', { ascending: false });

  if (error) throw error;
  customers = data || [];
  renderCustomers();
}

async function init() {
  const session = await initAdminShell('customers');
  if (!session) return;
  sb = session.sb;

  document.getElementById('cust-search').addEventListener('input', renderCustomers);
  document.getElementById('cust-status-filter').addEventListener('change', renderCustomers);
  document.getElementById('refresh-customers-btn').addEventListener('click', () =>
    loadCustomers().catch((err) => handleAdminError(err, 'Unable to load customers.'))
  );

  try {
    await loadCustomers();
  } catch (err) {
    handleAdminError(err, 'Failed to load customers.');
  }
}

init();
