// ============================================================================
// ZEWA Restaurant / Food Cart Dashboard
// ============================================================================
import { ZEWA_CONFIG } from './config.js';
import { requireRoleSession, bindSignOutButton } from './auth.js?v=7';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  setAlert,
  getBrowserLocation,
  wireTabs,
  formatFriendlyError,
  withButtonLock
} from './ui.js?v=6';

const PLACEHOLDER_IMG = '../assets/images/food-placeholder.svg';

let sb = null;
let currentUser = null;
let currentProfile = null;
let restaurant = null;
let foodItems = [];
let orders = [];

function toLocalInputValue(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date(Date.now() + 2 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function generateUniqueId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function validateFoodImage(file) {
  if (!file) return;
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    throw new Error('Food photo must be JPG, PNG, or WebP.');
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error('Food photo must be 5 MB or smaller.');
  }
}

async function uploadFoodPhoto(file) {
  if (!file || !restaurant) return { image_path: null, image_url: null };
  validateFoodImage(file);
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
  const safeName = `${generateUniqueId()}.${ext}`;
  const path = `${restaurant.id}/${safeName}`;

  const { error: uploadErr } = await sb.storage
    .from(ZEWA_CONFIG.FOOD_IMAGES_BUCKET)
    .upload(path, file, { upsert: false, contentType: file.type });

  if (uploadErr) throw uploadErr;

  const { data: pub } = sb.storage
    .from(ZEWA_CONFIG.FOOD_IMAGES_BUCKET)
    .getPublicUrl(path);

  return {
    image_path: path,
    image_url: pub?.publicUrl || null
  };
}

async function removeStoragePhoto(path) {
  if (!path) return;
  const { error } = await sb.storage
    .from(ZEWA_CONFIG.FOOD_IMAGES_BUCKET)
    .remove([path]);
  if (error) {
    console.warn('Storage photo cleanup warning:', error.message);
  }
}

async function loadRestaurant() {
  let { data, error } = await sb
    .from('restaurants')
    .select('*')
    .eq('owner_id', currentUser.id)
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    const meta = currentUser.user_metadata || {};
    const fallbackName = String(meta.restaurant_name || currentProfile?.full_name || 'Partner Kitchen').trim();
    const fallbackAddr = String(meta.restaurant_address || currentProfile?.address_text || 'Address pending').trim();
    const created = await sb
      .from('restaurants')
      .insert({
        owner_id: currentUser.id,
        name: fallbackName.length >= 2 ? fallbackName : 'Partner Kitchen',
        business_type: ['restaurant', 'food_cart', 'bakery', 'cafe'].includes(meta.business_type)
          ? meta.business_type
          : 'restaurant',
        address: fallbackAddr || 'Address pending',
        latitude: Number.isFinite(Number(meta.latitude)) ? Number(meta.latitude) : 0,
        longitude: Number.isFinite(Number(meta.longitude)) ? Number(meta.longitude) : 0,
        phone: currentProfile?.phone || null
      })
      .select('*')
      .single();

    if (created.error) {
      if (created.error.code === '23505') {
        const retry = await sb
          .from('restaurants')
          .select('*')
          .eq('owner_id', currentUser.id)
          .maybeSingle();
        if (retry.error) throw retry.error;
        data = retry.data;
      } else {
        throw created.error;
      }
    } else {
      data = created.data;
    }
  }

  restaurant = data;

  const setupAlert = document.getElementById('setup-alert');
  if (!restaurant) {
    setAlert(
      setupAlert,
      'Unable to load restaurant record for this account. Try refreshing the page.',
      'warning'
    );
    document.getElementById('restaurant-title').textContent = 'Kitchen Not Found';
    document.getElementById('restaurant-subtitle').textContent = 'Unable to load restaurant record.';
    return;
  }

  const openToggle = document.getElementById('toggle-kitchen-open');
  const approvalStatus = restaurant.approval_status || (restaurant.verified ? 'approved' : 'pending');
  if (approvalStatus !== 'approved') {
    const reasonText = restaurant.rejection_reason ? ` Reason: ${restaurant.rejection_reason}` : '';
    const msg = approvalStatus === 'pending'
      ? 'Your kitchen registration is pending administrator approval. Listings will go live once approved.'
      : `Your kitchen account is ${approvalStatus}.${reasonText}`;
    setAlert(setupAlert, msg, approvalStatus === 'pending' ? 'warning' : 'danger');
    openToggle.disabled = true;
  } else {
    setAlert(setupAlert, '');
    openToggle.disabled = false;
  }

  renderRestaurantHeader();
}

