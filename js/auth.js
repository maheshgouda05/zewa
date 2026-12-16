// ============================================================================
// ZEWA Role-Based Authentication & Session Helpers
// ============================================================================
import {
  requireSupabase,
  getSupabaseClient,
  getAuthStorageKey,
  renderSupabaseConfigBanner,
  syncRoleSessionFromShared,
  clearMatchingSharedSession
} from './supabase.js?v=3';
import {
  showToast,
  setAlert,
  getBrowserLocation,
  initNetworkStatusWatcher,
  formatFriendlyError,
  initThemeToggle
} from './ui.js?v=7';

export const ROLE_DASHBOARDS = {
  restaurant: '/pages/restaurant.html',
  customer: '/pages/customer.html',
  delivery: '/pages/delivery.html',
  admin: '/admin/'
};

export function resolvePageUrl(pageFile) {
  if (!pageFile) return '/index.html';
  if (pageFile.startsWith('/')) return pageFile;
  if (pageFile === 'index.html') return '/index.html';
  if (pageFile.startsWith('admin/')) return `/${pageFile}`;
  if (pageFile === 'admin' || pageFile === 'admin.html') return '/admin/';
  return `/pages/${pageFile}`;
}

export function getDashboardUrl(role) {
  return ROLE_DASHBOARDS[role] || '/pages/customer.html';
}

export async function signUpUser({ email, password, fullName, phone, role, extraMeta = {} }) {
  const sb = requireSupabase();
  if (!['customer', 'restaurant', 'delivery'].includes(role)) {
    throw new Error('Please choose a valid account role.');
  }

  const { data, error } = await sb.auth.signUp({
    email: email.trim(),
    password,
    options: {
      data: {
        full_name: fullName.trim(),
        phone: phone ? phone.trim() : null,
        role,
        ...extraMeta
      }
    }
  });

  if (error) throw error;
  return data;
}

export async function signInUser(email, password) {
  const sb = requireSupabase();
  const { data, error } = await sb.auth.signInWithPassword({
    email: email.trim(),
    password
  });
  if (error) throw error;

  const profile = await fetchCurrentProfile(data.user.id);
  if (!profile) {
    throw new Error('User profile not found. Ensure supabase/functions.sql triggers are installed.');
  }
  if (!profile.is_active) {
    await sb.auth.signOut({ scope: 'local' });
    clearMatchingSharedSession(data.user.id);
    throw new Error('This account is suspended. Contact an administrator.');
  }
  syncRoleSessionFromShared(profile.role);
  return { user: data.user, profile };
}

export async function signOutUser(redirectTo = null) {
  const sb = getSupabaseClient();
  const isAdminPath = (window.location.pathname || '').toLowerCase().startsWith('/admin');
  if (sb) {
    const { data } = await sb.auth.getSession().catch(() => ({ data: null }));
    const signedOutUserId = data?.session?.user?.id || null;
    await sb.auth.signOut({ scope: 'local' });
    clearMatchingSharedSession(signedOutUserId);
  }
  window.location.href = redirectTo || (isAdminPath ? '/admin/login/' : resolvePageUrl('login.html'));
}

