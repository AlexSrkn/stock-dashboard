/**
 * Dedicated auth screens: /login /register /check-email /forgot-password /reset-password
 */

import { applySeo } from "./seo.js";

/** @typedef {{ id: number, email: string, name: string|null, role: string, plan: string, emailVerified: boolean, createdAt: string }} PublicUser */

/** @type {PublicUser | null} */
let currentUser = null;
/** Server-computed Premium entitlement from /api/auth/me (not client-editable claims). */
let currentPremium = false;

const AUTH_PATHS = new Set([
  "/login",
  "/register",
  "/check-email",
  "/forgot-password",
  "/reset-password",
]);

const EYE_OPEN = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6"/></svg>`;
const EYE_OFF = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6A3 3 0 0 0 12 15a3 3 0 0 0 2.4-1.2M9.9 5.1A10.5 10.5 0 0 1 12 5c6.5 0 10 7 10 7a18.4 18.4 0 0 1-4.2 4.8M6.1 6.1C3.7 7.8 2 12 2 12a18.5 18.5 0 0 0 7.2 5.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

export function isAuthPath(pathname = location.pathname) {
  const p = String(pathname || "/").replace(/\/+$/, "") || "/";
  return AUTH_PATHS.has(p);
}

export function getCurrentAuthUser() {
  return currentUser;
}

/** True when the server says this session has Premium (or admin). */
export function getServerPremiumAccess() {
  if (currentUser?.role === "admin") return true;
  return Boolean(currentPremium);
}

function applyAuthPayload(data) {
  currentUser = data?.user || null;
  if (typeof data?.premium === "boolean") {
    currentPremium = data.premium;
  } else if (currentUser?.role === "admin") {
    currentPremium = true;
  } else {
    // Fallback only when older responses omit `premium`.
    currentPremium = currentUser?.plan === "premium";
  }
  syncPremiumAccessClass();
}

/** Hide nav Premium badges when the session already has Premium access. */
function syncPremiumAccessClass() {
  document.body.classList.toggle("has-premium-access", getServerPremiumAccess());
}

