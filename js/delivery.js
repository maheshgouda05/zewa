// ============================================================================
// ZEWA Delivery Partner Dashboard
// ============================================================================
import { requireRoleSession, bindSignOutButton } from './auth.js?v=4';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  getBrowserLocation,
  wireTabs
} from './ui.js?v=4';

let sb = null;
let currentUser = null;
let currentProfile = null;
let partner = null;
let assignments = [];

async function loadPartner() {
  let { data, error } = await sb
    .from('delivery_partners')
    .select('*')
    .eq('user_id', currentUser.id)
    .maybeSingle();

  if (error) throw error;

  if (!data) {
    const inserted = await sb
      .from('delivery_partners')
      .insert({ user_id: currentUser.id, vehicle_type: 'bike', is_available: false })
      .select('*')
      .single();
    if (inserted.error) throw inserted.error;
    data = inserted.data;
  }

  partner = data;
  document.getElementById('toggle-available').checked = Boolean(partner.is_available);
  document.getElementById('available-label').textContent = partner.is_available ? 'Online & Available' : 'Offline';
  document.getElementById('stat-status').textContent = partner.active_order_id
    ? 'On Delivery'
    : (partner.is_available ? 'Online' : 'Offline');
  document.getElementById('stat-completed').textContent = partner.completed_deliveries || 0;
  document.getElementById('stat-vehicle').textContent = partner.vehicle_number
    ? `${partner.vehicle_type} (${partner.vehicle_number})`
    : partner.vehicle_type;

  if (partner.current_latitude && partner.current_longitude) {
    document.getElementById('partner-location-text').textContent =
      `GPS set at ${partner.current_latitude.toFixed(4)}, ${partner.current_longitude.toFixed(4)}`;
  }
}

async function loadAssignments() {
  if (!partner) return;

  const { data, error } = await sb
    .from('delivery_assignments')
    .select(`
      *,
      order:orders(
        *,
        restaurant:restaurants(name, address, phone, latitude, longitude),
        customer:profiles!orders_customer_id_fkey(id, full_name, phone),
        order_items(*)
      )
    `)
    .eq('partner_id', partner.id)
    .order('created_at', { ascending: false });

  if (error) throw error;
  assignments = data || [];
  renderAssignments();
}

function renderAssignmentCard(assign, isActive) {
  const order = assign.order;
  if (!order) return '';

  const itemsHtml = (order.order_items || [])
    .map((oi) => `<li>${oi.quantity} &times; ${escapeHtml(oi.food_name)}</li>`)
    .join('');

  let actionsHtml = '';
  if (assign.status === 'offered') {
    actionsHtml = `
      <button class="btn btn-primary btn-sm js-accept" data-id="${escapeHtml(assign.id)}" type="button">Accept Delivery</button>
      <button class="btn btn-danger btn-sm js-reject" data-id="${escapeHtml(assign.id)}" type="button">Reject</button>
    `;
  } else if (assign.status === 'accepted') {
    actionsHtml = `
      <button class="btn btn-primary btn-sm js-pickup" data-id="${escapeHtml(assign.id)}" type="button">Confirm Pickup (PIN)</button>
    `;
  } else if (assign.status === 'picked_up') {
    if (order.status !== 'out_for_delivery') {
      actionsHtml += `<button class="btn btn-secondary btn-sm js-out-delivery" data-id="${escapeHtml(assign.id)}" type="button">Mark Out for Delivery</button>`;
    }
    actionsHtml += `<button class="btn btn-primary btn-sm js-complete" data-id="${escapeHtml(assign.id)}" type="button">Complete Delivery</button>`;
    actionsHtml += `<button class="btn btn-danger btn-sm js-report-misuse" data-user="${escapeHtml(order.customer?.id || '')}" data-order="${escapeHtml(order.id)}" type="button">Report No-Show / Misuse</button>`;
  }

  return `
    <article class="order-card">
      <div class="order-card-head">
        <div>
          <strong>${escapeHtml(order.order_code)}</strong>
          ${assign.distance_km !== null && assign.distance_km !== undefined
            ? `<span class="badge badge-neutral" style="margin-left:8px;">${assign.distance_km} km from pickup</span>`
            : ''}
        </div>
        <div style="display:flex; gap:8px; align-items:center;">
          ${statusBadge(assign.status)}
          ${statusBadge(order.status)}
        </div>
      </div>

      <div class="order-card-grid">
        <div>
          <div class="help-text">Pickup Location</div>
          <div><strong>${escapeHtml(order.restaurant?.name || 'Kitchen')}</strong></div>
          <div class="help-text">${escapeHtml(order.restaurant?.address || '')}</div>
          <div class="help-text">${escapeHtml(order.restaurant?.phone || '')}</div>
        </div>

        <div>
          <div class="help-text">Customer Delivery</div>
          <div><strong>${escapeHtml(order.customer?.full_name || 'Customer')}</strong></div>
          <div class="help-text">${escapeHtml(order.delivery_address || 'No address')}</div>
          <div class="help-text">${escapeHtml(order.customer?.phone || '')}</div>
        </div>

        <div>
          <div class="help-text">Order Value</div>
          <div>
            <strong>${formatCurrency(order.total_amount)}</strong>
            (${order.payment_method === 'cod' ? 'Cash on Delivery – Collect Cash' : 'Paid Online'})
          </div>
          <div class="help-text">Offered: ${escapeHtml(formatDateTime(assign.offered_at))}</div>
        </div>
      </div>

      <ul style="margin: 0 0 12px; padding-left: 18px; font-size: 0.9rem;">${itemsHtml}</ul>
      ${order.customer_notes ? `<p class="help-text" style="margin: 0 0 10px;">Note: ${escapeHtml(order.customer_notes)}</p>` : ''}

      ${isActive && actionsHtml ? `<div class="order-actions">${actionsHtml}</div>` : ''}
    </article>
  `;
}

