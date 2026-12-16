// ============================================================================
// ZEWA Admin – Order Management (/admin/orders)
// ============================================================================
import { initAdminShell, openAdminModal, closeAdminModal, handleAdminError } from '../admin-shell.js?v=2';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  withButtonLock
} from '../ui.js?v=6';

let sb = null;
let orders = [];

function getPaymentObj(order) {
  return Array.isArray(order.payments) ? order.payments[0] : order.payments;
}

function getOriginalAmount(order) {
  const items = order.order_items || [];
  if (items.length === 0) return Number(order.total_amount || 0);
  const sumOrig = items.reduce((sum, i) => sum + Number(i.original_unit_price || 0) * Number(i.quantity || 1), 0);
  return sumOrig + Number(order.delivery_fee || 0);
}

function matchesOrderFilter(order, filter) {
  const pay = getPaymentObj(order);
  if (filter === 'all') return true;
  if (filter === 'pending') return ['pending_payment', 'confirmed', 'assigned'].includes(order.status);
  if (filter === 'paid') return pay?.status === 'verified';
  if (filter === 'preparing') return order.status === 'preparing';
  if (filter === 'ready_for_pickup') return order.status === 'ready_for_pickup';
  if (filter === 'picked_up') return order.status === 'picked_up';
  if (filter === 'out_for_delivery') return order.status === 'out_for_delivery';
  if (filter === 'delivered') return ['delivered', 'completed'].includes(order.status);
  if (filter === 'cancelled') return ['cancelled', 'no_show', 'expired'].includes(order.status);
  if (filter === 'payment_failed') return pay?.status === 'failed' || (order.status === 'expired' && order.payment_method === 'online');
  return true;
}

