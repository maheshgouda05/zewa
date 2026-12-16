// ============================================================================
// ZEWA Delivery Partner Dashboard
// ============================================================================
import { requireRoleSession, bindSignOutButton } from './auth.js?v=8';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  setAlert,
  getBrowserLocation,
  buildGoogleMapsSearchUrl,
  buildGoogleMapsDirectionsUrl,
  buildGoogleMapsEmbedUrl,
  isValidCoordinatePair,
  wireTabs,
  formatFriendlyError,
  withButtonLock
} from './ui.js?v=7';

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
  const approvalBanner = document.getElementById('partner-approval-banner');
  const toggleAvail = document.getElementById('toggle-available');
  const partnerStatus = partner.approval_status || 'approved';
  const suspendedActive = partner.suspended_until && new Date(partner.suspended_until).getTime() > Date.now();
  if (partnerStatus !== 'approved') {
    const reasonText = partner.rejection_reason ? ` Reason: ${partner.rejection_reason}` : '';
    const msg = partnerStatus === 'pending'
      ? 'Your delivery partner registration is pending administrator approval. You can go online once approved.'
      : `Your delivery partner account is ${partnerStatus}.${reasonText}`;
    setAlert(approvalBanner, msg, partnerStatus === 'pending' ? 'warning' : 'danger');
    toggleAvail.disabled = true;
  } else if (suspendedActive) {
    setAlert(
      approvalBanner,
      `Your delivery partner account is temporarily suspended until ${formatDateTime(partner.suspended_until)}.`,
      'danger'
    );
    toggleAvail.disabled = true;
  } else {
    setAlert(approvalBanner, '');
    toggleAvail.disabled = false;
  }

  toggleAvail.checked = Boolean(partner.is_available);
  document.getElementById('available-label').textContent = partner.is_available ? 'Online & Available' : 'Offline';
  document.getElementById('stat-status').textContent = partner.active_order_id
    ? 'On Delivery'
    : (partner.is_available ? 'Online' : 'Offline');
  document.getElementById('stat-completed').textContent = partner.completed_deliveries || 0;
  document.getElementById('stat-vehicle').textContent = partner.vehicle_number
    ? `${partner.vehicle_type} (${partner.vehicle_number})`
    : partner.vehicle_type;

  if (isValidCoordinatePair(partner.current_latitude, partner.current_longitude)) {
    document.getElementById('partner-location-text').textContent =
      `GPS set at ${Number(partner.current_latitude).toFixed(4)}, ${Number(partner.current_longitude).toFixed(4)}`;
  }
}