async function authFetch(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`);
    err.code = data?.error || "request_failed";
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function qs(root, sel) {
  return root.querySelector(sel);
}

function setMsg(el, message, show) {
  if (!el) return;
  if (!show || !message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.hidden = false;
}

function setBusy(form, busy, labelIdle, labelBusy) {
  const btn = form?.querySelector('[type="submit"]');
  form?.querySelectorAll("input, button").forEach((el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLButtonElement) {
      el.disabled = busy;
    }
  });
  if (btn) btn.textContent = busy ? labelBusy : labelIdle;
}

function passwordScore(pw) {
  let score = 0;
  if (pw.length >= 8) score += 1;
  if (pw.length >= 12) score += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
  if (/\d/.test(pw) || /[^A-Za-z0-9]/.test(pw)) score += 1;
  return Math.min(4, score);
}

function updateStrength(root, password) {
  const wrap =
    root?.matches?.("[data-auth-strength]") ? root : qs(root, "[data-auth-strength]");
  if (!wrap) return;
  const score = password ? passwordScore(password) : 0;
  const bars = [...wrap.querySelectorAll(".auth-strength__bar")];
  const label = qs(wrap, ".auth-strength__label");
  const labels = ["", "Weak", "Fair", "Good", "Strong"];
  bars.forEach((bar, i) => {
    const on = i < score;
    bar.classList.toggle("is-on", on);
    bar.classList.toggle("is-weak", on && score <= 1);
    bar.classList.toggle("is-warn", on && score === 2);
  });
  if (label) label.textContent = password ? `Strength: ${labels[score] || "Weak"}` : "Password strength";

  const reqs = {
    len: password.length >= 8,
    case: /[a-z]/.test(password) && /[A-Z]/.test(password),
    num: /\d/.test(password),
    special: /[^A-Za-z0-9]/.test(password),
  };
  wrap.querySelectorAll("[data-req]").forEach((li) => {
    const key = li.getAttribute("data-req");
    li.classList.toggle("is-met", Boolean(reqs[key]));
  });
}

function wirePasswordToggles(root) {
  root.querySelectorAll("[data-toggle-password]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-toggle-password");
      const input = id ? document.getElementById(id) : null;
      if (!(input instanceof HTMLInputElement)) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.innerHTML = show ? EYE_OFF : EYE_OPEN;
    });
    btn.innerHTML = EYE_OPEN;
  });
}

function showScreen(name) {
  const page = document.getElementById("view-auth");
  if (!page) return;
  page.querySelectorAll("[data-auth-screen]").forEach((el) => {
    el.hidden = el.getAttribute("data-auth-screen") !== name;
  });
}

function pendingVerifyEmail() {
  try {
    return sessionStorage.getItem("ta_pending_verify_email") || "";
  } catch {
    return "";
  }
}

function setPendingVerifyEmail(email) {
  try {
    if (email) sessionStorage.setItem("ta_pending_verify_email", email);
    else sessionStorage.removeItem("ta_pending_verify_email");
  } catch {
    /* ignore */
  }
}

export function showAuthRoute() {
  // Close drawers and restore desktop topbar chrome (nav must stay inside .topbar__start,
  // otherwise it renders as a second row and looks like the topbar "extended").
  if (typeof window.clearMobileOverlays === "function") {
    window.clearMobileOverlays();
  } else if (typeof window.closeMobileTopbarNav === "function") {
    window.closeMobileTopbarNav();
  }
  window.syncMobileTopbarChrome?.();

  const landing = document.getElementById("view-landing");
  const shell = document.getElementById("app-shell");
  const auth = document.getElementById("view-auth");
  const premium = document.getElementById("view-premium");
  const admin = document.getElementById("view-admin");
  const faq = document.getElementById("view-faq");
  const methodology = document.getElementById("view-methodology");
  const dataSources = document.getElementById("view-data-sources");
  const about = document.getElementById("view-about");
  const contact = document.getElementById("view-contact");
  const legalPages = document.querySelectorAll('[id^="view-legal-"]');
  if (landing) landing.hidden = true;
  if (shell) shell.hidden = true;
  document.documentElement.setAttribute("data-boot", "page");
  if (premium) premium.hidden = true;
  if (admin) admin.hidden = true;
  if (faq) faq.hidden = true;
  if (methodology) methodology.hidden = true;
  if (dataSources) dataSources.hidden = true;
  if (about) about.hidden = true;
  if (contact) contact.hidden = true;
  legalPages.forEach((page) => {
    page.hidden = true;
  });
  if (auth) {
    auth.hidden = false;
    auth.removeAttribute("hidden");
    // Brand is redundant with the site topbar; keep it out of layout.
    qs(auth, ".auth-page__brand")?.setAttribute("hidden", "");
  }
  document.body.classList.add("is-auth");
  document.body.classList.remove("is-landing");
  document.body.classList.remove("is-premium");
  document.body.classList.remove("is-admin");
  document.body.classList.remove("is-faq");
  document.body.classList.remove("is-methodology");
  document.body.classList.remove("is-data-sources");
  document.body.classList.remove("is-about");
  document.body.classList.remove("is-contact");
  document.body.classList.remove("is-legal-page");

  const path = (location.pathname || "/").replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(location.search);

  const focusSoon = (sel) => {
    requestAnimationFrame(() => {
      qs(auth, sel)?.focus?.();
    });
  };

  if (path === "/register") {
    showScreen("register");
    applySeo("/register");
    focusSoon("#auth-register-name");
  } else if (path === "/check-email") {
    showScreen("check-email");
    applySeo("/check-email");
    const email = params.get("email") || pendingVerifyEmail();
    const el = qs(auth, "#auth-check-email-address");
    if (el) el.textContent = email || "your inbox";
    if (email) setPendingVerifyEmail(email);
  } else if (path === "/forgot-password") {
    showScreen("forgot");
    applySeo("/forgot-password");
    focusSoon("#auth-forgot-email");
  } else if (path === "/reset-password") {
    showScreen("reset");
    applySeo("/reset-password");
    const tokenInput = qs(auth, "#auth-reset-token");
    if (tokenInput) tokenInput.value = params.get("token") || "";
    focusSoon("#auth-reset-password");
  } else {
    showScreen("login");
    applySeo("/login");
    if (params.get("verified") === "1") {
      setMsg(qs(auth, "#auth-login-success"), "Email verified. You can log in now.", true);
    }
    focusSoon("#auth-login-email");
  }
}

export function hideAuthRoute() {
  const auth = document.getElementById("view-auth");
  if (auth) {
    auth.hidden = true;
    auth.setAttribute("hidden", "");
  }
  document.body.classList.remove("is-auth");
}

function navigate(path) {
  history.pushState({ auth: true }, "", path);
  // Go through the app router so landing/shell/auth chrome stays consistent.
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function userInitials(user) {
  const name = String(user?.name || user?.displayName || "").trim();
  if (name) {
    const parts = name.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] || ""}${parts[1][0] || ""}`.toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  }
  const local = String(user?.email || "?").split("@")[0] || "?";
  return local.slice(0, 2).toUpperCase();
}