export async function fetchCurrentProfile(userId) {
  const sb = requireSupabase();
  const { data, error } = await sb
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

/**
 * Protects a role dashboard page. Verifies Supabase session + matching role.
 * Returns { sb, user, profile } or redirects / renders setup notice.
 */
export async function requireRoleSession(allowedRoles, bannerEl = null) {
  initThemeToggle();
  initNetworkStatusWatcher();
  const sb = getSupabaseClient();
  const isAdminOnly = Array.isArray(allowedRoles) && allowedRoles.length === 1 && allowedRoles[0] === 'admin';
  const fallbackLoginUrl = isAdminOnly ? '/admin/login/' : resolvePageUrl('login.html');

  if (!sb) {
    if (bannerEl) renderSupabaseConfigBanner(bannerEl);
    return null;
  }

  const { data: sessionData, error: sessionErr } = await sb.auth.getSession();
  if (sessionErr || !sessionData.session) {
    window.location.href = fallbackLoginUrl;
    return null;
  }

  const user = sessionData.session.user;
  let profile = null;
  try {
    profile = await fetchCurrentProfile(user.id);
  } catch (err) {
    showToast(formatFriendlyError(err, 'Unable to load your profile.'), 'error');
    return null;
  }

  if (!profile) {
    showToast('Profile record missing for this user.', 'error');
    return null;
  }

  if (!profile.is_active) {
    await sb.auth.signOut({ scope: 'local' });
    clearMatchingSharedSession(user.id);
    window.location.href = isAdminOnly ? '/admin/login/?error=suspended' : resolvePageUrl('login.html');
    return null;
  }

  if (allowedRoles && !allowedRoles.includes(profile.role)) {
    if (isAdminOnly) {
      await sb.auth.signOut({ scope: 'local' });
      clearMatchingSharedSession(user.id);
      window.location.href = '/admin/login/?error=unauthorized';
      return null;
    }
    window.location.href = getDashboardUrl(profile.role);
    return null;
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      clearMatchingSharedSession(user.id);
      window.location.href = isAdminOnly ? '/admin/login/?reason=session_expired' : resolvePageUrl('login.html?reason=session_expired');
    }
  });

  return { sb, user, profile };
}

export function bindSignOutButton(buttonEl) {
  if (!buttonEl) return;
  buttonEl.addEventListener('click', () => signOutUser());
}

export function buildPasswordResetRedirectUrl(portal = 'marketplace') {
  const suffix = portal === 'admin' ? '?portal=admin' : '';
  return `${window.location.origin}/pages/reset-password.html${suffix}`;
}

export function isRecoveryUrlParams() {
  const searchParams = new URLSearchParams(window.location.search || '');
  const hashRaw = (window.location.hash || '').replace(/^#/, '');
  const hashParams = new URLSearchParams(hashRaw);
  return searchParams.get('type') === 'recovery' || hashParams.get('type') === 'recovery';
}

export function redirectIfRecoveryUrl(portal = 'marketplace') {
  const path = (window.location.pathname || '').toLowerCase();
  if (path.endsWith('/reset-password.html')) return false;
  if (!isRecoveryUrlParams()) return false;

  const searchParams = new URLSearchParams(window.location.search || '');
  if (portal === 'admin' && !searchParams.has('portal')) {
    searchParams.set('portal', 'admin');
  }
  const qs = searchParams.toString();
  window.location.replace(`/pages/reset-password.html${qs ? `?${qs}` : ''}${window.location.hash || ''}`);
  return true;
}

export async function requestPasswordReset(email, { portal = 'marketplace', sbClient = null } = {}) {
  const cleanEmail = String(email || '').trim();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Enter a valid registered email address.');
  }
  const sb = sbClient || requireSupabase();
  const { error } = await sb.auth.resetPasswordForEmail(cleanEmail, {
    redirectTo: buildPasswordResetRedirectUrl(portal)
  });
  if (error) throw error;
}

