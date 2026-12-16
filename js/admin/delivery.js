// ============================================================================
// ZEWA Admin – Delivery Partner Management (/admin/delivery)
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
let partners = [];

function approvalBadge(p) {
  const status = p.approval_status || 'approved';
  const suspendedActive = p.suspended_until && new Date(p.suspended_until).getTime() > Date.now();
  if (status === 'pending') return '<span class="badge badge-warning">Pending Approval</span>';
  if (status === 'rejected') return '<span class="badge badge-danger">Rejected</span>';
  if (status === 'suspended' || suspendedActive) {
    return suspendedActive
      ? `<span class="badge badge-danger">Suspended until ${escapeHtml(formatDateTime(p.suspended_until))}</span>`
      : '<span class="badge badge-danger">Suspended</span>';
  }
  return '<span class="badge badge-success">Approved</span>';
}

function operationalLocationText(p) {
  const isOperational = Boolean(p.is_available || p.active_order_id);
  if (!isOperational) {
    return '<span class="help-text">Hidden while offline</span>';
  }
  if (p.current_latitude !== null && p.current_longitude !== null) {
    return `<span class="num">${Number(p.current_latitude).toFixed(4)}, ${Number(p.current_longitude).toFixed(4)}</span>`;
  }
  return '<span class="help-text">No active GPS fix</span>';
}