function renderTopbarUser() {
  const root = document.getElementById("topbar-login");
  if (!root) return;
  const guest = qs(root, "#topbar-login-guest");
  const user = qs(root, "#topbar-login-user");
  const avatarEl = qs(root, "#topbar-login-avatar");
  const labelEl = qs(root, "#topbar-login-user-name");
  const menuNameEl = qs(root, "#topbar-login-menu-name");
  const planEl = qs(root, "#topbar-login-user-plan");
  const emailMenuEl = qs(root, "#topbar-login-user-email-menu");
  const trigger = qs(root, "#topbar-login-user-trigger");

  if (currentUser) {
    guest?.setAttribute("hidden", "");
    user?.removeAttribute("hidden");
    const displayName = String(currentUser.name || currentUser.displayName || "").trim();
    const initials = userInitials(currentUser);
    if (avatarEl) avatarEl.textContent = initials;
    if (labelEl) labelEl.textContent = displayName || "Account";
    if (trigger) {
      trigger.setAttribute(
        "aria-label",
        displayName ? `Account menu for ${displayName}` : `Account menu for ${currentUser.email}`
      );
    }
    if (menuNameEl) {
      if (displayName) {
        menuNameEl.textContent = displayName;
        menuNameEl.hidden = false;
      } else {
        menuNameEl.textContent = "";
        menuNameEl.hidden = true;
      }
    }
    if (emailMenuEl) {
      emailMenuEl.textContent = currentUser.email;
      emailMenuEl.hidden = false;
    }
    if (planEl) {
      planEl.textContent = getServerPremiumAccess() ? "Premium" : "Free plan";
      planEl.hidden = false;
    }
  } else {
    user?.setAttribute("hidden", "");
    guest?.removeAttribute("hidden");
  }
}

export async function refreshAuthSession() {
  try {
    const data = await authFetch("/api/auth/me");
    applyAuthPayload(data);
  } catch {
    currentUser = null;
    currentPremium = false;
    syncPremiumAccessClass();
  }
  renderTopbarUser();
  return currentUser;
}