async function loadAssignments() {
  if (!partner) return;

  const { data, error } = await sb
    .from('delivery_assignments')
    .select(`
      *,
      order:orders(
        id,
        order_code,
        status,
        fulfillment_type,
        payment_method,
        total_amount,
        delivery_address,
        delivery_latitude,
        delivery_longitude,
        customer_notes,
        created_at,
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

function getTravelModeForVehicle(vehicleType) {
  if (vehicleType === 'bicycle') return 'bicycling';
  if (vehicleType === 'on_foot') return 'walking';
  return 'driving';
}

function renderPostAcceptGoogleMapsTracker(assign, order) {
  if (!['accepted', 'picked_up'].includes(assign.status)) return '';
  if (['delivered', 'completed', 'cancelled'].includes(order.status)) return '';

  const headingToCustomer = assign.status === 'picked_up';
  const targetLat = headingToCustomer ? order.delivery_latitude : order.restaurant?.latitude;
  const targetLon = headingToCustomer ? order.delivery_longitude : order.restaurant?.longitude;
  const targetAddr = headingToCustomer ? order.delivery_address : order.restaurant?.address;
  const stepLabel = headingToCustomer
    ? `Step 2: Navigate to Customer Drop (${order.customer?.full_name || 'Customer'})`
    : `Step 1: Navigate to Kitchen Pickup (${order.restaurant?.name || 'Kitchen'})`;

  const travelMode = getTravelModeForVehicle(partner?.vehicle_type);
  const originLat = partner?.current_latitude;
  const originLon = partner?.current_longitude;

  const activeRouteUrl = buildGoogleMapsDirectionsUrl({
    originLat,
    originLon,
    destLat: targetLat,
    destLon: targetLon,
    destAddress: targetAddr,
    travelMode
  });

  const fullTripUrl = buildGoogleMapsDirectionsUrl({
    originLat,
    originLon,
    waypointLat: order.restaurant?.latitude,
    waypointLon: order.restaurant?.longitude,
    destLat: order.delivery_latitude,
    destLon: order.delivery_longitude,
    destAddress: order.delivery_address,
    travelMode
  });

  const embedUrl = buildGoogleMapsEmbedUrl({
    originLat,
    originLon,
    destLat: targetLat,
    destLon: targetLon,
    destAddress: targetAddr
  });

  return `
    <div class="delivery-map-tracker">
      <div class="delivery-map-head">
        <div>
          <span class="badge ${headingToCustomer ? 'badge-amber' : 'badge-info'}">${headingToCustomer ? 'Drop Leg' : 'Pickup Leg'}</span>
          <strong style="margin-left: 6px; font-size: 0.92rem;">${escapeHtml(stepLabel)}</strong>
        </div>
        ${embedUrl ? '<button class="btn btn-ghost btn-sm js-toggle-live-map" type="button">Hide Map</button>' : ''}
      </div>
      ${embedUrl
        ? `<iframe class="delivery-map-frame" src="${escapeHtml(embedUrl)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Google Maps Live Delivery Route"></iframe>`
        : '<p class="help-text" style="margin: 0 0 10px;">Coordinates missing for destination address.</p>'}
      <div class="delivery-map-actions">
        ${activeRouteUrl
          ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(activeRouteUrl)}" target="_blank" rel="noopener noreferrer">Track Active Route in Google Maps &nearr;</a>`
          : ''}
        ${!headingToCustomer && fullTripUrl
          ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(fullTripUrl)}" target="_blank" rel="noopener noreferrer">Full Route (Pickup &rarr; Drop) &nearr;</a>`
          : ''}
        <button class="btn btn-secondary btn-sm js-refresh-route-gps" type="button">Refresh My GPS &amp; Route</button>
      </div>
    </div>
  `;
}

function renderAssignmentCard(assign, isActive) {
  const order = assign.order;
  if (!order) return '';

  const itemsHtml = (order.order_items || [])
    .map((oi) => `<li>${oi.quantity} &times; ${escapeHtml(oi.food_name)}</li>`)
    .join('');

  const pickupMapUrl = buildGoogleMapsSearchUrl(order.restaurant?.latitude, order.restaurant?.longitude, order.restaurant?.address);
  const dropMapUrl = buildGoogleMapsSearchUrl(order.delivery_latitude, order.delivery_longitude, order.delivery_address);
  const liveTrackerHtml = isActive ? renderPostAcceptGoogleMapsTracker(assign, order) : '';

  let actionsHtml = '';
  if (assign.status === 'offered') {
    actionsHtml = `
      <button class="btn btn-primary btn-sm js-accept" data-id="${escapeHtml(assign.id)}" type="button">Accept Delivery</button>
      <button class="btn btn-danger btn-sm js-reject" data-id="${escapeHtml(assign.id)}" type="button">Reject</button>
    `;
  } else if (assign.status === 'accepted') {
    const isFoodReady = order.status === 'ready_for_pickup';
    actionsHtml = `
      <button class="btn btn-primary btn-sm js-pickup" data-id="${escapeHtml(assign.id)}" type="button" ${isFoodReady ? '' : 'disabled'}>Confirm Pickup (PIN)</button>
      ${isFoodReady ? '' : '<span class="help-text">Waiting for kitchen to mark order Ready for Pickup.</span>'}
    `;
  } else if (assign.status === 'picked_up') {
    if (order.status === 'picked_up') {
      actionsHtml += `<button class="btn btn-primary btn-sm js-out-delivery" data-id="${escapeHtml(assign.id)}" type="button">Start Delivery (Out for Delivery)</button>`;
    } else if (order.status === 'out_for_delivery') {
      actionsHtml += `<button class="btn btn-primary btn-sm js-complete" data-id="${escapeHtml(assign.id)}" type="button">Complete Delivery (Customer PIN)</button>`;
    }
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
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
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
          ${pickupMapUrl ? `<div style="margin-top:4px;"><a class="help-text" href="${escapeHtml(pickupMapUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600; color:var(--brand);">Open Pickup in Maps &rarr;</a></div>` : ''}
        </div>

        <div>
          <div class="help-text">Customer Delivery</div>
          <div><strong>${escapeHtml(order.customer?.full_name || 'Customer')}</strong></div>
          <div class="help-text">${escapeHtml(order.delivery_address || 'No address')}</div>
          <div class="help-text">${escapeHtml(order.customer?.phone || '')}</div>
          ${dropMapUrl ? `<div style="margin-top:4px;"><a class="help-text" href="${escapeHtml(dropMapUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600; color:var(--brand);">Open Drop in Maps &rarr;</a></div>` : ''}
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
      ${liveTrackerHtml}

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

  activeEl.querySelectorAll('.js-toggle-live-map').forEach((btn) =>
    btn.addEventListener('click', () => {
      const tracker = btn.closest('.delivery-map-tracker');
      const frame = tracker?.querySelector('.delivery-map-frame');
      if (!frame) return;
      const isHidden = frame.classList.toggle('hidden');
      btn.textContent = isHidden ? 'Show Live Map' : 'Hide Map';
    })
  );
  activeEl.querySelectorAll('.js-refresh-route-gps').forEach((btn) =>
    btn.addEventListener('click', () => captureAndSavePartnerGps(btn))
  );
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
      const cleanPin = pin.trim();
      if (!/^\d{6}$/.test(cleanPin)) {
        showToast('Enter a valid 6-digit numeric Pickup PIN.', 'warning');
        return;
      }
      updateDeliveryStatus(btn.dataset.id, 'picked_up', cleanPin, null, btn);
    })
  );
  activeEl.querySelectorAll('.js-out-delivery').forEach((btn) =>
    btn.addEventListener('click', () => updateDeliveryStatus(btn.dataset.id, 'out_for_delivery', null, null, btn))
  );
  activeEl.querySelectorAll('.js-complete').forEach((btn) =>
    btn.addEventListener('click', () => {
      const deliveryPin = window.prompt('Ask the customer for their 6-digit Delivery PIN to confirm delivery:');
      if (deliveryPin === null) return;
      const cleanDeliveryPin = deliveryPin.trim();
      if (!/^\d{6}$/.test(cleanDeliveryPin)) {
        showToast('Enter the customer\'s valid 6-digit numeric Delivery PIN.', 'warning');
        return;
      }
      updateDeliveryStatus(btn.dataset.id, 'delivered', null, cleanDeliveryPin, btn);
    })
  );
  activeEl.querySelectorAll('.js-report-misuse').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const reason = window.prompt('Describe the customer no-show or misuse:');
      if (!reason || !reason.trim()) return;
      await withButtonLock(btn, 'Reporting...', async () => {
        try {
          const { error } = await sb.rpc('report_user_misuse', {
            p_reported_user_id: btn.dataset.user,
            p_order_id: btn.dataset.order,
            p_reason: reason.trim()
          });
          if (error) throw error;
          showToast('Misuse report submitted to administrators.', 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'Unable to submit report.'), 'error');
        }
      });
    })
  );
}

async function respondAssignment(assignmentId, accept, reason = null, triggerBtn = null) {
  await withButtonLock(triggerBtn, accept ? 'Accepting...' : 'Rejecting...', async () => {
    try {
      const { error } = await sb.rpc('respond_to_delivery_assignment', {
        p_assignment_id: assignmentId,
        p_accept: accept,
        p_reason: reason
      });
      if (error) throw error;
      showToast(
        accept
          ? 'Delivery accepted! Google Maps live tracking is now active on this order.'
          : 'Delivery rejected and passed to next partner.',
        'success'
      );
      await Promise.all([loadPartner(), loadAssignments()]);
    } catch (err) {
      showToast(formatFriendlyError(err, 'Failed to respond to assignment.'), 'error');
    }
  });
}

async function updateDeliveryStatus(assignmentId, newStatus, pickupCode = null, deliveryCode = null, triggerBtn = null) {
  await withButtonLock(triggerBtn, 'Updating...', async () => {
    try {
      const { error } = await sb.rpc('update_delivery_status', {
        p_assignment_id: assignmentId,
        p_new_status: newStatus,
        p_pickup_code: pickupCode,
        p_delivery_code: deliveryCode
      });
      if (error) throw error;
      const msg = newStatus === 'delivered'
        ? 'Delivery completed!'
        : `Delivery marked as ${newStatus.replaceAll('_', ' ')}.`;
      showToast(msg, 'success');
      await Promise.all([loadPartner(), loadAssignments()]);
    } catch (err) {
      showToast(formatFriendlyError(err, 'Could not update delivery status.'), 'error');
    }
  });
}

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

async function captureAndSavePartnerGps(triggerBtn) {
  await withButtonLock(triggerBtn, 'Updating GPS...', async () => {
    try {
      const coords = await getBrowserLocation();
      await savePartnerCoords(coords.latitude, coords.longitude);
      showToast('GPS location updated & route refreshed.', 'success');
    } catch (err) {
      showToast(formatFriendlyError(err, 'Could not update location.'), 'warning');
    }
  });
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

  document.getElementById('update-gps-btn').addEventListener('click', (ev) => {
    captureAndSavePartnerGps(ev.currentTarget);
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
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'orders', filter: `delivery_partner_id=eq.${partner.id}` },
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
