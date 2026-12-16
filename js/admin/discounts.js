// ============================================================================
// ZEWA Admin – Auto Discount Automation (/admin/discounts)
// Automatically reduces selling price every N minutes by X% of original price.
// ============================================================================
import { initAdminShell, handleAdminError } from '../admin-shell.js?v=2';
import { escapeHtml, formatCurrency, formatDateTime, showToast, setAlert } from '../ui.js?v=6';

const AUTO_DISCOUNT_MIGRATION_MSG =
  'Database migration required: Open Supabase Dashboard -> SQL Editor and run ' +
  'supabase/migrations/20261216_auto_discount_interval.sql, then refresh this page.';

let sb = null;
let rulesHistory = [];

function updatePreview() {
  const previewEl = document.getElementById('auto-disc-preview');
  const enabled = document.getElementById('auto-disc-enabled').checked;
  const interval = Math.max(1, Number(document.getElementById('auto-disc-interval').value || 30));
  const stepPct = Math.max(0, Number(document.getElementById('auto-disc-step').value || 10));
  const maxPct = Math.max(stepPct, Number(document.getElementById('auto-disc-max').value || 80));
  const minFloor = Math.max(1, Number(document.getElementById('auto-disc-min-price').value || 1));

  if (!enabled || stepPct <= 0) {
    previewEl.textContent = 'Automatic price drops are paused. Items stay at the kitchen\'s listed discounted price.';
    return;
  }

  const orig = 200;
  const start = 160;
  const floor = Math.max(minFloor, Math.round(orig * (1 - maxPct / 100) * 100) / 100);
  const stepAmt = Math.round(orig * (stepPct / 100) * 100) / 100;
  const p1 = Math.max(floor, start - stepAmt);
  const p2 = Math.max(floor, start - stepAmt * 2);
  const p3 = Math.max(floor, start - stepAmt * 3);

  previewEl.innerHTML =
    `<strong>Live Example (₹200 original, listed at ₹160):</strong> ` +
    `After ${interval} min &rarr; <strong>${formatCurrency(p1)}</strong> &rarr; ` +
    `After ${interval * 2} min &rarr; <strong>${formatCurrency(p2)}</strong> &rarr; ` +
    `After ${interval * 3} min &rarr; <strong>${formatCurrency(p3)}</strong> ` +
    `(stops at floor ${formatCurrency(floor)} or restaurant minimum price).`;
}

function renderDiscountHistory() {
  const wrap = document.getElementById('discount-history-wrap');
  if (rulesHistory.length === 0) {
    wrap.className = 'empty-box';
    wrap.textContent = 'No discount automation history recorded.';
    return;
  }

  wrap.className = 'table-wrap';
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Updated At</th>
          <th>Interval &amp; Reduction</th>
          <th>Max Discount &amp; Floor</th>
          <th>Status</th>
          <th>Updated By</th>
        </tr>
      </thead>
      <tbody>
        ${rulesHistory.map((r) => `
          <tr>
            <td class="admin-nowrap">${escapeHtml(formatDateTime(r.effective_from || r.created_at))}</td>
            <td class="num">
              ${r.auto_discount_enabled === false
                ? 'Paused'
                : `-${r.step_reduction_pct ?? 10}% of original every ${r.interval_minutes ?? 30} min`}
            </td>
            <td class="num">Max ${r.max_discount_pct}% off &bull; Floor ${formatCurrency(r.min_selling_price)}</td>
            <td class="admin-nowrap">${r.is_active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-neutral">Archived</span>'}</td>
            <td>${escapeHtml(r.admin?.full_name || 'System Default')}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

async function loadDiscountRules() {
  const { data, error } = await sb
    .from('discount_settings')
    .select('*, admin:profiles!discount_settings_updated_by_fkey(full_name)')
    .order('created_at', { ascending: false })
    .limit(25);

  if (error) throw error;
  rulesHistory = data || [];
  const active = rulesHistory.find((r) => r.is_active) || rulesHistory[0];
  const banner = document.getElementById('config-banner');

  if (active && !('interval_minutes' in active)) {
    setAlert(banner, AUTO_DISCOUNT_MIGRATION_MSG, 'warning');
  } else {
    setAlert(banner, '');
  }

  if (active) {
    document.getElementById('auto-disc-enabled').checked = active.auto_discount_enabled !== false;
    document.getElementById('auto-disc-interval').value = active.interval_minutes ?? 30;
    document.getElementById('auto-disc-step').value = active.step_reduction_pct ?? 10;
    document.getElementById('auto-disc-max').value = active.max_discount_pct ?? 80;
    document.getElementById('auto-disc-min-price').value = active.min_selling_price ?? 1;
  }

  updatePreview();
  renderDiscountHistory();
}

async function init() {
  const session = await initAdminShell('discounts');
  if (!session) return;
  sb = session.sb;

  ['auto-disc-enabled', 'auto-disc-interval', 'auto-disc-step', 'auto-disc-max', 'auto-disc-min-price'].forEach((id) => {
    document.getElementById(id).addEventListener('input', updatePreview);
    document.getElementById(id).addEventListener('change', updatePreview);
  });

  const form = document.getElementById('auto-discount-form');
  const submitBtn = document.getElementById('auto-disc-save-btn');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const enabled = document.getElementById('auto-disc-enabled').checked;
    const intervalMin = Number(document.getElementById('auto-disc-interval').value);
    const stepPct = Number(document.getElementById('auto-disc-step').value);
    const maxPct = Number(document.getElementById('auto-disc-max').value);
    const minPrice = Number(document.getElementById('auto-disc-min-price').value);

    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 1440) {
      showToast('Interval must be a whole number between 1 and 1440 minutes.', 'warning');
      return;
    }
    if (stepPct < 0 || stepPct > 50) {
      showToast('Reduction per interval must be between 0% and 50%.', 'warning');
      return;
    }
    if (maxPct < stepPct || maxPct > 90) {
      showToast('Maximum total discount must be between the step % and 90%.', 'warning');
      return;
    }
    if (minPrice < 1) {
      showToast('Minimum floor price must be at least ₹1.00.', 'warning');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving...';

    try {
      const { error } = await sb.rpc('admin_save_auto_discount', {
        p_enabled: enabled,
        p_interval_minutes: intervalMin,
        p_step_pct: stepPct,
        p_max_discount_pct: maxPct,
        p_min_price: minPrice
      });
      if (error) throw error;
      setAlert(document.getElementById('config-banner'), '');
      showToast('Auto-discount schedule saved.', 'success');
      await loadDiscountRules();
    } catch (err) {
      const msg = String(err?.message || '');
      if (err?.code === 'PGRST202' || msg.includes('admin_save_auto_discount')) {
        setAlert(document.getElementById('config-banner'), AUTO_DISCOUNT_MIGRATION_MSG, 'warning');
        showToast(AUTO_DISCOUNT_MIGRATION_MSG, 'warning', 7000);
      } else {
        handleAdminError(err, 'Failed to save auto-discount schedule.');
      }
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save Auto-Discount Rule';
    }
  });

  try {
    await loadDiscountRules();
  } catch (err) {
    handleAdminError(err, 'Failed to load auto-discount rules.');
  }
}

init();