export function wireForgotPasswordPanel({
  loginForm,
  forgotForm,
  showForgotBtn,
  backToLoginBtn,
  loginEmailInput,
  forgotEmailInput,
  forgotSubmitBtn,
  alertBox,
  portal = 'marketplace',
  sbClient = null,
  defaultSubmitLabel = 'Send Password Reset Link'
}) {
  if (!loginForm || !forgotForm || !showForgotBtn || !backToLoginBtn) return;

  function openForgotView() {
    setAlert(alertBox, '');
    if (forgotEmailInput && loginEmailInput && loginEmailInput.value.trim() && !forgotEmailInput.value.trim()) {
      forgotEmailInput.value = loginEmailInput.value.trim();
    }
    loginForm.classList.add('hidden');
    forgotForm.classList.remove('hidden');
    if (forgotEmailInput) forgotEmailInput.focus();
  }

  function openLoginView() {
    setAlert(alertBox, '');
    forgotForm.classList.add('hidden');
    loginForm.classList.remove('hidden');
    if (loginEmailInput) loginEmailInput.focus();
  }

  showForgotBtn.addEventListener('click', openForgotView);
  backToLoginBtn.addEventListener('click', openLoginView);

  if (new URLSearchParams(window.location.search).get('mode') === 'forgot') {
    openForgotView();
  }

  forgotForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertBox, '');
    const email = forgotEmailInput ? forgotEmailInput.value.trim() : '';
    if (!email || !email.includes('@')) {
      setAlert(alertBox, 'Enter the email address registered with your account.', 'warning');
      return;
    }

    forgotSubmitBtn.disabled = true;
    forgotSubmitBtn.textContent = 'Sending link...';
    try {
      await requestPasswordReset(email, { portal, sbClient });
      setAlert(
        alertBox,
        `Password reset link sent to ${email}. Check your inbox (and spam folder) and follow the link to set a new password.`,
        'success'
      );
    } catch (err) {
      setAlert(alertBox, formatFriendlyError(err, 'Could not send password reset email.'), 'danger');
    } finally {
      forgotSubmitBtn.disabled = false;
      forgotSubmitBtn.textContent = defaultSubmitLabel;
    }
  });
}

export async function initLandingPage() {
  initThemeToggle();
  if (redirectIfRecoveryUrl('marketplace')) return;
  const banner = document.getElementById('config-banner');
  const navActions = document.getElementById('landing-nav-actions');
  const sb = getSupabaseClient();
  if (!sb) {
    renderSupabaseConfigBanner(banner);
    return;
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === 'PASSWORD_RECOVERY') {
      window.location.replace('/pages/reset-password.html');
    }
  });

  const { data } = await sb.auth.getSession();
  if (!data?.session) return;

  try {
    const profile = await fetchCurrentProfile(data.session.user.id);
    if (profile && navActions) {
      navActions.innerHTML = `
        <a class="btn btn-primary" href="${getDashboardUrl(profile.role)}">Open ${profile.role} Dashboard</a>
        <button id="landing-signout-btn" class="btn btn-secondary" type="button">Sign Out</button>
      `;
      initThemeToggle();
      bindSignOutButton(document.getElementById('landing-signout-btn'));
    }
  } catch {
    // Keep public navigation if profile lookup fails
  }
}

export async function initLoginPage() {
  initThemeToggle();
  if (redirectIfRecoveryUrl('marketplace')) return;
  initNetworkStatusWatcher();
  const banner = document.getElementById('config-banner');
  const alertBox = document.getElementById('auth-alert');
  const form = document.getElementById('login-form');
  const submitBtn = document.getElementById('login-submit');
  const forgotForm = document.getElementById('forgot-password-form');
  const showForgotBtn = document.getElementById('show-forgot-btn');
  const backToLoginBtn = document.getElementById('back-to-login-btn');

  const reason = new URLSearchParams(window.location.search).get('reason');
  if (reason === 'session_expired') {
    setAlert(alertBox, 'Your session ended or expired. Please sign in again to continue.', 'warning');
  } else if (reason === 'password_updated') {
    setAlert(alertBox, 'Your password has been updated. Sign in with your new password.', 'success');
  }

  const sb = getSupabaseClient();
  if (!sb) {
    renderSupabaseConfigBanner(banner);
  } else {
    sb.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') {
        window.location.replace('/pages/reset-password.html');
      }
    });

    const { data } = await sb.auth.getSession();
    if (data?.session) {
      try {
        const profile = await fetchCurrentProfile(data.session.user.id);
        if (profile && profile.is_active) {
          syncRoleSessionFromShared(profile.role);
          alertBox.className = 'alert alert-info';
          alertBox.textContent = `Recent session: ${profile.full_name} (${profile.role}). `;
          const dashLink = document.createElement('a');
          dashLink.href = getDashboardUrl(profile.role);
          dashLink.textContent = `Open ${profile.role} dashboard`;
          dashLink.style.fontWeight = '600';
          dashLink.style.textDecoration = 'underline';
          alertBox.appendChild(dashLink);
          alertBox.appendChild(document.createTextNode(' or sign in below for another role.'));
          alertBox.classList.remove('hidden');
        }
      } catch {
        // Stay on login page
      }
    }
  }

  wireForgotPasswordPanel({
    loginForm: form,
    forgotForm,
    showForgotBtn,
    backToLoginBtn,
    loginEmailInput: document.getElementById('login-email'),
    forgotEmailInput: document.getElementById('forgot-email'),
    forgotSubmitBtn: document.getElementById('forgot-submit'),
    alertBox,
    portal: 'marketplace',
    sbClient: sb
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertBox, '');
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    if (!email || !password) {
      setAlert(alertBox, 'Enter both your email address and password.', 'warning');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in...';
    try {
      const { profile } = await signInUser(email, password);
      window.location.href = getDashboardUrl(profile.role);
    } catch (err) {
      setAlert(alertBox, formatFriendlyError(err, 'Sign in failed.'), 'danger');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In';
    }
  });
}

