// ============================================================================
// ZEWA Admin – Reports & Analytics (/admin/reports)
// ============================================================================
import { initAdminShell, handleAdminError } from '../admin-shell.js?v=2';
import { escapeHtml, formatCurrency } from '../ui.js?v=6';

let sb = null;

async function loadReports() {
  const startDate = document.getElementById('rep-start-date').value || null;
  const endDate = document.getElementById('rep-end-date').value || null;

  if (startDate && endDate && startDate > endDate) {
    throw new Error('Start date cannot be after end date.');
  }

  const { data, error } = await sb.rpc('admin_get_reports', {
    p_start_date: startDate,
    p_end_date: endDate
  });
  if (error) throw error;

  const s = data?.summary || {};
  document.getElementById('rep-total-orders').textContent = s.total_orders ?? 0;
  document.getElementById('rep-completed-orders').textContent = `${s.completed_orders ?? 0} completed`;
  document.getElementById('rep-cancelled-orders').textContent = s.cancelled_orders ?? 0;
  document.getElementById('rep-portions-sold').textContent = s.total_portions_sold ?? 0;
  document.getElementById('rep-total-sales').textContent = formatCurrency(s.total_successful_sales ?? 0);
  document.getElementById('rep-waste-kg').textContent = `${Number(s.estimated_food_waste_kg ?? 0).toFixed(2)} kg`;
  document.getElementById('rep-waste-assumption').textContent =
    `Based strictly on ${s.total_portions_sold ?? 0} sold portions × ${s.kg_per_portion_assumption ?? 0.40} kg avg meal portion`;

  const restSales = data?.restaurant_sales || [];
  const restWrap = document.getElementById('rep-restaurant-sales-wrap');
  if (restSales.length === 0) {
    restWrap.className = 'empty-box';
    restWrap.textContent = 'No restaurant sales data in selected range.';
  } else {
    restWrap.className = 'table-wrap';
    restWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Restaurant</th>
            <th>Completed Orders</th>
            <th>Cancelled / Expired</th>
            <th>Portions Sold</th>
            <th>Verified Revenue</th>
          </tr>
        </thead>
        <tbody>
          ${restSales.map((r) => `
            <tr>
              <td><strong>${escapeHtml(r.restaurant_name)}</strong></td>
              <td class="num">${r.completed_orders}</td>
              <td class="num">${r.cancelled_orders}</td>
              <td class="num">${r.portions_sold}</td>
              <td class="num"><strong>${formatCurrency(r.revenue)}</strong></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  const popular = data?.popular_items || [];
  const popWrap = document.getElementById('rep-popular-items-wrap');
  if (popular.length === 0) {
    popWrap.className = 'empty-box';
    popWrap.textContent = 'No completed item sales in selected range.';
  } else {
    popWrap.className = 'table-wrap';
    popWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Food Item</th>
            <th>Restaurant</th>
            <th>Quantity Sold</th>
            <th>Sales Value</th>
          </tr>
        </thead>
        <tbody>
          ${popular.map((p) => `
            <tr>
              <td><strong>${escapeHtml(p.food_name)}</strong></td>
              <td>${escapeHtml(p.restaurant_name)}</td>
              <td class="num">${p.total_quantity_sold}</td>
              <td class="num">${formatCurrency(p.total_sales_amount)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }
}

async function init() {
  const session = await initAdminShell('reports');
  if (!session) return;
  sb = session.sb;

  document.getElementById('rep-filter-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await loadReports();
    } catch (err) {
      handleAdminError(err, 'Unable to run report.');
    }
  });

  document.getElementById('rep-reset-btn').addEventListener('click', async () => {
    document.getElementById('rep-start-date').value = '';
    document.getElementById('rep-end-date').value = '';
    try {
      await loadReports();
    } catch (err) {
      handleAdminError(err, 'Unable to reset report.');
    }
  });

  try {
    await loadReports();
  } catch (err) {
    handleAdminError(err, 'Failed to load marketplace reports.');
  }
}

init();