function renderRestaurantHeader() {
  if (!restaurant) return;
  document.getElementById('restaurant-title').textContent = restaurant.name;
  const lat = Number(restaurant.latitude);
  const lon = Number(restaurant.longitude);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0);
  const locNote = hasCoords
    ? `GPS: ${lat.toFixed(4)}, ${lon.toFixed(4)}`
    : 'GPS not set (click Edit Collection Location)';
  document.getElementById('restaurant-subtitle').textContent =
    `${restaurant.business_type.replace('_', ' ')} • ${restaurant.address} • ${locNote}`;

  const openToggle = document.getElementById('toggle-kitchen-open');
  openToggle.checked = Boolean(restaurant.is_open);
  document.getElementById('kitchen-open-label').textContent = restaurant.is_open ? 'Kitchen Open' : 'Kitchen Closed';
}

async function loadFoodItems() {
  if (!restaurant) {
    foodItems = [];
    renderFoodListings();
    return;
  }

  // Run expiry cleanup so past closing-time items reflect accurately
  await sb.rpc('expire_stale_listings_and_reservations');

  const { data, error } = await sb
    .from('food_items')
    .select('*')
    .eq('restaurant_id', restaurant.id)
    .order('created_at', { ascending: false });

  if (error) throw error;
  foodItems = data || [];
  renderFoodListings();
  updateStats();
}

async function loadOrders() {
  if (!restaurant) {
    orders = [];
    renderOrders();
    return;
  }

  const { data, error } = await sb
    .from('orders')
    .select(`
      *,
      customer:profiles!orders_customer_id_fkey(id, full_name, phone, email),
      order_items(*),
      delivery_partner:delivery_partners!orders_delivery_partner_id_fkey(id, vehicle_type, vehicle_number, profile:profiles!delivery_partners_user_id_fkey(full_name, phone))
    `)
    .eq('restaurant_id', restaurant.id)
    .order('created_at', { ascending: false });

  if (error) throw error;
  orders = data || [];
  renderOrders();
  updateStats();
}

function updateStats() {
  const now = Date.now();
  const active = foodItems.filter(
    (f) => f.is_available && f.available_quantity > 0 && new Date(f.closing_time).getTime() > now
  );
  const totalPortions = active.reduce((acc, f) => acc + Number(f.available_quantity || 0), 0);
  const incoming = orders.filter((o) =>
    ['confirmed', 'preparing', 'ready_for_pickup', 'assigned', 'picked_up', 'out_for_delivery'].includes(o.status)
  );
  const completed = orders.filter((o) => ['completed', 'delivered'].includes(o.status));

  document.getElementById('stat-active-listings').textContent = active.length;
  document.getElementById('stat-portions-left').textContent = totalPortions;
  document.getElementById('stat-incoming-orders').textContent = incoming.length;
  document.getElementById('stat-completed-orders').textContent = completed.length;
}

