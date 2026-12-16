// ============================================================================
// ZEWA Admin – Restaurant Management (/admin/restaurants)
// ============================================================================
import { initAdminShell, openAdminModal, handleAdminError } from '../admin-shell.js?v=2';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  withButtonLock
} from '../ui.js?v=6';

let sb = null;
let restaurants = [];

function approvalBadge(status) {
  const map = {
    pending: ['Pending Approval', 'badge-warning'],
    approved: ['Approved', 'badge-success'],
    rejected: ['Rejected', 'badge-danger'],
    suspended: ['Suspended', 'badge-danger']
  };
  const [label, cls] = map[status] || [status || 'Unknown', 'badge-neutral'];
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

function renderRestaurants() {
  const wrap = document.getElementById('restaurants-table-wrap');
  const query = document.getElementById('rest-search').value.trim().toLowerCase();
  const filter = document.getElementById('rest-status-filter').value;

  const filtered = restaurants.filter((r) => {
    const status = r.approval_status || (r.verified ? 'approved' : 'pending');
    if (filter !== 'all' && status !== filter) return false;
    if (!query) return true;
    return (
      r.name.toLowerCase().includes(query)
      || r.address.toLowerCase().includes(query)
      || (r.owner?.full_name || '').toLowerCase().includes(query)
      || (r.owner?.email || '').toLowerCase().includes(query)
      || r.id.toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No restaurants match your filters.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Kitchen</th>
          <th>Owner</th>
          <th>Location</th>
          <th>Approval</th>
          <th>Kitchen</th>
          <th>Registered</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((r) => {
          const status = r.approval_status || (r.verified ? 'approved' : 'pending');
          return `
            <tr>
              <td>
                <strong>${escapeHtml(r.name)}</strong><br>
                <span class="help-text">${escapeHtml(r.business_type.replace('_', ' '))}</span>
              </td>
              <td>
                <strong>${escapeHtml(r.owner?.full_name || 'Owner')}</strong><br>
                <span class="help-text">${escapeHtml(r.owner?.email || '')}</span>
              </td>
              <td><span class="help-text">${escapeHtml(r.address)}</span></td>
              <td class="admin-nowrap">
                ${approvalBadge(status)}
                ${r.rejection_reason ? `<div class="help-text" style="color:var(--danger); margin-top:3px;">${escapeHtml(r.rejection_reason)}</div>` : ''}
              </td>
              <td class="admin-nowrap">${r.is_open ? '<span class="badge badge-success">Open</span>' : '<span class="badge badge-neutral">Closed</span>'}</td>
              <td class="admin-nowrap">${escapeHtml(formatDateTime(r.created_at))}</td>
              <td>
                <div class="admin-actions-cell">
                  <button class="btn btn-secondary btn-sm js-view-rest" data-id="${escapeHtml(r.id)}" type="button">Inspect</button>
                  ${status === 'pending'
                    ? `<button class="btn btn-primary btn-sm js-approve-rest" data-id="${escapeHtml(r.id)}" type="button">Approve</button>
                       <button class="btn btn-danger btn-sm js-reject-rest" data-id="${escapeHtml(r.id)}" type="button">Reject</button>`
                    : status === 'approved'
                    ? `<button class="btn btn-danger btn-sm js-suspend-rest" data-id="${escapeHtml(r.id)}" type="button">Suspend</button>`
                    : `<button class="btn btn-primary btn-sm js-reactivate-rest" data-id="${escapeHtml(r.id)}" type="button">Reactivate</button>`}
                </div>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-view-rest').forEach((btn) =>
    btn.addEventListener('click', () => inspectRestaurant(btn.dataset.id, btn))
  );
  wrap.querySelectorAll('.js-approve-rest').forEach((btn) =>
    btn.addEventListener('click', () => reviewRestaurant(btn.dataset.id, 'approve', btn))
  );
  wrap.querySelectorAll('.js-reject-rest').forEach((btn) =>
    btn.addEventListener('click', () => reviewRestaurant(btn.dataset.id, 'reject', btn))
  );
  wrap.querySelectorAll('.js-suspend-rest').forEach((btn) =>
    btn.addEventListener('click', () => reviewRestaurant(btn.dataset.id, 'suspend', btn))
  );
  wrap.querySelectorAll('.js-reactivate-rest').forEach((btn) =>
    btn.addEventListener('click', () => reviewRestaurant(btn.dataset.id, 'reactivate', btn))
  );
}

async function reviewRestaurant(restaurantId, action, triggerBtn) {
  let reason = null;
  if (action === 'reject' || action === 'suspend') {
    const promptMsg = action === 'reject'
      ? 'Enter the reason for rejecting this restaurant registration:'
      : 'Enter the reason for suspending this restaurant account:';
    const input = window.prompt(promptMsg);
    if (input === null || !input.trim()) {
      showToast('A reason is required.', 'warning');
      return;
    }
    reason = input.trim();
  } else if (!window.confirm(`Confirm "${action}" for this restaurant?`)) {
    return;
  }

  await withButtonLock(triggerBtn, 'Saving...', async () => {
    try {
      const { error } = await sb.rpc('admin_review_restaurant', {
        p_restaurant_id: restaurantId,
        p_action: action,
        p_reason: reason
      });
      if (error) throw error;
      showToast(`Restaurant ${action}d successfully.`, 'success');
      await loadRestaurants();
    } catch (err) {
      handleAdminError(err, 'Unable to update restaurant status.');
    }
  });
}

async function inspectRestaurant(restaurantId, triggerBtn) {
  const rest = restaurants.find((r) => r.id === restaurantId);
  if (!rest) return;

  await withButtonLock(triggerBtn, 'Loading...', async () => {
    try {
      const [foodRes, orderRes] = await Promise.all([
        sb.from('food_items').select('*').eq('restaurant_id', restaurantId).order('created_at', { ascending: false }),
        sb.from('orders')
          .select('id, order_code, status, total_amount, total_items, fulfillment_type, created_at, payments(status, amount)')
          .eq('restaurant_id', restaurantId)
          .order('created_at', { ascending: false })
          .limit(50)
      ]);
      if (foodRes.error) throw foodRes.error;
      if (orderRes.error) throw orderRes.error;

      const items = foodRes.data || [];
      const orders = orderRes.data || [];
      const pendingOrders = orders.filter((o) => ['pending_payment', 'confirmed', 'preparing', 'ready_for_pickup', 'assigned', 'picked_up', 'out_for_delivery'].includes(o.status));
      const completedOrders = orders.filter((o) => ['delivered', 'completed'].includes(o.status));
      const verifiedRevenue = orders.reduce((acc, o) => {
        const pay = Array.isArray(o.payments) ? o.payments[0] : o.payments;
        return pay?.status === 'verified' ? acc + Number(pay.amount || 0) : acc;
      }, 0);

      const html = `
        <div class="admin-kv-grid">
          <div><div class="help-text">Owner</div><strong>${escapeHtml(rest.owner?.full_name || '—')}</strong><div class="help-text">${escapeHtml(rest.owner?.email || '')}</div></div>
          <div><div class="help-text">Location</div><strong>${escapeHtml(rest.address)}</strong><div class="help-text num">${rest.latitude}, ${rest.longitude}</div></div>
          <div><div class="help-text">Pending / Completed Orders</div><strong>${pendingOrders.length} / ${completedOrders.length}</strong></div>
          <div><div class="help-text">Verified Sales</div><strong>${formatCurrency(verifiedRevenue)}</strong></div>
        </div>

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Food Listings (${items.length})</h3>
        ${items.length === 0
          ? '<div class="empty-box" style="margin-bottom:16px;">No food items listed yet.</div>'
          : `<div class="table-wrap" style="margin-bottom:16px;"><table>
              <thead><tr><th>Item</th><th>Prices</th><th>Qty Left</th><th>Closing</th><th>State</th></tr></thead>
              <tbody>
                ${items.map((f) => `
                  <tr>
                    <td><strong>${escapeHtml(f.name)}</strong></td>
                    <td class="num">${formatCurrency(f.base_discounted_price)} <span class="help-text" style="text-decoration:line-through;">${formatCurrency(f.original_price)}</span></td>
                    <td class="num">${f.available_quantity} / ${f.total_quantity}</td>
                    <td>${escapeHtml(formatDateTime(f.closing_time))}</td>
                    <td>${f.removed_by_admin ? '<span class="badge badge-danger">Admin Removed</span>' : f.is_available ? '<span class="badge badge-success">Available</span>' : '<span class="badge badge-neutral">Inactive</span>'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Recent Orders (${orders.length})</h3>
        ${orders.length === 0
          ? '<div class="empty-box">No orders placed at this restaurant yet.</div>'
          : `<div class="table-wrap"><table>
              <thead><tr><th>Order</th><th>Fulfillment</th><th>Total</th><th>Status</th><th>Created</th></tr></thead>
              <tbody>
                ${orders.slice(0, 15).map((o) => `
                  <tr>
                    <td><strong>${escapeHtml(o.order_code)}</strong></td>
                    <td>${escapeHtml(o.fulfillment_type)}</td>
                    <td class="num">${formatCurrency(o.total_amount)} (${o.total_items})</td>
                    <td>${statusBadge(o.status)}</td>
                    <td>${escapeHtml(formatDateTime(o.created_at))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}
      `;

      openAdminModal(`Restaurant: ${rest.name}`, html);
    } catch (err) {
      handleAdminError(err, 'Failed to load restaurant details.');
    }
  });
}

async function loadRestaurants() {
  const { data, error } = await sb
    .from('restaurants')
    .select('*, owner:profiles!restaurants_owner_id_fkey(full_name, email, phone)')
    .order('created_at', { ascending: false });

  if (error) throw error;
  restaurants = data || [];
  renderRestaurants();
}

async function init() {
  const session = await initAdminShell('restaurants');
  if (!session) return;
  sb = session.sb;

  document.getElementById('rest-search').addEventListener('input', renderRestaurants);
  document.getElementById('rest-status-filter').addEventListener('change', renderRestaurants);
  document.getElementById('refresh-restaurants-btn').addEventListener('click', () =>
    loadRestaurants().catch((err) => handleAdminError(err, 'Unable to refresh restaurants.'))
  );

  try {
    await loadRestaurants();
  } catch (err) {
    handleAdminError(err, 'Failed to load restaurants.');
  }
}

init();
