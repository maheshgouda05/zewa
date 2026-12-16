// ============================================================================
// ZEWA Admin – Overview (/admin)
// ============================================================================
import { initAdminShell, handleAdminError } from '../admin-shell.js?v=2';
import { escapeHtml, formatCurrency, formatDateTime, statusBadge } from '../ui.js?v=6';

let sb = null;

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

async function loadOverview() {
  const [statsRes, logsRes, pendingRestRes, pendingDelivRes] = await Promise.all([
    sb.rpc('admin_get_dashboard_stats'),
    sb.from('admin_audit_logs')
      .select('*, admin:profiles!admin_audit_logs_admin_id_fkey(full_name)')
      .order('created_at', { ascending: false })
      .limit(8),
    sb.from('restaurants').select('id, name, business_type, created_at').eq('approval_status', 'pending').order('created_at', { ascending: false }).limit(5),
    sb.from('delivery_partners').select('id, vehicle_type, created_at, user:profiles!delivery_partners_user_id_fkey(full_name)').eq('approval_status', 'pending').order('created_at', { ascending: false }).limit(5)
  ]);

  if (statsRes.error) throw statsRes.error;
  const s = statsRes.data || {};

  setText('kpi-customers', s.customers_count ?? 0);
  setText('kpi-restaurants', s.restaurants_count ?? 0);
  setText('kpi-restaurants-sub', `${s.pending_restaurants_count ?? 0} pending approval`);
  setText('kpi-partners', s.delivery_partners_count ?? 0);
  setText('kpi-partners-sub', `${s.online_partners_count ?? 0} online • ${s.pending_partners_count ?? 0} pending`);
  setText('kpi-food', s.active_food_items ?? 0);

  setText('kpi-completed', s.completed_orders ?? 0);
  setText('kpi-pending', s.pending_orders ?? 0);
  setText('kpi-cancelled', s.cancelled_orders ?? 0);
  setText('kpi-payments', s.successful_payments_count ?? 0);
  setText('kpi-payments-sub', `${formatCurrency(s.verified_revenue ?? 0)} total verified`);

  setText('kpi-sold', s.portions_saved ?? 0);
  setText('kpi-waste', `${Number(s.estimated_waste_kg ?? 0).toFixed(2)} kg`);
  setText('kpi-waste-sub', `Calculated at ${s.kg_per_portion_assumption ?? 0.40} kg per portion sold`);

  // Order breakdown bars (transparent visual summary)
  const barsEl = document.getElementById('overview-order-bars');
  const completed = Number(s.completed_orders ?? 0);
  const active = Number(s.active_orders ?? 0);
  const cancelled = Number(s.cancelled_orders ?? 0);
  const totalOrders = Math.max(1, completed + active + cancelled);
  barsEl.innerHTML = [
    { label: 'Completed / Delivered', val: completed, color: 'var(--success)' },
    { label: 'Active / In Progress', val: active, color: 'var(--info)' },
    { label: 'Cancelled / Expired', val: cancelled, color: 'var(--danger)' }
  ].map((row) => {
    const pct = Math.round((row.val / totalOrders) * 100);
    return `
      <div class="admin-bar-row">
        <span>${escapeHtml(row.label)}</span>
        <div class="admin-bar-track"><div class="admin-bar-fill" style="width:${pct}%; background:${row.color};"></div></div>
        <span class="num" style="text-align:right;"><strong>${row.val}</strong> (${pct}%)</span>
      </div>
    `;
  }).join('');

  // Pending approvals queue
  const queueEl = document.getElementById('overview-approvals-list');
  const pendingRests = pendingRestRes.data || [];
  const pendingDelivs = pendingDelivRes.data || [];
  if (pendingRests.length === 0 && pendingDelivs.length === 0) {
    queueEl.className = 'empty-box';
    queueEl.textContent = 'No pending restaurant or delivery partner approvals.';
  } else {
    queueEl.className = '';
    queueEl.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead><tr><th>Type</th><th>Name</th><th>Submitted</th><th>Action</th></tr></thead>
          <tbody>
            ${pendingRests.map((r) => `
              <tr>
                <td><span class="badge badge-info">Restaurant</span></td>
                <td><strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.business_type.replace('_', ' '))})</td>
                <td>${escapeHtml(formatDateTime(r.created_at))}</td>
                <td><a class="btn btn-secondary btn-sm" href="/admin/restaurants/">Review</a></td>
              </tr>
            `).join('')}
            ${pendingDelivs.map((p) => `
              <tr>
                <td><span class="badge badge-warning">Delivery</span></td>
                <td><strong>${escapeHtml(p.user?.full_name || 'Partner')}</strong> (${escapeHtml(p.vehicle_type)})</td>
                <td>${escapeHtml(formatDateTime(p.created_at))}</td>
                <td><a class="btn btn-secondary btn-sm" href="/admin/delivery/">Review</a></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  // Recent audit logs
  const logsEl = document.getElementById('overview-audit-list');
  if (logsRes.error) throw logsRes.error;
  const logs = logsRes.data || [];
  if (logs.length === 0) {
    logsEl.className = 'empty-box';
    logsEl.textContent = 'No administrative actions logged yet.';
  } else {
    logsEl.className = 'table-wrap';
    logsEl.innerHTML = `
      <table>
        <thead><tr><th>Action</th><th>Entity</th><th>Admin</th><th>When</th></tr></thead>
        <tbody>
          ${logs.map((l) => `
            <tr>
              <td>${statusBadge(l.action.includes('suspend') || l.action.includes('reject') || l.action.includes('remove') ? 'cancelled' : 'completed').replace(/>[^<]+</, `>${escapeHtml(l.action.replaceAll('_', ' '))}<`)}</td>
              <td><strong>${escapeHtml(l.entity_type)}</strong><br><span class="help-text">${escapeHtml(l.entity_id.slice(0, 8))}</span></td>
              <td>${escapeHtml(l.admin?.full_name || 'Admin')}</td>
              <td>${escapeHtml(formatDateTime(l.created_at))}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }
}

async function init() {
  const session = await initAdminShell('overview');
  if (!session) return;
  sb = session.sb;

  document.getElementById('refresh-overview-btn').addEventListener('click', async () => {
    try {
      await loadOverview();
    } catch (err) {
      handleAdminError(err, 'Failed to refresh overview statistics.');
    }
  });

  try {
    await loadOverview();
    sb.channel('admin-overview-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => loadOverview().catch(() => {}))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'food_items' }, () => loadOverview().catch(() => {}))
      .subscribe();
  } catch (err) {
    handleAdminError(err, 'Failed to load marketplace overview.');
  }
}

init();