function renderFoodListings() {
  const container = document.getElementById('food-listings-container');
  if (!restaurant) {
    container.className = 'empty-box';
    container.textContent = 'Restaurant record not loaded yet. Please refresh the page.';
    return;
  }

  if (foodItems.length === 0) {
    container.className = 'empty-box';
    container.textContent = 'No surplus listings yet. Add your first surplus food item on the left.';
    return;
  }

  container.className = 'food-grid';
  const now = Date.now();

  container.innerHTML = foodItems.map((item) => {
    const expired = new Date(item.closing_time).getTime() <= now;
    const isSoldOut = item.available_quantity <= 0 && item.reserved_quantity <= 0;
    let stateBadge = '<span class="badge badge-success">Live</span>';
    if (expired) stateBadge = '<span class="badge badge-neutral">Closed (Past Time)</span>';
    else if (isSoldOut) stateBadge = '<span class="badge badge-danger">Sold Out</span>';
    else if (!item.is_available) stateBadge = '<span class="badge badge-warning">Paused</span>';

    const imgUrl = item.image_url || PLACEHOLDER_IMG;

    return `
      <article class="food-card" data-id="${escapeHtml(item.id)}">
        <div class="food-thumb">
          <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(item.name)}" onerror="this.src='${PLACEHOLDER_IMG}'">
          <span class="food-diet-tag">${escapeHtml(item.dietary_tag.replace('_', '-'))}</span>
        </div>
        <div class="food-body">
          <div class="food-meta">
            <span>${escapeHtml(item.category)}</span>
            ${stateBadge}
          </div>
          <h3 class="food-title">${escapeHtml(item.name)}</h3>
          <p class="food-desc">${escapeHtml(item.description || 'No description')}</p>
          <div class="price-row">
            <span class="price-current">${formatCurrency(item.base_discounted_price)}</span>
            <span class="price-original">${formatCurrency(item.original_price)}</span>
          </div>
          <div class="help-text num">
            Available: <strong>${item.available_quantity}</strong> | Reserved: <strong>${item.reserved_quantity}</strong><br>
            Closes: ${escapeHtml(formatDateTime(item.closing_time))}
          </div>
        </div>
        <div class="food-footer" style="flex-wrap: wrap;">
          <button class="btn btn-secondary btn-sm js-edit-food" data-id="${escapeHtml(item.id)}" type="button">Edit</button>
          <button class="btn btn-secondary btn-sm js-toggle-food" data-id="${escapeHtml(item.id)}" type="button">
            ${item.is_available ? 'Mark Sold/Off' : 'Mark Available'}
          </button>
          <button class="btn btn-danger btn-sm js-delete-food" data-id="${escapeHtml(item.id)}" type="button">Delete</button>
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('.js-edit-food').forEach((btn) => {
    btn.addEventListener('click', () => openEditFoodModal(btn.dataset.id));
  });
  container.querySelectorAll('.js-toggle-food').forEach((btn) => {
    btn.addEventListener('click', () => toggleFoodAvailability(btn.dataset.id, btn));
  });
  container.querySelectorAll('.js-delete-food').forEach((btn) => {
    btn.addEventListener('click', () => deleteFoodListing(btn.dataset.id, btn));
  });
}

function renderOrderCard(order, isIncoming) {
  const itemsHtml = (order.order_items || [])
    .map((oi) => `<li>${oi.quantity} &times; ${escapeHtml(oi.food_name)} (${formatCurrency(oi.line_total)})</li>`)
    .join('');

  const partnerName = order.delivery_partner?.profile?.full_name;
  const partnerPhone = order.delivery_partner?.profile?.phone;

  let actionsHtml = '';
  if (isIncoming) {
    if (['confirmed', 'assigned'].includes(order.status)) {
      actionsHtml += `<button class="btn btn-primary btn-sm js-order-status" data-id="${escapeHtml(order.id)}" data-status="preparing" type="button">Start Preparing</button>`;
    }
    if (['confirmed', 'assigned', 'preparing'].includes(order.status)) {
      actionsHtml += `<button class="btn btn-amber btn-sm js-order-status" data-id="${escapeHtml(order.id)}" data-status="ready_for_pickup" type="button">Mark Ready for Pickup</button>`;
    }
    if (order.fulfillment_type === 'pickup' && ['confirmed', 'preparing', 'ready_for_pickup'].includes(order.status)) {
      actionsHtml += `<button class="btn btn-primary btn-sm js-complete-pickup" data-id="${escapeHtml(order.id)}" type="button">Verify Code &amp; Complete</button>`;
    }
    if (['confirmed', 'preparing', 'ready_for_pickup', 'assigned'].includes(order.status)) {
      actionsHtml += `<button class="btn btn-secondary btn-sm js-mark-noshow" data-id="${escapeHtml(order.id)}" type="button">Mark No-Show</button>`;
      actionsHtml += `<button class="btn btn-danger btn-sm js-cancel-order" data-id="${escapeHtml(order.id)}" type="button">Cancel Order</button>`;
    }
  }

  return `
    <article class="order-card">
      <div class="order-card-head">
        <div>
          <strong>${escapeHtml(order.order_code)}</strong>
          <span class="help-text" style="margin-left: 8px;">${escapeHtml(formatDateTime(order.created_at))}</span>
        </div>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          ${order.fulfillment_type === 'delivery' && isIncoming
            ? `<span class="pickup-pill" title="Share this PIN with the delivery partner at counter">Partner Pickup PIN: ${escapeHtml(order.pickup_code)}</span>`
            : ''}
          ${statusBadge(order.status)}
        </div>
      </div>

      <div class="order-card-grid">
        <div>
          <div class="help-text">Customer</div>
          <div><strong>${escapeHtml(order.customer?.full_name || 'Customer')}</strong></div>
          <div class="help-text">${escapeHtml(order.customer?.phone || '')}</div>
        </div>
        <div>
          <div class="help-text">Fulfillment &amp; Payment</div>
          <div>
            <strong>${escapeHtml(order.fulfillment_type.toUpperCase())}</strong> • ${formatCurrency(order.total_amount)}
            (${order.payment_method === 'cod' ? 'COD' : 'Online'})
          </div>
          <div class="help-text">${escapeHtml(order.delivery_address || 'Customer pickup at counter')}</div>
        </div>
        <div>
          <div class="help-text">Delivery Partner</div>
          <div>${partnerName ? `${escapeHtml(partnerName)} (${escapeHtml(partnerPhone || 'No phone')})` : (order.fulfillment_type === 'delivery' ? 'Awaiting partner' : 'Self-pickup')}</div>
        </div>
      </div>

      <ul style="margin: 0 0 12px; padding-left: 18px; font-size: 0.9rem;">${itemsHtml}</ul>
      ${order.customer_notes ? `<p class="help-text" style="margin: 0 0 10px;">Note: ${escapeHtml(order.customer_notes)}</p>` : ''}
      ${order.cancellation_reason ? `<p class="help-text" style="margin: 0 0 10px; color: var(--danger);">Reason: ${escapeHtml(order.cancellation_reason)}</p>` : ''}

      ${actionsHtml ? `<div class="order-actions">${actionsHtml}</div>` : ''}
    </article>
  `;
}

function renderOrders() {
  const incomingEl = document.getElementById('incoming-orders-container');
  const historyEl = document.getElementById('history-orders-container');

  const incoming = orders.filter((o) =>
    ['confirmed', 'preparing', 'ready_for_pickup', 'assigned', 'picked_up', 'out_for_delivery'].includes(o.status)
  );
  const history = orders.filter((o) =>
    ['completed', 'delivered', 'cancelled', 'no_show', 'expired', 'pending_payment'].includes(o.status)
  );

  if (incoming.length === 0) {
    incomingEl.className = 'empty-box';
    incomingEl.textContent = 'No incoming confirmed orders right now.';
  } else {
    incomingEl.className = 'orders-list';
    incomingEl.innerHTML = incoming.map((o) => renderOrderCard(o, true)).join('');
  }

  if (history.length === 0) {
    historyEl.className = 'empty-box';
    historyEl.textContent = 'No completed or cancelled orders yet.';
  } else {
    historyEl.className = 'orders-list';
    historyEl.innerHTML = history.map((o) => renderOrderCard(o, false)).join('');
  }

  document.querySelectorAll('.js-order-status').forEach((btn) => {
    btn.addEventListener('click', () => changeOrderStatus(btn.dataset.id, btn.dataset.status, null, null, btn));
  });
  document.querySelectorAll('.js-complete-pickup').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = window.prompt('Ask the customer for their 6-digit Pickup PIN:');
      if (code === null) return;
      const cleanCode = code.trim();
      if (!/^\d{6}$/.test(cleanCode)) {
        showToast('Enter a valid 6-digit numeric Pickup PIN.', 'warning');
        return;
      }
      changeOrderStatus(btn.dataset.id, 'completed', null, cleanCode, btn);
    });
  });
  document.querySelectorAll('.js-mark-noshow').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!window.confirm('Mark this customer as No-Show? This records a strike against their account.')) return;
      const reason = window.prompt('Note for customer no-show:', 'Customer did not arrive before closing');
      if (reason === null) return;
      changeOrderStatus(btn.dataset.id, 'no_show', reason, null, btn);
    });
  });
  document.querySelectorAll('.js-cancel-order').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!window.confirm('Cancel this order and restore any remaining pre-pickup inventory?')) return;
      const reason = window.prompt('Reason for cancelling order:');
      if (reason === null) return;
      changeOrderStatus(btn.dataset.id, 'cancelled', reason, null, btn);
    });
  });
}

async function changeOrderStatus(orderId, newStatus, reason = null, pickupCode = null, triggerBtn = null) {
  await withButtonLock(triggerBtn, 'Updating...', async () => {
    try {
      const { error } = await sb.rpc('update_order_status_by_restaurant', {
        p_order_id: orderId,
        p_new_status: newStatus,
        p_reason: reason,
        p_pickup_code: pickupCode
      });
      if (error) throw error;
      showToast(`Order updated to ${newStatus.replaceAll('_', ' ')}.`, 'success');
      await loadOrders();
    } catch (err) {
      showToast(formatFriendlyError(err, 'Could not update order status.'), 'error');
    }
  });
}

function openEditFoodModal(foodId) {
  const item = foodItems.find((f) => f.id === foodId);
  if (!item) return;

  document.getElementById('edit-food-id').value = item.id;
  document.getElementById('edit-food-name').value = item.name;
  document.getElementById('edit-food-desc').value = item.description || '';
  document.getElementById('edit-food-orig').value = item.original_price;
  document.getElementById('edit-food-disc').value = item.base_discounted_price;
  document.getElementById('edit-food-qty').value = item.available_quantity;
  document.getElementById('edit-food-closing').value = toLocalInputValue(item.closing_time);
  document.getElementById('edit-food-active').checked = Boolean(item.is_available && !item.manually_disabled);
  document.getElementById('edit-food-photo').value = '';
  document.getElementById('edit-food-modal').classList.remove('hidden');
}

function openEditLocationModal() {
  if (!restaurant) return;
  document.getElementById('edit-loc-address').value = restaurant.address || '';
  document.getElementById('edit-loc-lat').value =
    Number.isFinite(Number(restaurant.latitude)) ? restaurant.latitude : '';
  document.getElementById('edit-loc-lon').value =
    Number.isFinite(Number(restaurant.longitude)) ? restaurant.longitude : '';

  const statusEl = document.getElementById('edit-loc-status');
  statusEl.textContent = '';
  statusEl.classList.add('hidden');
  document.getElementById('edit-location-modal').classList.remove('hidden');
}

async function toggleFoodAvailability(foodId, triggerBtn = null) {
  const item = foodItems.find((f) => f.id === foodId);
  if (!item) return;
  const target = !item.is_available;

  if (target && item.available_quantity <= 0) {
    showToast('Increase available quantity above 0 before marking available.', 'warning');
    return;
  }
  if (target && new Date(item.closing_time).getTime() <= Date.now()) {
    showToast('Extend closing time into the future before reopening.', 'warning');
    return;
  }

  await withButtonLock(triggerBtn, 'Saving...', async () => {
    try {
      const { error } = await sb
        .from('food_items')
        .update({ is_available: target, manually_disabled: !target })
        .eq('id', foodId);
      if (error) throw error;
      showToast(target ? 'Listing is now live.' : 'Listing marked sold/unavailable.', 'success');
      await loadFoodItems();
    } catch (err) {
      showToast(formatFriendlyError(err, 'Unable to update listing availability.'), 'error');
    }
  });
}

async function deleteFoodListing(foodId, triggerBtn = null) {
  if (!window.confirm('Permanently delete this food listing and its stored photo?')) return;
  await withButtonLock(triggerBtn, 'Deleting...', async () => {
    try {
      const { data, error } = await sb.rpc('delete_food_item_safely', {
        p_food_item_id: foodId
      });
      if (error) throw error;

      if (data?.image_path) {
        await removeStoragePhoto(data.image_path);
      }
      showToast('Food listing and photo removed.', 'success');
      await loadFoodItems();
    } catch (err) {
      showToast(formatFriendlyError(err, 'Unable to delete listing.'), 'error');
    }
  });
}

function setupEventHandlers() {
  wireTabs(document);
  bindSignOutButton(document.getElementById('signout-btn'));

  document.getElementById('food-closing').value = toLocalInputValue();

  document.getElementById('toggle-kitchen-open').addEventListener('change', async (e) => {
    if (!restaurant) {
      await loadRestaurant();
    }
    if (!restaurant) {
      e.target.checked = false;
      showToast('Kitchen record could not be loaded. Refresh and try again.', 'warning');
      return;
    }
    try {
      const { error } = await sb
        .from('restaurants')
        .update({ is_open: e.target.checked })
        .eq('id', restaurant.id);
      if (error) throw error;
      restaurant.is_open = e.target.checked;
      document.getElementById('kitchen-open-label').textContent = restaurant.is_open ? 'Kitchen Open' : 'Kitchen Closed';
      showToast(restaurant.is_open ? 'Kitchen is open for orders.' : 'Kitchen paused.', 'success');
    } catch (err) {
      e.target.checked = !e.target.checked;
      showToast(err.message, 'error');
    }
  });

  document.getElementById('add-food-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!restaurant) {
      try {
        await loadRestaurant();
      } catch (err) {
        showToast(err.message || 'Unable to load kitchen details.', 'error');
        return;
      }
    }
    if (!restaurant) {
      showToast('Kitchen record not found. Please refresh or re-login.', 'warning');
      return;
    }

    const foodName = document.getElementById('food-name').value.trim();
    const orig = Number(document.getElementById('food-original-price').value);
    const disc = Number(document.getElementById('food-discount-price').value);
    const qty = Number(document.getElementById('food-qty').value);
    const closingInput = document.getElementById('food-closing').value;
    const closingDate = new Date(closingInput);

    if (foodName.length < 2) {
      showToast('Food name must be at least 2 characters.', 'warning');
      return;
    }
    if (!Number.isFinite(orig) || orig <= 0 || !Number.isFinite(disc) || disc <= 0) {
      showToast('Enter valid prices greater than zero.', 'warning');
      return;
    }
    if (disc > orig) {
      showToast('Discounted price cannot exceed original price.', 'warning');
      return;
    }
    if (!Number.isInteger(qty) || qty < 1) {
      showToast('Available quantity must be a whole number of at least 1.', 'warning');
      return;
    }
    if (Number.isNaN(closingDate.getTime()) || closingDate.getTime() <= Date.now()) {
      showToast('Closing time must be in the future.', 'warning');
      return;
    }
    const closingIso = closingDate.toISOString();

    const btn = document.getElementById('add-food-submit');
    btn.disabled = true;
    btn.textContent = 'Publishing...';

    try {
      const file = document.getElementById('food-photo').files[0];
      let photo = { image_path: null, image_url: null };
      if (file) {
        try {
          photo = await uploadFoodPhoto(file);
        } catch (upErr) {
          throw new Error(`Photo upload error: ${upErr.message}`);
        }
      }

      const { error } = await sb.from('food_items').insert({
        restaurant_id: restaurant.id,
        name: foodName,
        description: document.getElementById('food-desc').value.trim() || null,
        category: document.getElementById('food-category').value,
        dietary_tag: document.getElementById('food-dietary').value,
        original_price: orig,
        base_discounted_price: disc,
        total_quantity: qty,
        available_quantity: qty,
        closing_time: closingIso,
        image_path: photo.image_path,
        image_url: photo.image_url,
        is_available: true
      });
      if (error) {
        if (photo.image_path) await removeStoragePhoto(photo.image_path);
        throw new Error(`Food listing error: ${error.message}`);
      }

      e.target.reset();
      document.getElementById('food-closing').value = toLocalInputValue();
      showToast('Surplus listing published.', 'success');
      await loadFoodItems();
    } catch (err) {
      showToast(formatFriendlyError(err, 'Failed to publish food listing.'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Publish Food Listing';
    }
  });

  // Edit food modal
  document.getElementById('close-edit-food-modal').addEventListener('click', () => {
    document.getElementById('edit-food-modal').classList.add('hidden');
  });

  document.getElementById('edit-food-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('edit-food-id').value;
    const existing = foodItems.find((f) => f.id === id);
    if (!existing) return;

    const foodName = document.getElementById('edit-food-name').value.trim();
    const orig = Number(document.getElementById('edit-food-orig').value);
    const disc = Number(document.getElementById('edit-food-disc').value);
    const qty = Number(document.getElementById('edit-food-qty').value);
    const closingDate = new Date(document.getElementById('edit-food-closing').value);
    const wantActive = document.getElementById('edit-food-active').checked;

    if (foodName.length < 2) {
      showToast('Food name must be at least 2 characters.', 'warning');
      return;
    }
    if (!Number.isFinite(orig) || orig <= 0 || !Number.isFinite(disc) || disc <= 0) {
      showToast('Enter valid prices greater than zero.', 'warning');
      return;
    }
    if (disc > orig) {
      showToast('Discounted price cannot exceed original price.', 'warning');
      return;
    }
    if (!Number.isInteger(qty) || qty < 0) {
      showToast('Available quantity cannot be negative.', 'warning');
      return;
    }
    if (Number.isNaN(closingDate.getTime())) {
      showToast('Enter a valid closing time.', 'warning');
      return;
    }

    const isFuture = closingDate.getTime() > Date.now();
    if (wantActive && qty <= 0) {
      showToast('Set available quantity above 0 or uncheck "Listing active".', 'warning');
      return;
    }
    if (wantActive && !isFuture) {
      showToast('Set a future closing time or uncheck "Listing active".', 'warning');
      return;
    }

    const closingIso = closingDate.toISOString();
    const btn = document.getElementById('edit-food-submit');
    btn.disabled = true;
    btn.textContent = 'Saving...';

    try {
      const updates = {
        name: foodName,
        description: document.getElementById('edit-food-desc').value.trim() || null,
        original_price: orig,
        base_discounted_price: disc,
        available_quantity: qty,
        total_quantity: Math.max(existing.total_quantity, qty + existing.reserved_quantity),
        closing_time: closingIso,
        manually_disabled: !wantActive,
        is_available: wantActive && qty > 0 && isFuture
      };

      const file = document.getElementById('edit-food-photo').files[0];
      if (file) {
        const photo = await uploadFoodPhoto(file);
        updates.image_path = photo.image_path;
        updates.image_url = photo.image_url;
      }

      const { error } = await sb.from('food_items').update(updates).eq('id', id);
      if (error) throw error;

      if (file && existing.image_path) {
        await removeStoragePhoto(existing.image_path);
      }

      document.getElementById('edit-food-modal').classList.add('hidden');
      showToast('Listing updated.', 'success');
      await loadFoodItems();
    } catch (err) {
      showToast(formatFriendlyError(err, 'Update failed.'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save Changes';
    }
  });

  // Edit food collection location modal
  const locModal = document.getElementById('edit-location-modal');
  const locStatus = document.getElementById('edit-loc-status');

  document.getElementById('edit-location-btn').addEventListener('click', async () => {
    if (!restaurant) {
      try {
        await loadRestaurant();
      } catch (err) {
        showToast(formatFriendlyError(err, 'Unable to load kitchen details.'), 'error');
        return;
      }
    }
    if (!restaurant) {
      showToast('Kitchen record not found. Please refresh or re-login.', 'warning');
      return;
    }
    openEditLocationModal();
  });

  document.getElementById('close-edit-location-modal').addEventListener('click', () => {
    locModal.classList.add('hidden');
  });

  locModal.addEventListener('click', (e) => {
    if (e.target === locModal) {
      locModal.classList.add('hidden');
    }
  });

  document.getElementById('use-current-location-btn').addEventListener('click', async () => {
    const geoBtn = document.getElementById('use-current-location-btn');
    await withButtonLock(geoBtn, 'Detecting...', async () => {
      try {
        const coords = await getBrowserLocation();
        document.getElementById('edit-loc-lat').value = coords.latitude;
        document.getElementById('edit-loc-lon').value = coords.longitude;
        locStatus.textContent = `Current GPS captured (${coords.latitude}, ${coords.longitude}). Check your pickup address above and click Save Collection Location.`;
        locStatus.classList.remove('hidden');
        showToast('Current GPS coordinates captured.', 'success');
      } catch (err) {
        locStatus.textContent = err.message || 'Unable to access current GPS location.';
        locStatus.classList.remove('hidden');
        showToast(err.message || 'Unable to get current location.', 'warning');
      }
    });
  });

  document.getElementById('edit-location-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!restaurant) {
      showToast('Kitchen record not loaded. Refresh and try again.', 'warning');
      return;
    }

    const address = document.getElementById('edit-loc-address').value.trim();
    const latRaw = document.getElementById('edit-loc-lat').value.trim();
    const lonRaw = document.getElementById('edit-loc-lon').value.trim();
    const lat = Number(latRaw);
    const lon = Number(lonRaw);

    if (address.length < 3) {
      showToast('Enter a collection address (at least 3 characters).', 'warning');
      return;
    }
    if (!latRaw || !lonRaw || !Number.isFinite(lat) || lat < -90 || lat > 90) {
      showToast('Enter a valid latitude between -90 and 90.', 'warning');
      return;
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      showToast('Enter a valid longitude between -180 and 180.', 'warning');
      return;
    }

    const saveBtn = document.getElementById('edit-loc-submit');
    await withButtonLock(saveBtn, 'Saving...', async () => {
      try {
        const { data, error } = await sb
          .from('restaurants')
          .update({
            address,
            latitude: lat,
            longitude: lon
          })
          .eq('id', restaurant.id)
          .select('*')
          .single();
        if (error) throw error;

        restaurant = data || { ...restaurant, address, latitude: lat, longitude: lon };
        renderRestaurantHeader();
        locModal.classList.add('hidden');
        showToast('Food collection location updated.', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'Unable to save collection location.'), 'error');
      }
    });
  });
}

function subscribeRealtime() {
  if (!restaurant) return;
  sb.channel(`restaurant-${restaurant.id}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'orders', filter: `restaurant_id=eq.${restaurant.id}` },
      () => loadOrders()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'food_items', filter: `restaurant_id=eq.${restaurant.id}` },
      () => loadFoodItems()
    )
    .subscribe();
}

async function init() {
  const session = await requireRoleSession(['restaurant'], document.getElementById('config-banner'));
  if (!session) return;

  sb = session.sb;
  currentUser = session.user;
  currentProfile = session.profile;

  document.getElementById('nav-user-name').textContent = currentProfile.full_name;
  setupEventHandlers();

  try {
    await loadRestaurant();
    await Promise.all([loadFoodItems(), loadOrders()]);
    subscribeRealtime();
  } catch (err) {
    const msg = err.message || 'Failed to load dashboard data.';
    setAlert(document.getElementById('setup-alert'), msg, 'danger');
    document.getElementById('food-listings-container').className = 'empty-box';
    document.getElementById('food-listings-container').textContent = msg;
    document.getElementById('incoming-orders-container').className = 'empty-box';
    document.getElementById('incoming-orders-container').textContent = msg;
    document.getElementById('history-orders-container').className = 'empty-box';
    document.getElementById('history-orders-container').textContent = msg;
    showToast(msg, 'error');
  }
}

init();