export function setupAuthLoginPanel() {
  const root = document.getElementById("topbar-login");
  const authView = document.getElementById("view-auth");
  if (!root || !authView) return;

  root.hidden = false;
  document.body.classList.add("has-auth-login");
  wirePasswordToggles(authView);

  const userTrigger = qs(root, "#topbar-login-user-trigger");
  const userPanel = qs(root, "#topbar-login-user-menu");
  const logoutBtn = qs(root, "#topbar-login-logout");

  void refreshAuthSession();

  userTrigger?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!userPanel) return;
    const open = userPanel.hidden;
    userPanel.hidden = !open;
    userTrigger.setAttribute("aria-expanded", String(open));
  });

  logoutBtn?.addEventListener("click", async () => {
    try {
      await authFetch("/api/auth/logout", { method: "POST", body: "{}" });
    } catch {
      /* ignore */
    }
    currentUser = null;
    currentPremium = false;
    syncPremiumAccessClass();
    renderTopbarUser();
    if (userPanel) {
      userPanel.hidden = true;
      userTrigger?.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("click", (e) => {
    if (!userPanel || userPanel.hidden) return;
    if (root.contains(e.target)) return;
    userPanel.hidden = true;
    userTrigger?.setAttribute("aria-expanded", "false");
  });

  // --- Login ---
  const loginForm = qs(authView, "#auth-login-form");
  loginForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = qs(authView, "#auth-login-error");
    const okEl = qs(authView, "#auth-login-success");
    setMsg(errEl, "", false);
    const email = String(qs(authView, "#auth-login-email")?.value || "").trim();
    const password = String(qs(authView, "#auth-login-password")?.value || "");
    try {
      setBusy(loginForm, true, "Log in", "Signing in…");
      const data = await authFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      applyAuthPayload(data);
      renderTopbarUser();
      const nextRaw = new URLSearchParams(window.location.search).get("next") || "";
      const next =
        nextRaw.startsWith("/") && !nextRaw.startsWith("//") && !nextRaw.includes("://")
          ? nextRaw
          : "/stocks";
      history.pushState({}, "", next);
      hideAuthRoute();
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch (err) {
      if (err?.code === "email_unverified") {
        setPendingVerifyEmail(email);
        navigate(`/check-email?email=${encodeURIComponent(email)}`);
        return;
      }
      setMsg(okEl, "", false);
      setMsg(errEl, err instanceof Error ? err.message : "Could not log in.", true);
    } finally {
      setBusy(loginForm, false, "Log in", "Signing in…");
    }
  });

  // --- Register ---
  const registerForm = qs(authView, "#auth-register-form");
  const regPassword = qs(authView, "#auth-register-password");
  regPassword?.addEventListener("input", () => updateStrength(authView, regPassword.value));

  registerForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = qs(authView, "#auth-register-error");
    setMsg(errEl, "", false);
    const name = String(qs(authView, "#auth-register-name")?.value || "").trim();
    const email = String(qs(authView, "#auth-register-email")?.value || "").trim();
    const password = String(regPassword?.value || "");
    const confirm = String(qs(authView, "#auth-register-confirm")?.value || "");
    const terms = qs(authView, "#auth-register-terms");
    if (terms instanceof HTMLInputElement && !terms.checked) {
      setMsg(errEl, "Please accept the terms to continue.", true);
      return;
    }
    if (password !== confirm) {
      setMsg(errEl, "Passwords do not match.", true);
      return;
    }
    try {
      setBusy(registerForm, true, "Create account", "Creating…");
      const data = await authFetch("/api/auth/signup", {
        method: "POST",
        body: JSON.stringify({ name, email, password }),
      });
      if (data.requiresEmailVerification) {
        setPendingVerifyEmail(email);
        if (data.verifyUrl) {
          console.info("[auth] Verify email URL:", data.verifyUrl);
          try {
            sessionStorage.setItem("ta_dev_verify_url", data.verifyUrl);
          } catch {
            /* ignore */
          }
        }
        navigate(`/check-email?email=${encodeURIComponent(email)}`);
        return;
      }
      applyAuthPayload(data);
      renderTopbarUser();
      history.pushState({}, "", "/stocks");
      hideAuthRoute();
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch (err) {
      setMsg(errEl, err instanceof Error ? err.message : "Could not create account.", true);
    } finally {
      setBusy(registerForm, false, "Create account", "Creating…");
    }
  });

  // --- Check email / resend ---
  const resendBtn = qs(authView, "#auth-resend-verification");
  resendBtn?.addEventListener("click", async () => {
    const errEl = qs(authView, "#auth-check-error");
    const okEl = qs(authView, "#auth-check-success");
    const email = pendingVerifyEmail() || String(qs(authView, "#auth-check-email-address")?.textContent || "");
    setMsg(errEl, "", false);
    setMsg(okEl, "", false);
    if (!email || email === "your inbox") {
      setMsg(errEl, "Missing email. Go back and register again.", true);
      return;
    }
    try {
      resendBtn.disabled = true;
      resendBtn.textContent = "Sending…";
      const data = await authFetch("/api/auth/resend-verification", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setMsg(okEl, data.message || "If needed, a new link was sent.", true);
      if (data.verifyUrl) {
        console.info("[auth] Verify email URL:", data.verifyUrl);
        const hint = qs(authView, "#auth-check-dev-hint");
        if (hint) {
          hint.hidden = false;
          hint.innerHTML = `Dev link: <a href="${data.verifyUrl}">${data.verifyUrl}</a>`;
        }
      }
    } catch (err) {
      setMsg(errEl, err instanceof Error ? err.message : "Could not resend.", true);
    } finally {
      resendBtn.disabled = false;
      resendBtn.textContent = "Resend verification email";
    }
  });

  // Show stored dev verify URL on check-email
  const devHint = qs(authView, "#auth-check-dev-hint");
  try {
    const url = sessionStorage.getItem("ta_dev_verify_url");
    if (url && devHint) {
      devHint.hidden = false;
      devHint.innerHTML = `Dev link: <a href="${url}">Open verification link</a>`;
    }
  } catch {
    /* ignore */
  }

  // --- Forgot ---
  const forgotForm = qs(authView, "#auth-forgot-form");
  forgotForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = qs(authView, "#auth-forgot-error");
    const okEl = qs(authView, "#auth-forgot-success");
    setMsg(errEl, "", false);
    setMsg(okEl, "", false);
    const email = String(qs(authView, "#auth-forgot-email")?.value || "").trim();
    try {
      setBusy(forgotForm, true, "Send reset link", "Sending…");
      const data = await authFetch("/api/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setMsg(okEl, data.message || "Check your email for a reset link.", true);
      if (data.resetUrl) {
        console.info("[auth] Reset URL:", data.resetUrl);
        const hint = qs(authView, "#auth-forgot-dev-hint");
        if (hint) {
          hint.hidden = false;
          hint.innerHTML = `Dev link: <a href="${data.resetUrl}">Open reset link</a>`;
        }
      }
    } catch (err) {
      setMsg(errEl, err instanceof Error ? err.message : "Could not send reset link.", true);
    } finally {
      setBusy(forgotForm, false, "Send reset link", "Sending…");
    }
  });

  // --- Reset ---
  const resetForm = qs(authView, "#auth-reset-form");
  const resetPw = qs(authView, "#auth-reset-password");
  resetPw?.addEventListener("input", () =>
    updateStrength(qs(authView, "#auth-reset-strength"), resetPw.value)
  );

  resetForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = qs(authView, "#auth-reset-error");
    setMsg(errEl, "", false);
    const token = String(qs(authView, "#auth-reset-token")?.value || "").trim();
    const password = String(resetPw?.value || "");
    const confirm = String(qs(authView, "#auth-reset-confirm")?.value || "");
    if (!token) {
      setMsg(errEl, "This reset link is missing a token. Request a new one.", true);
      return;
    }
    if (password !== confirm) {
      setMsg(errEl, "Passwords do not match.", true);
      return;
    }
    try {
      setBusy(resetForm, true, "Update password", "Updating…");
      await authFetch("/api/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({ token, password }),
      });
      navigate("/login?verified=0");
      showAuthRoute();
      setMsg(qs(authView, "#auth-login-success"), "Password updated. Log in with your new password.", true);
    } catch (err) {
      setMsg(errEl, err instanceof Error ? err.message : "Could not update password.", true);
    } finally {
      setBusy(resetForm, false, "Update password", "Updating…");
    }
  });

  // SPA navigation for auth links (topbar + auth footers + mobile drawer)
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.(
      'a[href="/login"], a[href="/register"], a[href="/forgot-password"], a[href="/check-email"], a[href="/reset-password"]'
    );
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    // Close the mobile sidebar so /login and /register are visible (no extended topbar).
    if (typeof window.clearMobileOverlays === "function") {
      window.clearMobileOverlays();
    } else if (typeof window.closeMobileTopbarNav === "function") {
      window.closeMobileTopbarNav();
    }
    navigate(href);
  });
}