function paymentStatusBadge(order) {
  const pay = getPaymentObj(order);
  if (!pay) {
    return order.status === 'pending_payment'
      ? '<span class="badge badge-warning">Unpaid Hold</span>'
      : '<span class="badge badge-neutral">No Payment Record</span>';
  }
  const map = {
    verified: ['Paid / Verified', 'badge-success'],
    cod_pending: ['COD Pending Collection', 'badge-warning'],
    created: ['Initiated / Pending', 'badge-info'],
    failed: ['Payment Failed', 'badge-danger'],
    refunded: ['Refunded', 'badge-neutral']
  };
  const [label, cls] = map[pay.status] || [pay.status, 'badge-neutral'];
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

function renderOrdersTable() {
  const wrap = document.getElementById('orders-table-wrap');
  const query = document.getElementById('order-search').value.trim().toLowerCase();
  const filter = document.getElementById('order-status-filter').value;

  const filtered = orders.filter((o) => {
    if (!matchesOrderFilter(o, filter)) return false;
    if (!query) return true;
    return (
      o.order_code.toLowerCase().includes(query)
      || o.id.toLowerCase().includes(query)
      || (o.customer?.full_name || '').toLowerCase().includes(query)
      || (o.customer?.email || '').toLowerCase().includes(query)
      || (o.restaurant?.name || '').toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No orders match the selected status filter or search.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Order ID</th>
          <th>Customer</th>
          <th>Restaurant</th>
          <th>Items (Qty)</th>
          <th>Original / Paid</th>
          <th>Payment Status</th>
          <th>Delivery Partner</th>
          <th>Order Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((o) => {
          const origAmt = getOriginalAmount(o);
          const partnerName = o.delivery_partner?.profile?.full_name;
          const itemsSummary = (o.order_items || []).map((i) => `${i.quantity}x ${escapeHtml(i.food_name)}`).join(', ');
          return `
            <tr>
              <td class="admin-nowrap">
                <strong>${escapeHtml(o.order_code)}</strong><br>
                <span class="help-text">${escapeHtml(formatDateTime(o.created_at))}</span>
              </td>
              <td>
                <strong>${escapeHtml(o.customer?.full_name || '—')}</strong><br>
                <span class="help-text">${escapeHtml(o.customer?.email || '')}</span>
              </td>
              <td>${escapeHtml(o.restaurant?.name || '—')}</td>
              <td>${itemsSummary || '—'}<br><span class="help-text">${o.total_items} item(s) • ${escapeHtml(o.fulfillment_type)}</span></td>
              <td class="num admin-nowrap">
                <strong>${formatCurrency(o.total_amount)}</strong><br>
                <span class="help-text">Orig: ${formatCurrency(origAmt)}</span>
              </td>
              <td class="admin-nowrap">${paymentStatusBadge(o)}</td>
              <td class="admin-nowrap">${partnerName ? escapeHtml(partnerName) : (o.fulfillment_type === 'delivery' ? '<span class="help-text">Unassigned</span>' : '<span class="help-text">Self-Pickup</span>')}</td>
              <td class="admin-nowrap">${statusBadge(o.status)}</td>
              <td class="admin-nowrap">
                <button class="btn btn-secondary btn-sm js-inspect-order" data-id="${escapeHtml(o.id)}" type="button">Inspect</button>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-inspect-order').forEach((b) =>
    b.addEventListener('click', () => inspectOrder(b.dataset.id, b))
  );
}

async function inspectOrder(orderId, triggerBtn) {
  const order = orders.find((o) => o.id === orderId);
  if (!order) return;

  await withButtonLock(triggerBtn, 'Loading...', async () => {
    try {
      const { data: assignData, error: assignErr } = await sb
        .from('delivery_assignments')
        .select('*, partner:delivery_partners(vehicle_type, profile:profiles!delivery_partners_user_id_fkey(full_name, phone))')
        .eq('order_id', orderId)
        .order('offered_at', { ascending: false });

      if (assignErr) throw assignErr;
      const assignments = assignData || [];
      const pay = getPaymentObj(order);
      const origAmt = getOriginalAmount(order);

      const canRetryAssign = order.fulfillment_type === 'delivery'
        && ['confirmed', 'assigned', 'preparing', 'ready_for_pickup'].includes(order.status)
        && !order.delivery_partner_id;
      const canCancelPrePickup = ['pending_payment', 'confirmed', 'preparing', 'ready_for_pickup', 'assigned'].includes(order.status);

      const html = `
        <div class="admin-kv-grid">
          <div><div class="help-text">Order ID</div><strong>${escapeHtml(order.order_code)}</strong><div class="help-text num">${escapeHtml(order.id)}</div></div>
          <div><div class="help-text">Customer</div><strong>${escapeHtml(order.customer?.full_name || '—')}</strong><div class="help-text">${escapeHtml(order.customer?.email || '')} • ${escapeHtml(order.customer?.phone || '')}</div></div>
          <div><div class="help-text">Restaurant</div><strong>${escapeHtml(order.restaurant?.name || '—')}</strong><div class="help-text">${escapeHtml(order.restaurant?.address || '')}</div></div>
          <div><div class="help-text">Amounts</div><strong>Paid/Total: ${formatCurrency(order.total_amount)}</strong><div class="help-text">Original: ${formatCurrency(origAmt)} • Fee: ${formatCurrency(order.delivery_fee)}</div></div>
          <div><div class="help-text">Payment</div>${paymentStatusBadge(order)}<div class="help-text">${escapeHtml((pay?.provider || order.payment_method).toUpperCase())} ${pay?.provider_payment_id ? `• ${escapeHtml(pay.provider_payment_id)}` : ''}</div></div>
          <div><div class="help-text">Order Status</div>${statusBadge(order.status)}<div class="help-text">${order.cancellation_reason ? escapeHtml(order.cancellation_reason) : ''}</div></div>
        </div>

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Ordered Items</h3>
        <div class="table-wrap" style="margin-bottom:16px;">
          <table>
            <thead><tr><th>Food Item</th><th>Qty</th><th>Orig Unit</th><th>Final Unit</th><th>Line Total</th></tr></thead>
            <tbody>
              ${(order.order_items || []).map((i) => `
                <tr>
                  <td><strong>${escapeHtml(i.food_name)}</strong></td>
                  <td class="num">${i.quantity}</td>
                  <td class="num">${formatCurrency(i.original_unit_price)}</td>
                  <td class="num">${formatCurrency(i.unit_price)}</td>
                  <td class="num">${formatCurrency(i.line_total)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <h3 style="margin:0 0 8px; font-size:0.98rem;">Delivery Assignment Investigation (${assignments.length})</h3>
        ${assignments.length === 0
          ? '<div class="empty-box" style="margin-bottom:16px;">No delivery assignment offers recorded for this order.</div>'
          : `<div class="table-wrap" style="margin-bottom:16px;"><table>
              <thead><tr><th>Partner</th><th>Status</th><th>Distance</th><th>Offered</th><th>Notes</th></tr></thead>
              <tbody>
                ${assignments.map((a) => `
                  <tr>
                    <td>${escapeHtml(a.partner?.profile?.full_name || 'Partner')} (${escapeHtml(a.partner?.vehicle_type || '')})</td>
                    <td>${statusBadge(a.status)}</td>
                    <td class="num">${a.distance_km !== null ? `${a.distance_km} km` : '—'}</td>
                    <td>${escapeHtml(formatDateTime(a.offered_at))}</td>
                    <td>${escapeHtml(a.rejection_reason || '—')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>`}

        <div class="admin-actions-cell">
          ${canRetryAssign ? '<button id="modal-retry-assign" class="btn btn-primary btn-sm" type="button">Retry Auto-Assign Partner</button>' : ''}
          ${canCancelPrePickup ? '<button id="modal-cancel-order" class="btn btn-danger btn-sm" type="button">Cancel &amp; Restore Inventory</button>' : ''}
        </div>
      `;

      const modal = openAdminModal(`Order ${order.order_code}`, html);
      modal.querySelector('#modal-retry-assign')?.addEventListener('click', async (ev) => {
        await withButtonLock(ev.currentTarget, 'Assigning...', async () => {
          try {
            const { data, error } = await sb.rpc('admin_retry_delivery_assignment', { p_order_id: orderId });
            if (error) throw error;
            showToast(data?.assigned ? 'Delivery partner offered this order.' : 'No eligible online partners available right now.', data?.assigned ? 'success' : 'warning');
            closeAdminModal();
            await loadOrders();
          } catch (err) {
            handleAdminError(err, 'Could not retry assignment.');
          }
        });
      });

      modal.querySelector('#modal-cancel-order')?.addEventListener('click', async (ev) => {
        const reason = window.prompt('Enter reason for cancelling this order:', 'Admin intervention on failed/stuck order');
        if (reason === null || !reason.trim()) return;
        await withButtonLock(ev.currentTarget, 'Cancelling...', async () => {
          try {
            const { error } = await sb.rpc('admin_cancel_order', { p_order_id: orderId, p_reason: reason.trim() });
            if (error) throw error;
            showToast('Order cancelled and pre-pickup stock restored.', 'success');
            closeAdminModal();
            await loadOrders();
          } catch (err) {
            handleAdminError(err, 'Unable to cancel order.');
          }
        });
      });
    } catch (err) {
      handleAdminError(err, 'Failed to inspect order.');
    }
  });
}

async function loadOrders() {
  const { data, error } = await sb
    .from('orders')
    .select(`
      *,
      customer:profiles!orders_customer_id_fkey(full_name, email, phone),
      restaurant:restaurants(name, address),
      order_items(*),
      payments(*),
      delivery_partner:delivery_partners!orders_delivery_partner_id_fkey(vehicle_type, profile:profiles!delivery_partners_user_id_fkey(full_name, phone))
    `)
    .order('created_at', { ascending: false })
    .limit(250);

  if (error) throw error;
  orders = data || [];
  renderOrdersTable();
}

async function init() {
  const session = await initAdminShell('orders');
  if (!session) return;
  sb = session.sb;

  document.getElementById('order-search').addEventListener('input', renderOrdersTable);
  document.getElementById('order-status-filter').addEventListener('change', renderOrdersTable);
  document.getElementById('refresh-orders-btn').addEventListener('click', () =>
    loadOrders().catch((err) => handleAdminError(err, 'Unable to refresh orders.'))
  );

  try {
    await loadOrders();
  } catch (err) {
    handleAdminError(err, 'Failed to load orders.');
  }
}

init();