export async function initResetPasswordPage() {
  initThemeToggle();
  initNetworkStatusWatcher();
  const banner = document.getElementById('config-banner');
  const alertBox = document.getElementById('reset-alert');
  const subtitleEl = document.getElementById('reset-subtitle');
  const loadingEl = document.getElementById('reset-loading');
  const form = document.getElementById('reset-password-form');
  const submitBtn = document.getElementById('reset-submit');
  const completeBox = document.getElementById('reset-complete-actions');
  const invalidBox = document.getElementById('reset-invalid-actions');
  const dashLink = document.getElementById('reset-dashboard-link');
  const signinLink = document.getElementById('reset-signin-link');
  const requestNewLink = document.getElementById('reset-request-new-link');
  const navLoginLink = document.getElementById('reset-nav-login');
  const footerLoginLink = document.getElementById('reset-footer-login');

  const params = new URLSearchParams(window.location.search || '');
  const hashParams = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
  const portal = params.get('portal') === 'admin' ? 'admin' : 'marketplace';
  const defaultLoginUrl = portal === 'admin' ? '/admin/login/' : resolvePageUrl('login.html');
  const defaultForgotUrl = `${defaultLoginUrl}?mode=forgot`;

  if (navLoginLink) navLoginLink.href = defaultLoginUrl;
  if (footerLoginLink) footerLoginLink.href = defaultLoginUrl;
  if (requestNewLink) requestNewLink.href = defaultForgotUrl;
  if (signinLink) signinLink.href = defaultLoginUrl;

  const sb = getSupabaseClient(portal === 'admin' && params.get('from_scope') === 'admin' ? 'admin' : 'shared');
  if (!sb) {
    loadingEl.classList.add('hidden');
    renderSupabaseConfigBanner(banner);
    return;
  }

  const urlErr = params.get('error_description') || hashParams.get('error_description');
  if (urlErr) {
    loadingEl.classList.add('hidden');
    setAlert(alertBox, urlErr, 'danger');
    invalidBox.classList.remove('hidden');
    return;
  }

  let recoverySession = null;

  function showResetForm(session) {
    if (!session || recoverySession) return;
    recoverySession = session;
    loadingEl.classList.add('hidden');
    invalidBox.classList.add('hidden');
    form.classList.remove('hidden');
    if (session.user?.email) {
      subtitleEl.textContent = `Setting a new password for ${session.user.email}.`;
    }
  }

  const hasTokenInUrl =
    isRecoveryUrlParams() ||
    hashParams.has('access_token') ||
    params.has('code') ||
    params.has('token_hash');

  const { data: sub } = sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY' && session) {
      showResetForm(session);
    } else if (hasTokenInUrl && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session) {
      showResetForm(session);
    }
  });

  if (hasTokenInUrl) {
    const { data: initialData } = await sb.auth.getSession();
    if (initialData?.session) {
      showResetForm(initialData.session);
    } else {
      // Allow Supabase JS a brief window to finish exchanging URL recovery tokens
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (!recoverySession) {
        const { data: retryData } = await sb.auth.getSession();
        if (retryData?.session) {
          showResetForm(retryData.session);
        }
      }
    }
  }

  if (!recoverySession) {
    sub?.subscription?.unsubscribe?.();
    loadingEl.classList.add('hidden');
    setAlert(
      alertBox,
      'This password reset link is missing, invalid, or expired. Request a fresh password reset link to continue.',
      'warning'
    );
    invalidBox.classList.remove('hidden');
    return;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertBox, '');
    const newPassword = document.getElementById('reset-password').value;
    const confirmPassword = document.getElementById('reset-password-confirm').value;

    if (newPassword.length < 6) {
      setAlert(alertBox, 'New password must be at least 6 characters long.', 'warning');
      return;
    }
    if (newPassword !== confirmPassword) {
      setAlert(alertBox, 'Passwords do not match. Re-enter the same password in both fields.', 'warning');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Updating password...';

    try {
      const { data, error } = await sb.auth.updateUser({ password: newPassword });
      if (error) throw error;

      const userId = data?.user?.id || recoverySession.user?.id;
      let profile = null;
      if (userId) {
        try {
          const { data: profData } = await sb.from('profiles').select('*').eq('id', userId).maybeSingle();
          profile = profData;
        } catch {
          profile = null;
        }
      }

      if (profile?.role) {
        try {
          const scopeKey = getAuthStorageKey(portal === 'admin' && params.get('from_scope') === 'admin' ? 'admin' : 'shared');
          const raw = window.localStorage.getItem(scopeKey);
          if (raw) {
            window.localStorage.setItem(getAuthStorageKey(profile.role), raw);
          }
        } catch {
          // Ignore storage errors
        }
      }

      const role = profile?.role || (portal === 'admin' ? 'admin' : 'customer');
      const dashUrl = getDashboardUrl(role);
      const loginUrl = role === 'admin' ? '/admin/login/?reason=password_updated' : resolvePageUrl('login.html?reason=password_updated');

      dashLink.href = dashUrl;
      dashLink.textContent = `Open ${role} Dashboard`;
      signinLink.href = loginUrl;
      if (navLoginLink) navLoginLink.href = loginUrl;
      if (footerLoginLink) footerLoginLink.href = loginUrl;

      form.classList.add('hidden');
      completeBox.classList.remove('hidden');
      setAlert(alertBox, 'Password updated successfully! You can now open your dashboard or sign in.', 'success');
    } catch (err) {
      setAlert(alertBox, formatFriendlyError(err, 'Could not update password.'), 'danger');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Update Password';
    }
  });
}