function renderAssignments() {
  const activeEl = document.getElementById('active-assignments-container');
  const pastEl = document.getElementById('past-assignments-container');

  const activeList = assignments.filter((a) => ['offered', 'accepted', 'picked_up'].includes(a.status));
  const pastList = assignments.filter((a) => ['delivered', 'rejected', 'cancelled'].includes(a.status));

  document.getElementById('stat-offers').textContent = assignments.filter((a) => a.status === 'offered').length;

  if (activeList.length === 0) {
    activeEl.className = 'empty-box';
    activeEl.textContent = partner.is_available
      ? 'No active assignments right now. New nearby orders will appear automatically.'
      : 'You are currently offline. Toggle availability above to receive assignments.';
  } else {
    activeEl.className = 'orders-list';
    activeEl.innerHTML = activeList.map((a) => renderAssignmentCard(a, true)).join('');
  }

  if (pastList.length === 0) {
    pastEl.className = 'empty-box';
    pastEl.textContent = 'No completed or rejected deliveries yet.';
  } else {
    pastEl.className = 'orders-list';
    pastEl.innerHTML = pastList.map((a) => renderAssignmentCard(a, false)).join('');
  }

  activeEl.querySelectorAll('.js-accept').forEach((btn) =>
    btn.addEventListener('click', () => respondAssignment(btn.dataset.id, true, null, btn))
  );
  activeEl.querySelectorAll('.js-reject').forEach((btn) =>
    btn.addEventListener('click', () => {
      const reason = window.prompt('Reason for rejecting this delivery (optional):', 'Too far');
      if (reason === null) return;
      respondAssignment(btn.dataset.id, false, reason, btn);
    })
  );
  activeEl.querySelectorAll('.js-pickup').forEach((btn) =>
    btn.addEventListener('click', () => {
      const pin = window.prompt('Enter the 6-digit pickup PIN shown by the restaurant:');
      if (pin === null) return;
      updateDeliveryStatus(btn.dataset.id, 'picked_up', pin, btn);
    })
  );
  activeEl.querySelectorAll('.js-out-delivery').forEach((btn) =>
    btn.addEventListener('click', () => updateDeliveryStatus(btn.dataset.id, 'out_for_delivery', null, btn))
  );
  activeEl.querySelectorAll('.js-complete').forEach((btn) =>
    btn.addEventListener('click', () => updateDeliveryStatus(btn.dataset.id, 'delivered', null, btn))
  );
  activeEl.querySelectorAll('.js-report-misuse').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const reason = window.prompt('Describe the customer no-show or misuse:');
      if (!reason) return;
      try {
        const { error } = await sb.rpc('report_user_misuse', {
          p_reported_user_id: btn.dataset.user,
          p_order_id: btn.dataset.order,
          p_reason: reason
        });
        if (error) throw error;
        showToast('Misuse report submitted to administrators.', 'success');
      } catch (err) {
        showToast(err.message || 'Unable to submit report.', 'error');
      }
    })
  );
}

