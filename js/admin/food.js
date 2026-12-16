// ============================================================================
// ZEWA Admin – Food Listing Management (/admin/food)
// ============================================================================
import { initAdminShell, openAdminModal, handleAdminError } from '../admin-shell.js?v=1';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  showToast,
  withButtonLock
} from '../ui.js?v=5';

let sb = null;
let items = [];
let discountCfg = null;

function computePreviewPrice(item) {
  const orig = Number(item.original_price);
  const base = Number(item.base_discounted_price);
  const closingMs = new Date(item.closing_time).getTime();
  if (closingMs <= Date.now()) return base;

  const enabled = discountCfg ? discountCfg.auto_discount_enabled !== false : true;
  const intervalMin = Math.max(1, discountCfg ? Number(discountCfg.interval_minutes || 30) : 30);
  const stepPct = Math.max(0, discountCfg ? Number(discountCfg.step_reduction_pct ?? 10) : 10);
  if (!enabled || stepPct <= 0) return base;

  const addedMs = new Date(item.available_from || item.created_at || Date.now()).getTime();
  const elapsedMin = Math.max(0, (Date.now() - addedMs) / 60000);
  const steps = Math.floor(elapsedMin / intervalMin);
  if (steps <= 0) return base;

  const maxPct = (discountCfg ? Number(discountCfg.max_discount_pct ?? 80) : 80) / 100;
  const globalFloor = Math.max(
    discountCfg ? Number(discountCfg.min_selling_price || 1) : 1,
    Math.round(orig * (1 - maxPct) * 100) / 100
  );
  const restFloor = Number(item.min_selling_price || item.restaurant?.min_selling_price || 0);
  const floor = Math.min(base, Math.max(globalFloor, restFloor));
  const reduction = Math.round(orig * (stepPct / 100) * steps * 100) / 100;
  const candidate = Math.round((base - reduction) * 100) / 100;
  return Math.min(base, Math.max(floor, candidate));
}

function getListingState(item) {
  const expired = new Date(item.closing_time).getTime() <= Date.now();
  const soldOut = item.available_quantity <= 0 && item.reserved_quantity <= 0;
  if (item.removed_by_admin) return 'removed';
  if (expired) return 'expired';
  if (soldOut) return 'sold_out';
  if (item.manually_disabled || !item.is_available) return 'paused';
  return 'available';
}

function renderStateBadge(state) {
  const map = {
    available: ['Available', 'badge-success'],
    sold_out: ['Sold Out', 'badge-danger'],
    expired: ['Expired', 'badge-neutral'],
    paused: ['Paused by Kitchen', 'badge-warning'],
    removed: ['Removed by Admin', 'badge-danger']
  };
  const [label, cls] = map[state] || ['Unknown', 'badge-neutral'];
  return `<span class="badge ${cls}">${label}</span>`;
}

