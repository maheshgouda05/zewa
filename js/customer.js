// ============================================================================
// ZEWA Customer Marketplace & Order Tracking
// ============================================================================
import { ZEWA_CONFIG, isPaymentConfigured } from './config.js';
import { requireRoleSession, bindSignOutButton } from './auth.js?v=8';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  formatMinutesLeft,
  statusBadge,
  showToast,
  setAlert,
  getBrowserLocation,
  parseGoogleMapsOrCoords,
  buildGoogleMapsSearchUrl,
  buildGoogleMapsEmbedUrl,
  isValidCoordinatePair,
  wireTabs,
  formatFriendlyError,
  withButtonLock
} from './ui.js?v=7';

const PLACEHOLDER_IMG = '../assets/images/food-placeholder.svg';

let sb = null;
let currentUser = null;
let currentProfile = null;
let userCoords = { latitude: null, longitude: null };
let listings = [];
let orders = [];
let cart = []; // [{ food_item_id, restaurant_id, restaurant_name, name, dynamic_price, available_quantity, quantity }]
let countdownTimer = null;
let searchDebounceTimer = null;
let isPlacingOrder = false;
let customerMap = null;
let customerMarker = null;
let custAddressAutoFilled = false;

function getCartStorageKey() {
  return currentUser ? `zewa-cart-${currentUser.id}` : 'zewa-cart-guest';
}