export async function initRegisterPage() {
  initThemeToggle();
  initNetworkStatusWatcher();
  const banner = document.getElementById('config-banner');
  const alertBox = document.getElementById('auth-alert');
  const form = document.getElementById('register-form');
  const submitBtn = document.getElementById('register-submit');
  const roleInput = document.getElementById('register-role');
  const roleButtons = document.querySelectorAll('.role-option');
  const restaurantFields = document.getElementById('restaurant-extra-fields');
  const deliveryFields = document.getElementById('delivery-extra-fields');
  const detectGeoBtn = document.getElementById('detect-restaurant-geo');

  const sb = getSupabaseClient();
  if (!sb) {
    renderSupabaseConfigBanner(banner);
  }

  function applyRoleUi(role) {
    roleInput.value = role;
    roleButtons.forEach((b) => b.classList.toggle('active', b.dataset.role === role));
    restaurantFields.classList.toggle('hidden', role !== 'restaurant');
    deliveryFields.classList.toggle('hidden', role !== 'delivery');

    const restName = document.getElementById('rest-name');
    const restAddr = document.getElementById('rest-address');
    const restLat = document.getElementById('rest-lat');
    const restLon = document.getElementById('rest-lon');
    const required = role === 'restaurant';
    [restName, restAddr, restLat, restLon].forEach((el) => {
      if (el) el.required = required;
    });
  }

  // Honor ?role=restaurant|delivery|customer query param
  const urlRole = new URLSearchParams(window.location.search).get('role');
  if (['customer', 'restaurant', 'delivery'].includes(urlRole)) {
    applyRoleUi(urlRole);
  } else {
    applyRoleUi('customer');
  }

  roleButtons.forEach((btn) => {
    btn.addEventListener('click', () => applyRoleUi(btn.dataset.role));
  });

  if (detectGeoBtn) {
    detectGeoBtn.addEventListener('click', async () => {
      detectGeoBtn.disabled = true;
      detectGeoBtn.textContent = 'Detecting...';
      try {
        const coords = await getBrowserLocation();
        document.getElementById('rest-lat').value = coords.latitude;
        document.getElementById('rest-lon').value = coords.longitude;
        showToast('Coordinates filled from your browser location.', 'success');
      } catch (err) {
        showToast(err.message, 'warning');
      } finally {
        detectGeoBtn.disabled = false;
        detectGeoBtn.textContent = 'Use Current Location';
      }
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert(alertBox, '');
    const role = roleInput.value;
    const fullName = document.getElementById('reg-name').value.trim();
    const phone = document.getElementById('reg-phone').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const password = document.getElementById('reg-password').value;

    if (fullName.length < 2) {
      setAlert(alertBox, 'Please enter your full name (at least 2 characters).', 'warning');
      return;
    }
    if (phone.replace(/\D/g, '').length < 7) {
      setAlert(alertBox, 'Please enter a valid phone number (at least 7 digits).', 'warning');
      return;
    }
    if (password.length < 6) {
      setAlert(alertBox, 'Password must be at least 6 characters long.', 'warning');
      return;
    }

    const extraMeta = {};
    if (role === 'restaurant') {
      extraMeta.restaurant_name = document.getElementById('rest-name').value.trim();
      extraMeta.business_type = document.getElementById('rest-type').value;
      extraMeta.restaurant_address = document.getElementById('rest-address').value.trim();
      extraMeta.latitude = Number(document.getElementById('rest-lat').value);
      extraMeta.longitude = Number(document.getElementById('rest-lon').value);
      if (extraMeta.restaurant_name.length < 2 || extraMeta.restaurant_address.length < 3) {
        setAlert(alertBox, 'Enter your kitchen name and pickup address.', 'warning');
        return;
      }
      if (
        !Number.isFinite(extraMeta.latitude) || extraMeta.latitude < -90 || extraMeta.latitude > 90 ||
        !Number.isFinite(extraMeta.longitude) || extraMeta.longitude < -180 || extraMeta.longitude > 180
      ) {
        setAlert(alertBox, 'Enter valid GPS coordinates (latitude -90..90, longitude -180..180).', 'warning');
        return;
      }
    } else if (role === 'delivery') {
      extraMeta.vehicle_type = document.getElementById('deliv-vehicle').value;
      extraMeta.vehicle_number = document.getElementById('deliv-plate').value.trim();
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating account...';
    try {
      const result = await signUpUser({ email, password, fullName, phone, role, extraMeta });
      if (result.session) {
        syncRoleSessionFromShared(role);
        window.location.href = getDashboardUrl(role);
      } else {
        setAlert(
          alertBox,
          'Account created. Please check your email to confirm your address before signing in.',
          'success'
        );
        form.reset();
        applyRoleUi(role);
      }
    } catch (err) {
      setAlert(alertBox, formatFriendlyError(err, 'Registration failed.'), 'danger');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Create Account';
    }
  });
}