function renderPartners() {
  const wrap = document.getElementById('delivery-table-wrap');
  const query = document.getElementById('deliv-search').value.trim().toLowerCase();
  const filter = document.getElementById('deliv-status-filter').value;

  const filtered = partners.filter((p) => {
    const status = p.approval_status || 'approved';
    if (filter === 'online' && !p.is_available) return false;
    else if (filter === 'on_delivery' && !p.active_order_id) return false;
    else if (['pending', 'approved', 'rejected', 'suspended'].includes(filter) && status !== filter) return false;

    if (!query) return true;
    return (
      (p.user?.full_name || '').toLowerCase().includes(query)
      || (p.user?.email || '').toLowerCase().includes(query)
      || (p.vehicle_number || '').toLowerCase().includes(query)
      || p.vehicle_type.toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No delivery partners match your filters.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Delivery Partner</th>
          <th>Vehicle</th>
          <th>Approval</th>
          <th>Availability &amp; Operational GPS</th>
          <th>Completed / Rejected</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((p) => {
          const status = p.approval_status || 'approved';
          const availBadge = p.active_order_id
            ? '<span class="badge badge-info">On Delivery</span>'
            : p.is_available
            ? '<span class="badge badge-success">Online</span>'
            : '<span class="badge badge-neutral">Offline</span>';

          return `
            <tr>
              <td>
                <strong>${escapeHtml(p.user?.full_name || 'Partner')}</strong><br>
                <span class="help-text">${escapeHtml(p.user?.email || '')} • ${escapeHtml(p.user?.phone || 'No phone')}</span>
              </td>
              <td>${escapeHtml(p.vehicle_type)} ${p.vehicle_number ? `<br><span class="help-text">${escapeHtml(p.vehicle_number)}</span>` : ''}</td>
              <td>
                ${approvalBadge(p)}
                ${p.rejection_reason ? `<div class="help-text" style="color:var(--danger); margin-top:3px;">${escapeHtml(p.rejection_reason)}</div>` : ''}
              </td>
              <td>
                ${availBadge}
                <div style="margin-top:4px;">${operationalLocationText(p)}</div>
              </td>
              <td class="num">${p.completed_deliveries} / ${p.rejected_assignments}</td>
              <td>
                <div class="admin-actions-cell">
                  <button class="btn btn-secondary btn-sm js-view-partner" data-id="${escapeHtml(p.id)}" type="button">History</button>
                  ${status === 'pending'
                    ? `<button class="btn btn-primary btn-sm js-approve-deliv" data-id="${escapeHtml(p.id)}" type="button">Approve</button>
                       <button class="btn btn-danger btn-sm js-reject-deliv" data-id="${escapeHtml(p.id)}" type="button">Reject</button>`
                    : status === 'approved'
                    ? `<button class="btn btn-amber btn-sm js-temp-suspend-deliv" data-id="${escapeHtml(p.id)}" type="button">Suspend 24h</button>
                       <button class="btn btn-danger btn-sm js-suspend-deliv" data-id="${escapeHtml(p.id)}" type="button">Suspend</button>`
                    : `<button class="btn btn-primary btn-sm js-reactivate-deliv" data-id="${escapeHtml(p.id)}" type="button">Reactivate</button>`}
                </div>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-view-partner').forEach((b) =>
    b.addEventListener('click', () => inspectPartnerHistory(b.dataset.id, b))
  );
  wrap.querySelectorAll('.js-approve-deliv').forEach((b) =>
    b.addEventListener('click', () => reviewPartner(b.dataset.id, 'approve', null, b))
  );
  wrap.querySelectorAll('.js-reject-deliv').forEach((b) =>
    b.addEventListener('click', () => reviewPartner(b.dataset.id, 'reject', null, b))
  );
  wrap.querySelectorAll('.js-temp-suspend-deliv').forEach((b) =>
    b.addEventListener('click', () => reviewPartner(b.dataset.id, 'suspend', 24, b))
  );
  wrap.querySelectorAll('.js-suspend-deliv').forEach((b) =>
    b.addEventListener('click', () => reviewPartner(b.dataset.id, 'suspend', null, b))
  );
  wrap.querySelectorAll('.js-reactivate-deliv').forEach((b) =>
    b.addEventListener('click', () => reviewPartner(b.dataset.id, 'reactivate', null, b))
  );
}

async function reviewPartner(partnerId, action, hours, triggerBtn) {
  let reason = null;
  if (action === 'reject' || action === 'suspend') {
    const promptMsg = action === 'reject'
      ? 'Reason for rejecting this delivery partner application:'
      : 'Reason for suspending this delivery partner:';
    const input = window.prompt(promptMsg);
    if (input === null || !input.trim()) {
      showToast('A reason is required.', 'warning');
      return;
    }
    reason = input.trim();
  } else if (!window.confirm(`Confirm "${action}" for this delivery partner?`)) {
    return;
  }

  await withButtonLock(triggerBtn, 'Saving...', async () => {
    try {
      const { error } = await sb.rpc('admin_review_delivery_partner', {
        p_partner_id: partnerId,
        p_action: action,
        p_hours: hours,
        p_reason: reason
      });
      if (error) throw error;
      showToast(`Delivery partner ${action}d.`, 'success');
      await loadPartners();
    } catch (err) {
      handleAdminError(err, 'Unable to update delivery partner status.');
    }
  });
}

async function inspectPartnerHistory(partnerId, triggerBtn) {
  const partner = partners.find((p) => p.id === partnerId);
  if (!partner) return;

  await withButtonLock(triggerBtn, 'Loading...', async () => {
    try {
      const { data, error } = await sb
        .from('delivery_assignments')
        .select('*, order:orders(order_code, status, total_amount, restaurant:restaurants(name))')
        .eq('partner_id', partnerId)
        .order('offered_at', { ascending: false })
        .limit(40);

      if (error) throw error;
      const rows = data || [];

      const html = `
        <div class="admin-kv-grid">
          <div><div class="help-text">Partner</div><strong>${escapeHtml(partner.user?.full_name || '—')}</strong><div class="help-text">${escapeHtml(partner.user?.email || '')}</div></div>
          <div><div class="help-text">Vehicle</div><strong>${escapeHtml(partner.vehicle_type)} ${partner.vehicle_number ? `(${escapeHtml(partner.vehicle_number)})` : ''}</strong></div>
          <div><div class="help-text">Stats</div><strong>${partner.completed_deliveries} completed • ${partner.rejected_assignments} rejected</strong></div>
          <div><div class="help-text">Operational GPS</div><div>${operationalLocationText(partner)}</div></div>
        </div>

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Assignment &amp; Delivery History (${rows.length})</h3>
        ${rows.length === 0
          ? '<div class="empty-box">No assignments offered to this partner yet.</div>'
          : `<div class="table-wrap"><table>
              <thead><tr><th>Order</th><th>Kitchen</th><th>Assign Status</th><th>Order Status</th><th>Distance</th><th>Offered</th></tr></thead>
              <tbody>
                ${rows.map((a) => `
                  <tr>
                    <td><strong>${escapeHtml(a.order?.order_code || '—')}</strong><br><span class="help-text">${formatCurrency(a.order?.total_amount || 0)}</span></td>
                    <td>${escapeHtml(a.order?.restaurant?.name || '—')}</td>
                    <td>${statusBadge(a.status)}${a.rejection_reason ? `<div class="help-text">${escapeHtml(a.rejection_reason)}</div>` : ''}</td>
                    <td>${statusBadge(a.order?.status || '—')}</td>
                    <td class="num">${a.distance_km !== null ? `${a.distance_km} km` : '—'}</td>
                    <td>${escapeHtml(formatDateTime(a.offered_at))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}
      `;
      openAdminModal(`Delivery Partner: ${partner.user?.full_name || 'Partner'}`, html);
    } catch (err) {
      handleAdminError(err, 'Failed to load partner delivery history.');
    }
  });
}

async function loadPartners() {
  const { data, error } = await sb
    .from('delivery_partners')
    .select('*, user:profiles!delivery_partners_user_id_fkey(full_name, email, phone)')
    .order('created_at', { ascending: false });

  if (error) throw error;
  partners = data || [];
  renderPartners();
}

async function init() {
  const session = await initAdminShell('delivery');
  if (!session) return;
  sb = session.sb;

  document.getElementById('deliv-search').addEventListener('input', renderPartners);
  document.getElementById('deliv-status-filter').addEventListener('change', renderPartners);
  document.getElementById('refresh-delivery-btn').addEventListener('click', () =>
    loadPartners().catch((err) => handleAdminError(err, 'Unable to refresh delivery partners.'))
  );

  try {
    await loadPartners();
  } catch (err) {
    handleAdminError(err, 'Failed to load delivery partners.');
  }
}

init();
