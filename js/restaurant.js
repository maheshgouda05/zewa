// ============================================================================
// ZEWA Restaurant / Food Cart Dashboard
// ============================================================================
import { ZEWA_CONFIG } from './config.js';
import { requireRoleSession, bindSignOutButton } from './auth.js?v=4';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  statusBadge,
  showToast,
  setAlert,
  wireTabs
} from './ui.js?v=4';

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

async function uploadFoodPhoto(file) {
  if (!file || !restaurant) return { image_path: null, image_url: null };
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

  setAlert(setupAlert, '');
  document.getElementById('restaurant-title').textContent = restaurant.name;
  document.getElementById('restaurant-subtitle').textContent = `${restaurant.business_type.replace('_', ' ')} • ${restaurant.address}`;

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
      delivery_partner:delivery_partners!orders_delivery_partner_id_fkey(id, vehicle_type, vehicle_number, profile:profiles(full_name, phone))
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
    btn.addEventListener('click', () => toggleFoodAvailability(btn.dataset.id));
  });
  container.querySelectorAll('.js-delete-food').forEach((btn) => {
    btn.addEventListener('click', () => deleteFoodListing(btn.dataset.id));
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
    if (order.status === 'confirmed') {
      actionsHtml += `<button class="btn btn-primary btn-sm js-order-status" data-id="${escapeHtml(order.id)}" data-status="preparing" type="button">Start Preparing</button>`;
    }
    if (['confirmed', 'preparing'].includes(order.status)) {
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
        <div style="display:flex; gap:8px; align-items:center;">
          <span class="pickup-pill">Pickup PIN: ${escapeHtml(order.pickup_code)}</span>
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
    btn.addEventListener('click', () => changeOrderStatus(btn.dataset.id, btn.dataset.status));
  });
  document.querySelectorAll('.js-complete-pickup').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = window.prompt('Enter the 6-digit customer pickup PIN:');
      if (code === null) return;
      changeOrderStatus(btn.dataset.id, 'completed', null, code);
    });
  });
  document.querySelectorAll('.js-mark-noshow').forEach((btn) => {
    btn.addEventListener('click', () => {
      const reason = window.prompt('Note for customer no-show:', 'Customer did not arrive before closing');
      if (reason === null) return;
      changeOrderStatus(btn.dataset.id, 'no_show', reason);
    });
  });
  document.querySelectorAll('.js-cancel-order').forEach((btn) => {
    btn.addEventListener('click', () => {
      const reason = window.prompt('Reason for cancelling order:');
      if (reason === null) return;
      changeOrderStatus(btn.dataset.id, 'cancelled', reason);
    });
  });
}

async function changeOrderStatus(orderId, newStatus, reason = null, pickupCode = null) {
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
    showToast(err.message || 'Could not update order status.', 'error');
  }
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
  document.getElementById('edit-food-photo').value = '';
  document.getElementById('edit-food-modal').classList.remove('hidden');
}

async function toggleFoodAvailability(foodId) {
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

  try {
    const { error } = await sb
      .from('food_items')
      .update({ is_available: target })
      .eq('id', foodId);
    if (error) throw error;
    showToast(target ? 'Listing is now live.' : 'Listing marked unavailable.', 'success');
    await loadFoodItems();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteFoodListing(foodId) {
  if (!window.confirm('Permanently delete this food listing and its stored photo?')) return;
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
    showToast(err.message || 'Unable to delete listing.', 'error');
  }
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

    const orig = Number(document.getElementById('food-original-price').value);
    const disc = Number(document.getElementById('food-discount-price').value);
    const qty = Number(document.getElementById('food-qty').value);
    const closingInput = document.getElementById('food-closing').value;
    const closingIso = new Date(closingInput).toISOString();

    if (disc > orig) {
      showToast('Discounted price cannot exceed original price.', 'warning');
      return;
    }
    if (new Date(closingIso).getTime() <= Date.now()) {
      showToast('Closing time must be in the future.', 'warning');
      return;
    }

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
        name: document.getElementById('food-name').value.trim(),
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
      showToast(err.message || 'Failed to publish food listing.', 'error');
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

    const orig = Number(document.getElementById('edit-food-orig').value);
    const disc = Number(document.getElementById('edit-food-disc').value);
    const qty = Number(document.getElementById('edit-food-qty').value);
    const closingIso = new Date(document.getElementById('edit-food-closing').value).toISOString();

    if (disc > orig) {
      showToast('Discounted price cannot exceed original price.', 'warning');
      return;
    }

    const btn = document.getElementById('edit-food-submit');
    btn.disabled = true;
    btn.textContent = 'Saving...';

    try {
      const updates = {
        name: document.getElementById('edit-food-name').value.trim(),
        description: document.getElementById('edit-food-desc').value.trim() || null,
        original_price: orig,
        base_discounted_price: disc,
        available_quantity: qty,
        total_quantity: Math.max(existing.total_quantity, qty + existing.reserved_quantity),
        closing_time: closingIso,
        is_available: qty > 0 && new Date(closingIso).getTime() > Date.now()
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
      showToast(err.message || 'Update failed.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save Changes';
    }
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
