// ============================================================================
// ZEWA Admin – Settings (/admin/settings)
// ============================================================================
import { initAdminShell } from '../admin-shell.js?v=1';

async function init() {
  const session = await initAdminShell('settings');
  if (!session) return;

  const { profile } = session;
  document.getElementById('settings-admin-name').textContent = profile.full_name;
  document.getElementById('settings-admin-email').textContent = profile.email;
  document.getElementById('settings-admin-tier').textContent = profile.is_super_admin
    ? 'Super Administrator'
    : 'Administrator';
}

init();