function renderFoodTable() {
  const wrap = document.getElementById('food-table-wrap');
  const query = document.getElementById('food-search').value.trim().toLowerCase();
  const stateFilter = document.getElementById('food-state-filter').value;

  const filtered = items.filter((item) => {
    const state = getListingState(item);
    if (stateFilter !== 'all' && state !== stateFilter) return false;
    if (!query) return true;
    return (
      item.name.toLowerCase().includes(query)
      || (item.restaurant?.name || '').toLowerCase().includes(query)
      || item.category.toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No food listings match the current filters.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Food Item</th>
          <th>Restaurant</th>
          <th>Price (Discount)</th>
          <th>Qty Left</th>
          <th>Closing Time</th>
          <th>State</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((item) => {
          const state = getListingState(item);
          const livePrice = computePreviewPrice(item);
          const discPct = item.original_price > 0
            ? Math.round(((item.original_price - livePrice) / item.original_price) * 100)
            : 0;

          return `
            <tr>
              <td>
                <strong>${escapeHtml(item.name)}</strong><br>
                <span class="help-text">${escapeHtml(item.category)} • ${escapeHtml(item.dietary_tag.replace('_', '-'))}</span>
              </td>
              <td>
                <strong>${escapeHtml(item.restaurant?.name || '—')}</strong><br>
                <span class="help-text">${escapeHtml(item.restaurant?.address || '')}</span>
              </td>
              <td class="num admin-nowrap">
                <div><strong>${formatCurrency(livePrice)}</strong> <span class="badge badge-warning">-${discPct}%</span></div>
                <span class="help-text">Orig ${formatCurrency(item.original_price)} • Base ${formatCurrency(item.base_discounted_price)}</span>
              </td>
              <td class="num admin-nowrap">${item.available_quantity} / ${item.total_quantity}<br><span class="help-text">Reserved: ${item.reserved_quantity}</span></td>
              <td class="admin-nowrap">${escapeHtml(formatDateTime(item.closing_time))}</td>
              <td class="admin-nowrap">
                ${renderStateBadge(state)}
                ${item.admin_removal_reason ? `<div class="help-text" style="color:var(--danger); margin-top:3px;">${escapeHtml(item.admin_removal_reason)}</div>` : ''}
              </td>
              <td>
                <div class="admin-actions-cell">
                  <button class="btn btn-secondary btn-sm js-inspect-food" data-id="${escapeHtml(item.id)}" type="button">Details</button>
                  ${item.removed_by_admin
                    ? `<button class="btn btn-primary btn-sm js-restore-food" data-id="${escapeHtml(item.id)}" type="button">Restore</button>`
                    : `<button class="btn btn-danger btn-sm js-remove-food" data-id="${escapeHtml(item.id)}" type="button">Remove</button>`}
                </div>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('.js-inspect-food').forEach((b) =>
    b.addEventListener('click', () => inspectFood(b.dataset.id))
  );
  wrap.querySelectorAll('.js-remove-food').forEach((b) =>
    b.addEventListener('click', () => removeFood(b.dataset.id, b))
  );
  wrap.querySelectorAll('.js-restore-food').forEach((b) =>
    b.addEventListener('click', () => restoreFood(b.dataset.id, b))
  );
}

function inspectFood(foodId) {
  const item = items.find((i) => i.id === foodId);
  if (!item) return;
  const livePrice = computePreviewPrice(item);

  const html = `
    <div class="admin-kv-grid">
      <div><div class="help-text">Restaurant</div><strong>${escapeHtml(item.restaurant?.name || '—')}</strong><div class="help-text">${escapeHtml(item.restaurant?.address || '')}</div></div>
      <div><div class="help-text">Pricing</div><strong>Live: ${formatCurrency(livePrice)}</strong><div class="help-text">Base: ${formatCurrency(item.base_discounted_price)} • Original: ${formatCurrency(item.original_price)}</div></div>
      <div><div class="help-text">Stock</div><strong>${item.available_quantity} available / ${item.total_quantity} total</strong><div class="help-text">Reserved: ${item.reserved_quantity}</div></div>
      <div><div class="help-text">Schedule</div><strong>Closes ${escapeHtml(formatDateTime(item.closing_time))}</strong><div class="help-text">Listed ${escapeHtml(formatDateTime(item.available_from))}</div></div>
    </div>
    <p><strong>Description:</strong> ${escapeHtml(item.description || 'No description provided.')}</p>
    <p class="help-text">Note: Removing a listing as an admin hides it immediately from customers without deleting historical order references.</p>
  `;
  openAdminModal(`Listing: ${item.name}`, html);
}

async function removeFood(foodId, triggerBtn) {
  const reason = window.prompt('Reason for removing this food listing from marketplace:', 'Policy or quality issue');
  if (reason === null || !reason.trim()) {
    showToast('Removal reason is required.', 'warning');
    return;
  }
  await withButtonLock(triggerBtn, 'Removing...', async () => {
    try {
      const { error } = await sb.rpc('admin_remove_food_item', {
        p_food_item_id: foodId,
        p_reason: reason.trim()
      });
      if (error) throw error;
      showToast('Listing removed cleanly (order history preserved).', 'success');
      await loadFoodItems();
    } catch (err) {
      handleAdminError(err, 'Failed to remove food listing.');
    }
  });
}

async function restoreFood(foodId, triggerBtn) {
  if (!window.confirm('Restore this food listing if quantity and closing time remain valid?')) return;
  await withButtonLock(triggerBtn, 'Restoring...', async () => {
    try {
      const { error } = await sb.rpc('admin_restore_food_item', {
        p_food_item_id: foodId,
        p_reason: 'Restored by administrator'
      });
      if (error) throw error;
      showToast('Listing restored.', 'success');
      await loadFoodItems();
    } catch (err) {
      handleAdminError(err, 'Failed to restore listing.');
    }
  });
}

async function loadFoodItems() {
  await sb.rpc('expire_stale_listings_and_reservations');

  const [foodRes, cfgRes] = await Promise.all([
    sb.from('food_items')
      .select('*, restaurant:restaurants(id, name, address, min_selling_price)')
      .order('created_at', { ascending: false }),
    sb.from('discount_settings')
      .select('*')
      .eq('is_active', true)
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle()
  ]);

  if (foodRes.error) throw foodRes.error;
  items = foodRes.data || [];
  discountCfg = cfgRes.data || null;
  renderFoodTable();
}

async function init() {
  const session = await initAdminShell('food');
  if (!session) return;
  sb = session.sb;

  document.getElementById('food-search').addEventListener('input', renderFoodTable);
  document.getElementById('food-state-filter').addEventListener('change', renderFoodTable);
  document.getElementById('refresh-food-btn').addEventListener('click', () =>
    loadFoodItems().catch((err) => handleAdminError(err, 'Unable to refresh listings.'))
  );

  try {
    await loadFoodItems();
  } catch (err) {
    handleAdminError(err, 'Failed to load food listings.');
  }
}

init();