function savePersistedCart() {
  if (!currentUser) return;
  try {
    const payload = {
      cart,
      fulfillment: document.getElementById('fulfillment-type')?.value || 'delivery',
      paymentMethod: document.getElementById('payment-method')?.value || 'cod',
      address: document.getElementById('delivery-address')?.value || '',
      notes: document.getElementById('order-notes')?.value || ''
    };
    window.localStorage.setItem(getCartStorageKey(), JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

function loadPersistedCart() {
  if (!currentUser) return;
  try {
    const raw = window.localStorage.getItem(getCartStorageKey());
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (Array.isArray(saved.cart)) {
      cart = saved.cart.filter((c) => c && c.food_item_id && c.quantity >= 1);
    }
    if (saved.fulfillment && ['delivery', 'pickup'].includes(saved.fulfillment)) {
      document.getElementById('fulfillment-type').value = saved.fulfillment;
    }
    if (saved.paymentMethod && ['cod', 'online'].includes(saved.paymentMethod)) {
      document.getElementById('payment-method').value = saved.paymentMethod;
    }
    if (typeof saved.address === 'string' && saved.address) {
      document.getElementById('delivery-address').value = saved.address;
    }
    if (typeof saved.notes === 'string') {
      document.getElementById('order-notes').value = saved.notes;
    }
  } catch {
    // Ignore malformed saved cart
  }
}

function clearPersistedCart() {
  cart = [];
  if (currentUser) {
    try {
      const raw = window.localStorage.getItem(getCartStorageKey());
      if (raw) {
        const saved = JSON.parse(raw);
        saved.cart = [];
        saved.notes = '';
        window.localStorage.setItem(getCartStorageKey(), JSON.stringify(saved));
      }
    } catch {
      // Ignore storage errors
    }
  }
  renderCart();
}

function reconcileCartWithLiveListings(liveAll = listings) {
  if (cart.length === 0) return;
  // Reconcile only when unfiltered or matching items are visible in unfiltered list
  let changed = false;
  const removedNames = [];
  const nextCart = [];

  for (const item of cart) {
    const live = liveAll.find((l) => l.id === item.food_item_id);
    if (!live || live.available_quantity <= 0) {
      removedNames.push(item.name);
      changed = true;
      continue;
    }
    const clampedQty = Math.min(item.quantity, live.available_quantity, ZEWA_CONFIG.MAX_ITEMS_PER_ORDER);
    if (clampedQty !== item.quantity || Number(live.dynamic_price) !== Number(item.dynamic_price)) {
      changed = true;
    }
    nextCart.push({
      food_item_id: live.id,
      restaurant_id: live.restaurant_id,
      restaurant_name: live.restaurant_name,
      name: live.name,
      dynamic_price: Number(live.dynamic_price),
      available_quantity: live.available_quantity,
      quantity: clampedQty
    });
  }

  if (changed) {
    cart = nextCart;
    savePersistedCart();
    renderCart();
    if (removedNames.length > 0) {
      showToast(`Removed unavailable item(s) from your cart: ${removedNames.join(', ')}`, 'warning');
    }
  }
}

function totalCartItems() {
  return cart.reduce((sum, item) => sum + item.quantity, 0);
}

async function checkRestrictions() {
  const banner = document.getElementById('restriction-banner');
  try {
    const { data, error } = await sb.rpc('check_customer_purchase_eligibility', {
      p_customer_id: currentUser.id
    });
    if (error) throw error;
    if (data && !data.eligible) {
      setAlert(banner, data.reason, 'danger');
    } else {
      setAlert(banner, '');
    }
  } catch (err) {
    console.warn('Eligibility check skipped:', err.message);
  }
}

function updateLocationUi() {
  const statusEl = document.getElementById('location-status-text');
  const hintEl = document.getElementById('delivery-coords-hint');
  const hasCoords = isValidCoordinatePair(userCoords.latitude, userCoords.longitude);

  if (statusEl) {
    statusEl.textContent = hasCoords
      ? `Showing nearby kitchens from ${Number(userCoords.latitude).toFixed(4)}, ${Number(userCoords.longitude).toFixed(4)}`
      : 'Set your location on the map or allow GPS to sort kitchens by distance.';
  }

  if (hintEl) {
    if (hasCoords) {
      const mapsUrl = buildGoogleMapsSearchUrl(userCoords.latitude, userCoords.longitude);
      hintEl.innerHTML =
        `Delivery pin set (${Number(userCoords.latitude).toFixed(4)}, ${Number(userCoords.longitude).toFixed(4)})` +
        (mapsUrl ? ` &bull; <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer">View on Google Maps &nearr;</a>` : '');
    } else {
      hintEl.textContent = 'No map pin set yet — tap "Set on Map" so delivery partners can navigate directly to you.';
    }
  }
}

async function saveCustomerCoords(latitude, longitude, addressText = null) {
  userCoords = { latitude, longitude };
  const updatePayload = { last_latitude: latitude, last_longitude: longitude };
  if (typeof addressText === 'string' && addressText.trim().length >= 3) {
    updatePayload.address_text = addressText.trim();
  }

  const { error } = await sb
    .from('profiles')
    .update(updatePayload)
    .eq('id', currentUser.id);
  if (error) throw error;

  if (updatePayload.address_text) {
    currentProfile.address_text = updatePayload.address_text;
    const addrInput = document.getElementById('delivery-address');
    if (addrInput) addrInput.value = updatePayload.address_text;
    savePersistedCart();
  }
  currentProfile.last_latitude = latitude;
  currentProfile.last_longitude = longitude;

  updateLocationUi();
  await loadListings();
}

async function requestLocation(saveToProfile = true) {
  const statusEl = document.getElementById('location-status-text');
  try {
    const coords = await getBrowserLocation();
    if (saveToProfile) {
      await saveCustomerCoords(coords.latitude, coords.longitude);
    } else {
      userCoords = coords;
      updateLocationUi();
      await loadListings();
    }
    showToast('Location updated.', 'success');
  } catch (err) {
    statusEl.textContent = 'Showing all kitchens (set your location on map or allow GPS anytime).';
    showToast(formatFriendlyError(err, 'Could not detect your location.'), 'warning');
  }
}

async function loadListings() {
  const container = document.getElementById('food-feed-container');
  const search = document.getElementById('filter-search').value.trim();
  const category = document.getElementById('filter-category').value;
  const dietary = document.getElementById('filter-dietary').value;
  const distVal = document.getElementById('filter-distance').value;

  const { data, error } = await sb.rpc('get_available_food', {
    p_lat: userCoords.latitude,
    p_lon: userCoords.longitude,
    p_search: search || null,
    p_category: category,
    p_dietary: dietary,
    p_max_distance_km: distVal ? Number(distVal) : null
  });

  if (error) {
    container.className = 'empty-box';
    container.textContent = formatFriendlyError(error, 'Unable to load available food right now.');
    return;
  }

  listings = data || [];
  // Only prune saved cart against unfiltered results so searching/filtering doesn't drop unrelated cart items
  const hasFilters = Boolean(search || category !== 'all' || dietary !== 'all' || distVal);
  if (!hasFilters) {
    reconcileCartWithLiveListings(listings);
  }
  renderListings();
}

function renderListings() {
  const container = document.getElementById('food-feed-container');
  if (listings.length === 0) {
    container.className = 'empty-box';
    container.textContent = 'No surplus food matches your filters right now.';
    return;
  }

  container.className = 'food-grid';
  container.innerHTML = listings.map((item) => {
    const imgUrl = item.image_url || PLACEHOLDER_IMG;
    const distLabel = item.distance_km !== null && item.distance_km !== undefined
      ? `${item.distance_km} km away`
      : item.restaurant_address;

    return `
      <article class="food-card">
        <div class="food-thumb">
          <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(item.name)}" onerror="this.src='${PLACEHOLDER_IMG}'">
          <span class="food-discount-tag">-${item.discount_percent}%</span>
          <span class="food-diet-tag">${escapeHtml(item.dietary_tag.replace('_', '-'))}</span>
        </div>
        <div class="food-body">
          <div class="food-meta">
            <span><strong>${escapeHtml(item.restaurant_name)}</strong></span>
            <span>${escapeHtml(formatMinutesLeft(item.minutes_left))}</span>
          </div>
          <h3 class="food-title">${escapeHtml(item.name)}</h3>
          <p class="food-desc">${escapeHtml(item.description || 'Fresh surplus portion available before closing.')}</p>
          <div class="help-text">${escapeHtml(distLabel)}</div>
          <div class="price-row">
            <span class="price-current">${formatCurrency(item.dynamic_price)}</span>
            <span class="price-original">${formatCurrency(item.original_price)}</span>
          </div>
        </div>
        <div class="food-footer">
          <span class="help-text num">${item.available_quantity} left</span>
          <button class="btn btn-primary btn-sm js-add-cart" data-id="${escapeHtml(item.id)}" type="button">Add to Cart</button>
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('.js-add-cart').forEach((btn) => {
    btn.addEventListener('click', () => addToCart(btn.dataset.id));
  });
}

function addToCart(foodId) {
  const item = listings.find((l) => l.id === foodId);
  if (!item) return;

  if (totalCartItems() >= ZEWA_CONFIG.MAX_ITEMS_PER_ORDER) {
    showToast(`Maximum ${ZEWA_CONFIG.MAX_ITEMS_PER_ORDER} food items allowed per order.`, 'warning');
    return;
  }

  if (cart.length > 0 && cart[0].restaurant_id !== item.restaurant_id) {
    const switchRest = window.confirm(
      `Your cart currently has items from "${cart[0].restaurant_name}". Clear cart and switch to "${item.restaurant_name}"?`
    );
    if (!switchRest) return;
    cart = [];
  }

  const existing = cart.find((c) => c.food_item_id === foodId);
  if (existing) {
    if (existing.quantity >= item.available_quantity) {
      showToast(`Only ${item.available_quantity} portion(s) available.`, 'warning');
      return;
    }
    existing.quantity += 1;
  } else {
    cart.push({
      food_item_id: item.id,
      restaurant_id: item.restaurant_id,
      restaurant_name: item.restaurant_name,
      name: item.name,
      dynamic_price: Number(item.dynamic_price),
      available_quantity: item.available_quantity,
      quantity: 1
    });
  }

  savePersistedCart();
  renderCart();
}

function updateCartQty(foodId, delta) {
  const idx = cart.findIndex((c) => c.food_item_id === foodId);
  if (idx === -1) return;

  if (delta > 0 && totalCartItems() >= ZEWA_CONFIG.MAX_ITEMS_PER_ORDER) {
    showToast(`Maximum ${ZEWA_CONFIG.MAX_ITEMS_PER_ORDER} items per order.`, 'warning');
    return;
  }

  const next = cart[idx].quantity + delta;
  if (next <= 0) {
    cart.splice(idx, 1);
  } else if (next > cart[idx].available_quantity) {
    showToast(`Only ${cart[idx].available_quantity} available.`, 'warning');
    return;
  } else {
    cart[idx].quantity = next;
  }
  savePersistedCart();
  renderCart();
}

function renderCart() {
  const count = totalCartItems();
  document.getElementById('cart-limit-badge').textContent = `${count} / ${ZEWA_CONFIG.MAX_ITEMS_PER_ORDER} items`;
  document.getElementById('cart-restaurant-name').textContent = cart.length > 0
    ? `From: ${cart[0].restaurant_name}`
    : 'Max 2 items per order from one kitchen.';

  const listEl = document.getElementById('cart-items-list');
  const reserveBtn = document.getElementById('reserve-pay-btn');

  if (cart.length === 0) {
    listEl.innerHTML = '<div class="help-text">Your cart is empty.</div>';
    reserveBtn.disabled = true;
  } else {
    reserveBtn.disabled = false;
    listEl.innerHTML = cart.map((c) => `
      <div class="cart-item">
        <div>
          <div style="font-weight:600; font-size:0.9rem;">${escapeHtml(c.name)}</div>
          <div class="help-text num">${formatCurrency(c.dynamic_price)} each</div>
        </div>
        <div class="qty-controls">
          <button type="button" class="qty-btn js-cart-dec" data-id="${escapeHtml(c.food_item_id)}">-</button>
          <span class="num">${c.quantity}</span>
          <button type="button" class="qty-btn js-cart-inc" data-id="${escapeHtml(c.food_item_id)}">+</button>
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('.js-cart-dec').forEach((b) =>
      b.addEventListener('click', () => updateCartQty(b.dataset.id, -1))
    );
    listEl.querySelectorAll('.js-cart-inc').forEach((b) =>
      b.addEventListener('click', () => updateCartQty(b.dataset.id, 1))
    );
  }

  const fulfillment = document.getElementById('fulfillment-type').value;
  const paymentMethod = document.getElementById('payment-method').value;
  document.getElementById('delivery-address-group').classList.toggle('hidden', fulfillment !== 'delivery');

  reserveBtn.textContent = paymentMethod === 'cod'
    ? (fulfillment === 'delivery' ? 'Place Order (Cash on Delivery)' : 'Place Order (Pay at Pickup)')
    : 'Reserve & Proceed to Payment';

  const subtotal = cart.reduce((sum, c) => sum + c.dynamic_price * c.quantity, 0);
  const fee = cart.length > 0 && fulfillment === 'delivery' ? 25 : 0;
  document.getElementById('summary-subtotal').textContent = formatCurrency(subtotal);
  document.getElementById('summary-fee').textContent = formatCurrency(fee);
  document.getElementById('summary-total').textContent = formatCurrency(subtotal + fee);
}

async function loadOrders() {
  const { data, error } = await sb
    .from('orders')
    .select(`
      *,
      restaurant:restaurants(name, address, phone),
      order_items(*),
      delivery_partner:delivery_partners!orders_delivery_partner_id_fkey(vehicle_type, profile:profiles!delivery_partners_user_id_fkey(full_name, phone))
    `)
    .eq('customer_id', currentUser.id)
    .order('created_at', { ascending: false });

  if (error) throw error;
  orders = data || [];
  renderPendingBanner();
  renderOrders();
}

function renderPendingBanner() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  const banner = document.getElementById('pending-reservation-banner');
  const pending = orders.find(
    (o) => o.status === 'pending_payment' && o.reserved_until && new Date(o.reserved_until).getTime() > Date.now()
  );

  if (!pending) {
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  document.getElementById('pending-order-code').textContent = pending.order_code;
  document.getElementById('pending-order-details').textContent =
    `${pending.restaurant?.name || 'Kitchen'} • ${pending.total_items} item(s) • Total ${formatCurrency(pending.total_amount)}`;

  const countdownEl = document.getElementById('pending-countdown');
  const tick = () => {
    const ms = new Date(pending.reserved_until).getTime() - Date.now();
    if (ms <= 0) {
      clearInterval(countdownTimer);
      countdownEl.textContent = 'Expired';
      loadListings();
      loadOrders();
      return;
    }
    const totalSec = Math.floor(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    countdownEl.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  tick();
  countdownTimer = setInterval(tick, 1000);

  document.getElementById('cod-pending-btn').onclick = (ev) => confirmOrderWithCod(pending.id, ev.currentTarget);
  document.getElementById('pay-pending-btn').onclick = (ev) => startServerVerifiedPayment(pending.id, ev.currentTarget);
  document.getElementById('cancel-pending-btn').onclick = (ev) => releaseReservation(pending.id, ev.currentTarget);
}

async function confirmOrderWithCod(orderId, triggerBtn = null) {
  await withButtonLock(triggerBtn, 'Confirming COD...', async () => {
    try {
      const { data, error } = await sb.rpc('confirm_cod_for_pending_order', {
        p_order_id: orderId
      });
      if (error) throw error;
      const partnerMsg = data.assigned_partner_id
        ? 'A delivery partner has been offered your order.'
        : 'Waiting for an online delivery partner to accept.';
      const pinInfo = data.delivery_code ? ` Delivery PIN: ${data.delivery_code}.` : ` Pickup PIN: ${data.pickup_code}.`;
      showToast(`Order ${data.order_code} confirmed (COD)!${pinInfo} ${partnerMsg}`, 'success', 6500);
      await Promise.all([loadListings(), loadOrders()]);
    } catch (err) {
      showToast(formatFriendlyError(err, 'Could not confirm COD order.'), 'error');
    }
  });
}

async function releaseReservation(orderId, triggerBtn = null) {
  await withButtonLock(triggerBtn, 'Releasing...', async () => {
    try {
      const { error } = await sb.rpc('cancel_pending_reservation', {
        p_order_id: orderId,
        p_reason: 'Customer released reservation'
      });
      if (error) throw error;
      showToast('Reservation released and inventory restored.', 'success');
      await Promise.all([loadListings(), loadOrders()]);
    } catch (err) {
      showToast(formatFriendlyError(err, 'Unable to release reservation.'), 'error');
    }
  });
}

async function loadExternalScript(src) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Failed to load payment SDK: ${src}`));
    document.head.appendChild(s);
  });
}

/**
 * Initiates real server-side payment creation and verification via Supabase Edge Functions.
 * Never simulates or trusts client-side payment success.
 */
async function startServerVerifiedPayment(orderId, triggerBtn = null) {
  if (!isPaymentConfigured()) {
    showToast(
      `Online payment (${ZEWA_CONFIG.PAYMENT_PROVIDER}) is not configured yet. Choose Cash on Delivery / Pay at Pickup or configure PAYMENT_PUBLIC_KEY in js/config.js.`,
      'warning',
      7000
    );
    return;
  }

  await withButtonLock(triggerBtn, 'Opening payment...', async () => {
    try {
      const { data: sessionData, error: fnErr } = await sb.functions.invoke('create-payment', {
        body: { order_id: orderId, provider: ZEWA_CONFIG.PAYMENT_PROVIDER }
      });

      if (fnErr) throw fnErr;
      if (!sessionData || sessionData.error) {
        throw new Error(sessionData?.error || 'Unable to initialize server-side payment session.');
      }

      if (ZEWA_CONFIG.PAYMENT_PROVIDER === 'razorpay') {
        await loadExternalScript('https://checkout.razorpay.com/v1/checkout.js');
        const rzp = new window.Razorpay({
          key: ZEWA_CONFIG.PAYMENT_PUBLIC_KEY,
          amount: sessionData.amount_paise,
          currency: sessionData.currency,
          name: 'ZEWA',
          description: `Order ${sessionData.order_code}`,
          order_id: sessionData.provider_order_id,
          prefill: {
            name: currentProfile.full_name,
            email: currentProfile.email,
            contact: currentProfile.phone || ''
          },
          handler: async (response) => {
            await verifyPaymentOnServer({
              order_id: orderId,
              provider: 'razorpay',
              provider_order_id: response.razorpay_order_id,
              provider_payment_id: response.razorpay_payment_id,
              provider_signature: response.razorpay_signature
            });
          },
          modal: {
            ondismiss: () => {
              showToast('Payment window closed. Your hold remains active until the timer expires.', 'info', 5000);
            }
          }
        });
        rzp.open();
      } else if (ZEWA_CONFIG.PAYMENT_PROVIDER === 'stripe') {
        if (sessionData.checkout_url) {
          window.location.href = sessionData.checkout_url;
        } else {
          throw new Error('Stripe checkout_url missing from create-payment response.');
        }
      }
    } catch (err) {
      showToast(formatFriendlyError(err, 'Payment initiation failed. Ensure Edge Functions are deployed.'), 'error', 6500);
    }
  });
}

async function verifyPaymentOnServer(payload) {
  try {
    const { data, error } = await sb.functions.invoke('verify-payment', {
      body: payload
    });
    if (error) throw error;
    if (!data?.confirmed) {
      throw new Error(data?.error || 'Server payment verification failed.');
    }
    showToast(`Order ${data.order_code} confirmed!`, 'success', 6000);
    await Promise.all([loadListings(), loadOrders()]);
  } catch (err) {
    showToast(formatFriendlyError(err, 'Payment verification failed.'), 'error');
  }
}

function renderOrders() {
  const container = document.getElementById('customer-orders-container');
  if (orders.length === 0) {
    container.className = 'empty-box';
    container.textContent = 'You have not placed any orders yet.';
    return;
  }

  container.className = 'orders-list';
  container.innerHTML = orders.map((order) => {
    const isPaidConfirmed = !['pending_payment', 'expired', 'cancelled', 'no_show'].includes(order.status);
    const canCancel = ['pending_payment', 'confirmed', 'preparing', 'ready_for_pickup', 'assigned'].includes(order.status);
    const canConfirmReceipt = order.fulfillment_type === 'delivery' && ['out_for_delivery', 'delivered'].includes(order.status);
    const itemsHtml = (order.order_items || [])
      .map((oi) => `<li>${oi.quantity} &times; ${escapeHtml(oi.food_name)} (${formatCurrency(oi.line_total)})</li>`)
      .join('');

    let pinBadgeHtml = '';
    if (isPaidConfirmed && order.status !== 'completed') {
      if (order.fulfillment_type === 'pickup') {
        pinBadgeHtml = `<span class="pickup-pill" title="Show this code at the kitchen counter">Pickup PIN: ${escapeHtml(order.pickup_code)}</span>`;
      } else if (order.delivery_code) {
        pinBadgeHtml = `<span class="pickup-pill" title="Share this code with the delivery partner when food arrives">Delivery PIN: ${escapeHtml(order.delivery_code)}</span>`;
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
            ${pinBadgeHtml}
            ${statusBadge(order.status)}
          </div>
        </div>

        <div class="order-card-grid">
          <div>
            <div class="help-text">Kitchen</div>
            <div><strong>${escapeHtml(order.restaurant?.name || 'Kitchen')}</strong></div>
            <div class="help-text">${escapeHtml(order.restaurant?.address || '')}</div>
          </div>
          <div>
            <div class="help-text">Total &amp; Fulfillment</div>
            <div>
              <strong>${formatCurrency(order.total_amount)}</strong>
              (${escapeHtml(order.fulfillment_type)} • ${order.payment_method === 'cod' ? 'Cash on Delivery' : 'Online'})
            </div>
            <div class="help-text">${escapeHtml(order.delivery_address || 'Self pickup at counter')}</div>
          </div>
          <div>
            <div class="help-text">Delivery Partner</div>
            <div>${order.delivery_partner?.profile?.full_name
              ? `${escapeHtml(order.delivery_partner.profile.full_name)} (${escapeHtml(order.delivery_partner.profile.phone || '')})`
              : (order.fulfillment_type === 'delivery' ? 'Pending assignment' : 'Self pickup')}</div>
          </div>
        </div>

        <ul style="margin: 0 0 12px; padding-left: 18px; font-size: 0.9rem;">${itemsHtml}</ul>
        ${order.cancellation_reason ? `<p class="help-text" style="margin: 0 0 10px; color: var(--danger);">Note: ${escapeHtml(order.cancellation_reason)}</p>` : ''}

        <div class="order-actions">
          ${order.status === 'pending_payment'
            ? `<button class="btn btn-primary btn-sm js-cod-order" data-id="${escapeHtml(order.id)}" type="button">Confirm with Cash on Delivery</button>
               <button class="btn btn-amber btn-sm js-pay-order" data-id="${escapeHtml(order.id)}" type="button">Pay Online</button>`
            : ''}
          ${canConfirmReceipt
            ? `<button class="btn btn-primary btn-sm js-confirm-delivery" data-id="${escapeHtml(order.id)}" type="button">Confirm Food Received</button>`
            : ''}
          ${canCancel
            ? `<button class="btn btn-danger btn-sm js-cancel-order" data-id="${escapeHtml(order.id)}" type="button">Cancel Order</button>`
            : ''}
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('.js-cod-order').forEach((btn) => {
    btn.addEventListener('click', () => confirmOrderWithCod(btn.dataset.id, btn));
  });
  container.querySelectorAll('.js-pay-order').forEach((btn) => {
    btn.addEventListener('click', () => startServerVerifiedPayment(btn.dataset.id, btn));
  });
  container.querySelectorAll('.js-confirm-delivery').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Confirm that you have received your food order?')) return;
      await withButtonLock(btn, 'Confirming...', async () => {
        try {
          const { error } = await sb.rpc('confirm_delivery_by_customer', {
            p_order_id: btn.dataset.id
          });
          if (error) throw error;
          showToast('Order completed! Enjoy your meal and thank you for saving food.', 'success');
          await loadOrders();
        } catch (err) {
          showToast(formatFriendlyError(err, 'Unable to confirm delivery.'), 'error');
        }
      });
    });
  });
  container.querySelectorAll('.js-cancel-order').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Cancel this order? Repeated post-payment cancellations can trigger temporary restrictions.')) return;
      await withButtonLock(btn, 'Cancelling...', async () => {
        try {
          const { error } = await sb.rpc('cancel_order_by_customer', {
            p_order_id: btn.dataset.id,
            p_reason: 'Cancelled by customer'
          });
          if (error) throw error;
          showToast('Order cancelled and inventory restored.', 'success');
          await Promise.all([loadListings(), loadOrders(), checkRestrictions()]);
        } catch (err) {
          showToast(formatFriendlyError(err, 'Unable to cancel order.'), 'error');
        }
      });
    });
  });
}

function setupEventHandlers() {
  wireTabs(document);
  bindSignOutButton(document.getElementById('signout-btn'));

  document.getElementById('enable-location-btn').addEventListener('click', () => requestLocation(true));
  document.getElementById('set-map-location-btn').addEventListener('click', () => openCustomerLocationModal());
  document.getElementById('pick-delivery-map-btn').addEventListener('click', () => openCustomerLocationModal());
  document.getElementById('refresh-feed-btn').addEventListener('click', loadListings);

  setupLocationModal();

  ['filter-search', 'filter-category', 'filter-dietary', 'filter-distance'].forEach((id) => {
    const el = document.getElementById(id);
    if (id === 'filter-search') {
      el.addEventListener('input', () => {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => loadListings(), 180);
      });
    } else {
      el.addEventListener('change', () => loadListings());
    }
  });

  document.getElementById('fulfillment-type').addEventListener('change', () => {
    savePersistedCart();
    renderCart();
  });
  document.getElementById('payment-method').addEventListener('change', () => {
    savePersistedCart();
    renderCart();
  });
  document.getElementById('delivery-address').addEventListener('input', savePersistedCart);
  document.getElementById('order-notes').addEventListener('input', savePersistedCart);

  document.getElementById('checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (cart.length === 0 || isPlacingOrder) return;

    const fulfillment = document.getElementById('fulfillment-type').value;
    const paymentMethod = document.getElementById('payment-method').value;
    const address = document.getElementById('delivery-address').value.trim();
    const notes = document.getElementById('order-notes').value.trim();

    if (fulfillment === 'delivery' && !address) {
      showToast('Enter your delivery address first.', 'warning');
      return;
    }

    isPlacingOrder = true;
    const btn = document.getElementById('reserve-pay-btn');
    btn.disabled = true;
    btn.textContent = paymentMethod === 'cod' ? 'Placing COD order...' : 'Reserving inventory...';

    try {
      const { data, error } = await sb.rpc('reserve_food_for_order', {
        p_restaurant_id: cart[0].restaurant_id,
        p_items: cart.map((c) => ({ food_item_id: c.food_item_id, quantity: c.quantity })),
        p_fulfillment_type: fulfillment,
        p_delivery_address: address || null,
        p_delivery_lat: userCoords.latitude,
        p_delivery_lon: userCoords.longitude,
        p_customer_notes: notes || null,
        p_payment_method: paymentMethod
      });
      if (error) throw error;

      clearPersistedCart();
      document.getElementById('order-notes').value = '';

      if (paymentMethod === 'cod') {
        const partnerMsg = data.assigned_partner_id
          ? 'Delivery partner notified!'
          : (fulfillment === 'delivery' ? 'Waiting for an online delivery partner.' : 'Ready for pickup updates.');
        const pinInfo = fulfillment === 'delivery' && data.delivery_code
          ? ` Delivery PIN: ${data.delivery_code}.`
          : ` Pickup PIN: ${data.pickup_code}.`;
        showToast(
          `Order ${data.order_code} confirmed (COD)!${pinInfo} ${partnerMsg}`,
          'success',
          6500
        );
        await Promise.all([loadListings(), loadOrders()]);
      } else {
        showToast(`Inventory locked for ${ZEWA_CONFIG.RESERVATION_TIMEOUT_MINUTES} minutes (${data.order_code}). Proceed to payment.`, 'success');
        await Promise.all([loadListings(), loadOrders()]);
        await startServerVerifiedPayment(data.order_id);
      }
    } catch (err) {
      showToast(formatFriendlyError(err, 'Could not place order.'), 'error');
    } finally {
      isPlacingOrder = false;
      btn.disabled = cart.length === 0;
      renderCart();
    }
  });
}

function updateModalGoogleMapsPreview(lat, lon, address) {
  const linkEl = document.getElementById('cust-open-gmaps-link');
  const url = buildGoogleMapsSearchUrl(lat, lon, address);
  if (linkEl) {
    linkEl.href = url || 'https://www.google.com/maps';
  }

  const fallbackEl = document.getElementById('customer-map-fallback');
  if (fallbackEl && !fallbackEl.classList.contains('hidden')) {
    const embedUrl = buildGoogleMapsEmbedUrl({ destLat: lat, destLon: lon, destAddress: address });
    if (embedUrl) {
      fallbackEl.innerHTML = `<iframe class="map-picker-frame" src="${escapeHtml(embedUrl)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Google Maps Location Preview"></iframe>`;
    }
  }
}

async function reverseGeocodeCoords(lat, lon) {
  const addrInput = document.getElementById('cust-loc-address');
  if (!addrInput) return;
  if (addrInput.value.trim() && !custAddressAutoFilled) return;

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`
    );
    if (!res.ok) return;
    const data = await res.json();
    if (data?.display_name && (!addrInput.value.trim() || custAddressAutoFilled)) {
      addrInput.value = data.display_name;
      custAddressAutoFilled = true;
    }
  } catch {
    // Ignore reverse geocoding failures silently
  }
}

function setModalPinCoordinates(lat, lon, { panMap = true, shouldReverseGeocode = false } = {}) {
  const fixedLat = Number(Number(lat).toFixed(6));
  const fixedLon = Number(Number(lon).toFixed(6));
  document.getElementById('cust-loc-lat').value = fixedLat;
  document.getElementById('cust-loc-lon').value = fixedLon;

  if (customerMarker) {
    customerMarker.setLatLng([fixedLat, fixedLon]);
  }
  if (customerMap && panMap) {
    customerMap.setView([fixedLat, fixedLon], Math.max(customerMap.getZoom() || 15, 15));
  }

  const addrVal = document.getElementById('cust-loc-address').value.trim();
  updateModalGoogleMapsPreview(fixedLat, fixedLon, addrVal);

  const statusEl = document.getElementById('cust-loc-status');
  statusEl.textContent = `Pinned at ${fixedLat}, ${fixedLon}`;
  statusEl.classList.remove('hidden');

  if (shouldReverseGeocode) {
    reverseGeocodeCoords(fixedLat, fixedLon);
  }
}

function initCustomerMapWidget(initialLat, initialLon, hasSavedCoords) {
  const canvasEl = document.getElementById('customer-map-canvas');
  const fallbackEl = document.getElementById('customer-map-fallback');

  if (typeof window.L === 'undefined') {
    canvasEl.classList.add('hidden');
    fallbackEl.classList.remove('hidden');
    updateModalGoogleMapsPreview(initialLat, initialLon, document.getElementById('cust-loc-address').value.trim());
    return;
  }

  canvasEl.classList.remove('hidden');
  fallbackEl.classList.add('hidden');

  if (!customerMap) {
    customerMap = window.L.map(canvasEl).setView([initialLat, initialLon], hasSavedCoords ? 15 : 5);
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }).addTo(customerMap);

    customerMarker = window.L.marker([initialLat, initialLon], { draggable: true }).addTo(customerMap);

    customerMap.on('click', (ev) => {
      setModalPinCoordinates(ev.latlng.lat, ev.latlng.lng, { panMap: false, shouldReverseGeocode: true });
    });

    customerMarker.on('dragend', () => {
      const pos = customerMarker.getLatLng();
      setModalPinCoordinates(pos.lat, pos.lng, { panMap: false, shouldReverseGeocode: true });
    });
  } else {
    customerMarker.setLatLng([initialLat, initialLon]);
    customerMap.setView([initialLat, initialLon], hasSavedCoords ? 15 : 5);
  }

  setTimeout(() => {
    if (customerMap) customerMap.invalidateSize();
  }, 80);
}

function openCustomerLocationModal() {
  const modal = document.getElementById('customer-location-modal');
  const addrInput = document.getElementById('cust-loc-address');
  const cartAddr = document.getElementById('delivery-address').value.trim();
  const initialAddr = cartAddr || currentProfile?.address_text || '';
  addrInput.value = initialAddr;
  custAddressAutoFilled = !initialAddr;

  document.getElementById('cust-map-search-input').value = '';
  const hasSaved = isValidCoordinatePair(userCoords.latitude, userCoords.longitude);
  const startLat = hasSaved ? Number(userCoords.latitude) : 12.9716;
  const startLon = hasSaved ? Number(userCoords.longitude) : 77.5946;

  document.getElementById('cust-loc-lat').value = hasSaved ? startLat : '';
  document.getElementById('cust-loc-lon').value = hasSaved ? startLon : '';

  const statusEl = document.getElementById('cust-loc-status');
  if (hasSaved) {
    statusEl.textContent = `Current saved pin: ${startLat}, ${startLon}`;
    statusEl.classList.remove('hidden');
  } else {
    statusEl.textContent = 'Search an address, paste a Google Maps link, tap Use GPS, or drag the pin on the map.';
    statusEl.classList.remove('hidden');
  }

  modal.classList.remove('hidden');
  initCustomerMapWidget(startLat, startLon, hasSaved);
  updateModalGoogleMapsPreview(hasSaved ? startLat : null, hasSaved ? startLon : null, initialAddr);
}

function setupLocationModal() {
  const modal = document.getElementById('customer-location-modal');
  const searchInput = document.getElementById('cust-map-search-input');
  const addrInput = document.getElementById('cust-loc-address');
  const latInput = document.getElementById('cust-loc-lat');
  const lonInput = document.getElementById('cust-loc-lon');
  const statusEl = document.getElementById('cust-loc-status');

  document.getElementById('close-cust-location-modal').addEventListener('click', () => {
    modal.classList.add('hidden');
  });
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  addrInput.addEventListener('input', () => {
    custAddressAutoFilled = false;
  });

  const syncFromManualCoords = () => {
    const la = Number(latInput.value);
    const lo = Number(lonInput.value);
    if (isValidCoordinatePair(la, lo)) {
      if (customerMarker) customerMarker.setLatLng([la, lo]);
      if (customerMap) customerMap.setView([la, lo], Math.max(customerMap.getZoom() || 15, 15));
      updateModalGoogleMapsPreview(la, lo, addrInput.value.trim());
    }
  };
  latInput.addEventListener('change', syncFromManualCoords);
  lonInput.addEventListener('change', syncFromManualCoords);

  async function findFromSearchInput() {
    const query = searchInput.value.trim();
    if (!query) {
      showToast('Enter an area/street or paste a Google Maps link.', 'warning');
      return;
    }

    const parsed = parseGoogleMapsOrCoords(query);
    if (parsed) {
      setModalPinCoordinates(parsed.latitude, parsed.longitude, { panMap: true, shouldReverseGeocode: true });
      statusEl.textContent = `Extracted coordinates from Google Maps (${parsed.latitude}, ${parsed.longitude}).`;
      statusEl.classList.remove('hidden');
      showToast('Pin moved to Google Maps coordinates.', 'success');
      return;
    }

    const findBtn = document.getElementById('cust-map-find-btn');
    await withButtonLock(findBtn, 'Searching...', async () => {
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`
        );
        if (!res.ok) throw new Error('Map search request failed.');
        const results = await res.json();
        if (!Array.isArray(results) || results.length === 0) {
          showToast('Place not found. Try a broader area name or paste a Google Maps link.', 'warning');
          return;
        }
        const hit = results[0];
        const lat = Number(hit.lat);
        const lon = Number(hit.lon);
        if (!addrInput.value.trim() || custAddressAutoFilled) {
          addrInput.value = hit.display_name || query;
          custAddressAutoFilled = true;
        }
        setModalPinCoordinates(lat, lon, { panMap: true, shouldReverseGeocode: false });
        showToast('Location found on map.', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'Could not search location. Try pasting a Google Maps link or coordinates.'), 'warning');
      }
    });
  }

  document.getElementById('cust-map-find-btn').addEventListener('click', findFromSearchInput);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      findFromSearchInput();
    }
  });
  searchInput.addEventListener('paste', () => {
    setTimeout(() => {
      const parsed = parseGoogleMapsOrCoords(searchInput.value);
      if (parsed) {
        setModalPinCoordinates(parsed.latitude, parsed.longitude, { panMap: true, shouldReverseGeocode: true });
        showToast('Google Maps pin imported!', 'success');
      }
    }, 20);
  });

  document.getElementById('cust-map-gps-btn').addEventListener('click', async (ev) => {
    await withButtonLock(ev.currentTarget, 'Locating...', async () => {
      try {
        const coords = await getBrowserLocation();
        setModalPinCoordinates(coords.latitude, coords.longitude, { panMap: true, shouldReverseGeocode: true });
        showToast('Current GPS pin set.', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'Could not detect GPS location.'), 'warning');
      }
    });
  });

  document.getElementById('customer-location-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const address = addrInput.value.trim();
    const latRaw = latInput.value.trim();
    const lonRaw = lonInput.value.trim();
    const lat = Number(latRaw);
    const lon = Number(lonRaw);

    if (address.length < 3) {
      showToast('Enter a delivery address (at least 3 characters).', 'warning');
      return;
    }
    if (!latRaw || !lonRaw || !Number.isFinite(lat) || lat < -90 || lat > 90) {
      showToast('Set a valid pin or enter latitude between -90 and 90.', 'warning');
      return;
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      showToast('Enter a valid longitude between -180 and 180.', 'warning');
      return;
    }

    const saveBtn = document.getElementById('cust-loc-save-btn');
    await withButtonLock(saveBtn, 'Saving...', async () => {
      try {
        await saveCustomerCoords(lat, lon, address);
        modal.classList.add('hidden');
        showToast('Delivery location and map pin saved!', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'Could not save location.'), 'error');
      }
    });
  });
}

function subscribeRealtime() {
  sb.channel(`customer-${currentUser.id}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'orders', filter: `customer_id=eq.${currentUser.id}` },
      () => loadOrders()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'food_items' },
      () => loadListings()
    )
    .subscribe();
}

async function handleStripeReturnIfPresent() {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('stripe_session_id');
  const orderId = params.get('order_id');
  if (sessionId && orderId) {
    await verifyPaymentOnServer({
      order_id: orderId,
      provider: 'stripe',
      provider_order_id: sessionId
    });
    window.history.replaceState({}, document.title, window.location.pathname);
  }
}

async function init() {
  const session = await requireRoleSession(['customer'], document.getElementById('config-banner'));
  if (!session) return;

  sb = session.sb;
  currentUser = session.user;
  currentProfile = session.profile;

  document.getElementById('nav-user-name').textContent = currentProfile.full_name;
  if (currentProfile.address_text) {
    document.getElementById('delivery-address').value = currentProfile.address_text;
  }
  if (currentProfile.last_latitude && currentProfile.last_longitude) {
    userCoords = {
      latitude: currentProfile.last_latitude,
      longitude: currentProfile.last_longitude
    };
  }
  updateLocationUi();

  loadPersistedCart();
  setupEventHandlers();
  renderCart();

  try {
    await checkRestrictions();
    await handleStripeReturnIfPresent();
    await Promise.all([loadListings(), loadOrders()]);
    subscribeRealtime();
  } catch (err) {
    showToast(formatFriendlyError(err, 'Failed to load marketplace.'), 'error');
  }
}

init();
