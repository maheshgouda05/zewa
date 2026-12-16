// ============================================================================
// ZEWA Dedicated Administrator Login (/admin/login)
// No public registration; strictly verifies admin role in database.
// ============================================================================
import { getSupabaseClient, renderSupabaseConfigBanner } from './supabase.js?v=3';
import {
  fetchCurrentProfile,
  signInUser,
  redirectIfRecoveryUrl,
  wireForgotPasswordPanel
} from './auth.js?v=9';
import { setAlert, initNetworkStatusWatcher, formatFriendlyError, initThemeToggle } from './ui.js?v=7';

async function initAdminLogin() {
  initThemeToggle();
  if (redirectIfRecoveryUrl('admin')) return;
  initNetworkStatusWatcher();
  const banner = document.getElementById('config-banner');
  const alertBox = document.getElementById('admin-login-alert');
  const form = document.getElementById('admin-login-form');
  const submitBtn = document.getElementById('admin-login-submit');
  const forgotForm = document.getElementById('admin-forgot-form');
  const showForgotBtn = document.getElementById('admin-show-forgot-btn');
  const backToLoginBtn = document.getElementById('admin-back-to-login-btn');

  const params = new URLSearchParams(window.location.search);
  const errorParam = params.get('error');
  const reasonParam = params.get('reason');
  if (errorParam === 'unauthorized') {
    setAlert(alertBox, 'Access denied. Only authorized administrator accounts may enter the admin portal.', 'danger');
  } else if (errorParam === 'suspended') {
    setAlert(alertBox, 'This administrator account is suspended.', 'danger');
  } else if (reasonParam === 'session_expired') {
    setAlert(alertBox, 'Your admin session expired or signed out. Sign in again to continue.', 'warning');
  } else if (reasonParam === 'password_updated') {
    setAlert(alertBox, 'Administrator password updated. Sign in with your new password.', 'success');
  }

  const sb = getSupabaseClient('admin');
  if (!sb) {
    renderSupabaseConfigBanner(banner);
    return;
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === 'PASSWORD_RECOVERY') {
      window.location.replace('/pages/reset-password.html?portal=admin&from_scope=admin');
    }
  });

  wireForgotPasswordPanel({
    loginForm: form,
    forgotForm,
    showForgotBtn,
    backToLoginBtn,
    loginEmailInput: document.getElementById('admin-email'),
    forgotEmailInput: document.getElementById('admin-forgot-email'),
    forgotSubmitBtn: document.getElementById('admin-forgot-submit'),
    alertBox,
    portal: 'admin',
    sbClient: sb,
    defaultSubmitLabel: 'Send Admin Reset Link'
  });

  // If an active verified admin session already exists, continue straight to /admin/
  try {
    const { data } = await sb.auth.getSession();
    if (data?.session) {
      const profile = await fetchCurrentProfile(data.session.user.id);
      if (profile && profile.role === 'admin' && profile.is_active) {
        window.location.href = '/admin/';
        return;
      }
      await sb.auth.signOut({ scope: 'local' });
    }
  } catch {
    // Stay on login page
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertBox, '');
    const email = document.getElementById('admin-email').value.trim();
    const password = document.getElementById('admin-password').value;

    if (!email || !password) {
      setAlert(alertBox, 'Enter both your administrator email and password.', 'warning');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Verifying credentials...';

    try {
      const { user, profile } = await signInUser(email, password);
      if (!profile || profile.role !== 'admin') {
        await sb.auth.signOut({ scope: 'local' });
        setAlert(
          alertBox,
          'Unauthorized: this account does not have administrator privileges.',
          'danger'
        );
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In to Admin Portal';
        return;
      }

      if (!profile.is_active) {
        await sb.auth.signOut({ scope: 'local' });
        setAlert(alertBox, 'This administrator account is suspended.', 'danger');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In to Admin Portal';
        return;
      }

      if (user) {
        window.location.href = '/admin/';
      }
    } catch (err) {
      setAlert(alertBox, formatFriendlyError(err, 'Administrator sign in failed.'), 'danger');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In to Admin Portal';
    }
  });
}

initAdminLogin();