async function respondAssignment(assignmentId, accept, reason = null, triggerBtn = null) {
  if (triggerBtn?.disabled) return;
  const card = triggerBtn?.closest('.order-card');
  const cardButtons = card ? Array.from(card.querySelectorAll('button')) : [];
  const prevText = triggerBtn ? triggerBtn.textContent : '';
  cardButtons.forEach((b) => {
    b.disabled = true;
  });
  if (triggerBtn) {
    triggerBtn.textContent = accept ? 'Accepting...' : 'Rejecting...';
  }
  try {
    const { error } = await sb.rpc('respond_to_delivery_assignment', {
      p_assignment_id: assignmentId,
      p_accept: accept,
      p_reason: reason
    });
    if (error) throw error;
    showToast(accept ? 'Delivery accepted!' : 'Delivery rejected and reassigned.', 'success');
    await Promise.all([loadPartner(), loadAssignments()]);
  } catch (err) {
    showToast(err.message || 'Failed to respond to assignment.', 'error');
    cardButtons.forEach((b) => {
      b.disabled = false;
    });
    if (triggerBtn) {
      triggerBtn.textContent = prevText;
    }
  }
}

async function updateDeliveryStatus(assignmentId, newStatus, pickupCode = null, triggerBtn = null) {
  if (triggerBtn?.disabled) return;
  const card = triggerBtn?.closest('.order-card');
  const cardButtons = card ? Array.from(card.querySelectorAll('button')) : [];
  const prevText = triggerBtn ? triggerBtn.textContent : '';
  cardButtons.forEach((b) => {
    b.disabled = true;
  });
  if (triggerBtn) {
    triggerBtn.textContent = 'Updating...';
  }
  try {
    const { error } = await sb.rpc('update_delivery_status', {
      p_assignment_id: assignmentId,
      p_new_status: newStatus,
      p_pickup_code: pickupCode
    });
    if (error) throw error;
    showToast(`Delivery marked as ${newStatus.replaceAll('_', ' ')}.`, 'success');
    await Promise.all([loadPartner(), loadAssignments()]);
  } catch (err) {
    showToast(err.message || 'Could not update delivery status.', 'error');
    cardButtons.forEach((b) => {
      b.disabled = false;
    });
    if (triggerBtn) {
      triggerBtn.textContent = prevText;
    }
  }
}

function setupEventHandlers() {
  wireTabs(document);
  bindSignOutButton(document.getElementById('signout-btn'));

  document.getElementById('toggle-available').addEventListener('change', async (e) => {
    const next = e.target.checked;
    try {
      const { error } = await sb
        .from('delivery_partners')
        .update({ is_available: next })
        .eq('id', partner.id);
      if (error) throw error;

      if (next) {
        await sb.rpc('claim_available_assignments_for_partner');
      }
      await Promise.all([loadPartner(), loadAssignments()]);
      showToast(next ? 'You are now online for deliveries.' : 'You are now offline.', 'success');
    } catch (err) {
      e.target.checked = !next;
      showToast(err.message || 'Unable to update availability.', 'error');
    }
  });

  async function savePartnerCoords(latitude, longitude) {
    const { error } = await sb
      .from('delivery_partners')
      .update({
        current_latitude: latitude,
        current_longitude: longitude,
        last_location_at: new Date().toISOString()
      })
      .eq('id', partner.id);
    if (error) throw error;
    if (partner.is_available) {
      await sb.rpc('claim_available_assignments_for_partner');
    }
    await Promise.all([loadPartner(), loadAssignments()]);
  }

  document.getElementById('update-gps-btn').addEventListener('click', async () => {
    try {
      const coords = await getBrowserLocation();
      await savePartnerCoords(coords.latitude, coords.longitude);
      showToast('GPS location updated.', 'success');
    } catch (err) {
      showToast(err.message || 'Could not update location.', 'warning');
    }
  });
}

function subscribeRealtime() {
  if (!partner) return;
  sb.channel(`partner-${partner.id}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'delivery_assignments', filter: `partner_id=eq.${partner.id}` },
      () => Promise.all([loadPartner(), loadAssignments()])
    )
    .subscribe();
}

async function init() {
  const session = await requireRoleSession(['delivery'], document.getElementById('config-banner'));
  if (!session) return;

  sb = session.sb;
  currentUser = session.user;
  currentProfile = session.profile;
  document.getElementById('nav-user-name').textContent = currentProfile.full_name;

  setupEventHandlers();
  try {
    await loadPartner();
    if (partner.is_available && !partner.active_order_id) {
      await sb.rpc('claim_available_assignments_for_partner');
      await loadPartner();
    }
    await loadAssignments();
    subscribeRealtime();
  } catch (err) {
    showToast(err.message || 'Failed to load delivery console.', 'error');
  }
}

init();
