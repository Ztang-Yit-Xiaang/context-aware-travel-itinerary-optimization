const VIEWS = new Set(["itinerary", "map", "repairs", "compare", "evidence", "settings"]);
const SIGN_IN_ERROR = "We couldn't sign you in. Please check your details and try again.";
const SESSION_ERROR = "Please sign in again to open your private workspace.";

function claims(token) {
  try {
    if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
  } catch {
    return null;
  }
}

function loopback(url) {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

function deploymentConfig(config, page) {
  const invalid = () => { throw new TypeError("This workspace's sign-in configuration is invalid."); };
  const fields = ["api_origin", "supabase_url", "supabase_publishable_key", "static_frontend",
    "allow_signup", "allow_password_recovery", "public_trial", "username_accounts"];
  if (!config || typeof config !== "object" || Array.isArray(config)
      || Object.keys(config).some(key => !fields.includes(key)) || config.static_frontend !== true
      || ("public_trial" in config && config.public_trial !== true)) invalid();
  if (["allow_signup", "allow_password_recovery", "username_accounts"].some(
    key => Object.hasOwn(config, key) && typeof config[key] !== "boolean",
  )) invalid();
  if (page.protocol !== "https:" && !(page.protocol === "http:" && loopback(page))) invalid();
  const origin = (value, auth = false) => {
    let url;
    try { url = new URL(value); } catch { invalid(); }
    if (typeof value !== "string" || value !== url.origin) invalid();
    const local = loopback(page) && loopback(url);
    if (loopback(url) && !local) invalid();
    if (url.protocol !== "https:" && !(local && page.protocol === "http:" && url.protocol === "http:")) invalid();
    if (auth && !local && (url.port || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname))) invalid();
    return url.origin;
  };
  const apiOrigin = origin(config.api_origin);
  const authOrigin = origin(config.supabase_url, true);
  const key = config.supabase_publishable_key;
  if (typeof key !== "string" || /sb_secret|service_role/i.test(key)
      || (!/^sb_publishable_[\w-]+$/.test(key) && claims(key)?.role !== "anon")) invalid();
  return {apiOrigin, authOrigin, key, publicTrial: config.public_trial === true};
}

/** Dependencies are injected so hosted behavior can be tested without a browser or network. */
export function createDeploymentClient({
  config = null, location, fetch, storage, document, recoveryStorage, history, now = Date.now,
} = {}) {
  if (config == null) {
    return {
      productFetch: (input, options) => fetch(input, options),
      currentAppPath: () => location.pathname,
      appRouteUrl: route => route,
      ensureHostedLogin: async () => {},
      signOutHosted: () => {},
      workspaceAccountScope: () => "",
    };
  }

  const page = new URL(location.href);
  const {apiOrigin, authOrigin, key, publicTrial} = deploymentConfig(config, page);
  const usernames = config.username_accounts === true;
  const storageKey = `product:hosted-auth:v1:${JSON.stringify([page.origin, page.pathname, apiOrigin, authOrigin, key])}`;
  const emailFlows = {signup: config.allow_signup === true, recovery: config.allow_password_recovery === true};
  const authReturn = new URL(page.href);
  authReturn.search = "";
  authReturn.hash = "";
  const pendingEmailKey = mode => `product:hosted-email:v1:${authReturn.href}:${authOrigin}:${mode}`;
  let callbackPending = page.searchParams.has("auth");
  let callbackLogin = null;
  let session = null;
  let authEpoch = 0;
  let refreshPromise = null;
  let loginPromise = null;

  function clearSession() {
    authEpoch += 1;
    session = null;
    try { storage?.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
  }

  function readSession(value) {
    if (usernames && publicTrial && value?.trial === true) return {trial: true};
    if (usernames && /^trip_[\w-]{43}$/.test(value?.access_token)
        && /^[\da-f-]{36}$/.test(value?.account_id) && /^[a-z0-9][a-z0-9_-]{2,31}$/.test(value?.username)) {
      return {access_token: value.access_token, account_id: value.account_id, username: value.username};
    }
    if (usernames && publicTrial) throw new Error(SESSION_ERROR);
    const token = claims(value?.access_token);
    // This checks shape and expiry only. The API must verify the signature and owner UID.
    if (!token || token.role !== "authenticated" || typeof token.sub !== "string" || !token.sub
        || token.iss !== `${authOrigin}/auth/v1` || !Number.isFinite(token.exp)
        || typeof value.refresh_token !== "string" || !value.refresh_token || /\s/.test(value.refresh_token)) {
      throw new Error(SESSION_ERROR);
    }
    return {access_token: value.access_token, refresh_token: value.refresh_token};
  }

  try {
    const saved = storage?.getItem(storageKey);
    if (saved) session = readSession(JSON.parse(saved));
  } catch {
    clearSession();
  }

  function remember(next) {
    session = next;
    try { storage?.setItem(storageKey, JSON.stringify(next)); } catch { /* Tab memory only. */ }
  }

  async function usernameLogin(mode, credentials) {
    const epoch = authEpoch;
    const action = mode === "signup" ? "register" : "login";
    const response = await fetch(`${apiOrigin}/account/${action}`, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(credentials), credentials: "omit", redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw Object.assign(new Error(SIGN_IN_ERROR), {status: response.status});
    const next = readSession(await response.json());
    if (epoch !== authEpoch || !next.account_id) throw new Error(SESSION_ERROR);
    remember(next);
  }

  function signOutHosted() {
    const token = session?.account_id ? session.access_token : null;
    clearSession();
    if (token) {
      return fetch(`${apiOrigin}/account/logout`, {
        method: "POST", headers: {Authorization: `Bearer ${token}`}, credentials: "omit",
        cache: "no-store", redirect: "error", keepalive: true, signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  }

  async function requestToken(grant, body) {
    const epoch = authEpoch;
    try {
      const response = await fetch(`${authOrigin}/auth/v1/token?grant_type=${grant}`, {
        method: "POST", headers: {apikey: key, "Content-Type": "application/json"},
        body: JSON.stringify(body), credentials: "omit", redirect: "error", cache: "no-store",
      });
      if (!response.ok) throw new Error(SIGN_IN_ERROR);
      const next = readSession(await response.json());
      if (epoch !== authEpoch || claims(next.access_token).exp * 1000 <= now()) throw new Error(SESSION_ERROR);
      remember(next);
      return next.access_token;
    } catch {
      if (epoch === authEpoch) clearSession();
      throw new Error(grant === "password" ? SIGN_IN_ERROR : SESSION_ERROR);
    }
  }

  async function accessToken() {
    if (!session) throw new Error(SESSION_ERROR);
    if (session.account_id) return session.access_token;
    if (claims(session.access_token).exp * 1000 > now() + 30000) return session.access_token;
    // Rotating refresh tokens must only be exchanged once, including concurrent API calls.
    if (!refreshPromise) {
      refreshPromise = requestToken("refresh_token", {refresh_token: session.refresh_token})
        .finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  }

  async function authJson(path, body, {method = "POST", accessToken: bearer} = {}) {
    const headers = {apikey: key, "Content-Type": "application/json"};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const response = await fetch(`${authOrigin}/auth/v1/${path}`, {
      method, headers, body: JSON.stringify(body), credentials: "omit", redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw new Error("auth_email_flow_failed");
    return response;
  }

  async function sendEmailLink(mode, credentials) {
    const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const pendingKey = pendingEmailKey(mode);
    if (!recoveryStorage) throw new Error("auth_email_flow_storage_unavailable");
    const redirect = new URL(authReturn);
    redirect.searchParams.set("auth", mode);
    recoveryStorage.setItem(pendingKey, JSON.stringify({verifier, expires: now() + 3600000}));
    try {
      const action = mode === "signup" ? "signup" : "recover";
      await authJson(`${action}?redirect_to=${encodeURIComponent(redirect.href)}`, {
        ...credentials, code_challenge: challenge, code_challenge_method: "s256",
      });
    } catch (error) {
      recoveryStorage.removeItem(pendingKey);
      throw error;
    }
  }

  async function consumeEmailLink() {
    callbackPending = false;
    const mode = page.searchParams.get("auth");
    const code = page.searchParams.get("code");
    if (!history?.replaceState) throw new Error("auth_email_flow_history_unavailable");
    // Remove the one-time code from the address before any request leaves the page.
    history.replaceState(null, "", authReturn.href);
    if (!Object.hasOwn(emailFlows, mode) || !emailFlows[mode]
        || page.searchParams.getAll("auth").length !== 1 || page.searchParams.getAll("code").length !== 1
        || !/^[\w-]{16,256}$/.test(code ?? "")) {
      throw new Error("auth_email_flow_invalid");
    }
    const pendingKey = pendingEmailKey(mode);
    const pending = JSON.parse(recoveryStorage?.getItem(pendingKey) || "null");
    recoveryStorage?.removeItem(pendingKey);
    if (!/^[0-9a-f]{64}$/.test(pending?.verifier ?? "") || !(pending.expires > now())) {
      throw new Error("auth_email_flow_invalid");
    }
    const response = await authJson("token?grant_type=pkce", {auth_code: code, code_verifier: pending.verifier});
    const recovered = readSession(await response.json());
    if (claims(recovered.access_token).exp * 1000 <= now()) throw new Error("auth_email_flow_invalid");
    clearSession();
    return {mode, token: recovered.access_token};
  }

  function mountLogin(message = "", recoveryToken = null, successful = false) {
    if (loginPromise) return loginPromise;
    const screen = document?.getElementById("loading-screen");
    if (!screen) throw new Error(message || SESSION_ERROR);
    const shell = document.getElementById("app-shell");
    if (shell) shell.hidden = true;
    screen.hidden = false;
    screen.removeAttribute("role");
    let resolveLogin;
    loginPromise = new Promise(resolve => { resolveLogin = resolve; });

    function openTrip(label) {
      const loading = document.createElement("p");
      loading.textContent = label;
      loading.className = "opening-trip";
      screen.setAttribute("role", "status");
      screen.replaceChildren(loading);
      if (message && typeof location.reload === "function") return location.reload();
      loginPromise = null;
      resolveLogin();
    }

    function render(mode, notice = "", successful = false) {
      const form = document.createElement("form");
      form.className = "recovery-card dialog-card hosted-login";
      form.setAttribute("aria-labelledby", "hosted-sign-in-title");
      const byName = usernames && (mode === "signin" || mode === "signup");
      const offerTrial = byName && publicTrial && mode === "signin";
      if (byName && !offerTrial) {
        const brand = document.createElement("p");
        brand.className = "eyebrow";
        brand.textContent = "Itinerary Repair Copilot";
        form.append(brand);
      }
      const heading = document.createElement("h1");
      heading.id = "hosted-sign-in-title";
      heading.textContent = {
        signin: offerTrial ? "California Coast" : "Sign in to your trip", signup: "Create an account",
        recovery: "Reset your password", reset: "Choose a new password",
      }[mode];
      const copy = document.createElement("p");
      copy.textContent = mode === "signin" ? "Sign in to open your workspace." : mode === "reset"
        ? "Choose a password with at least eight characters."
        : "Open the email link in this browser to continue.";
      if (byName) copy.textContent = mode === "signin"
        ? "Return to your trip and the places you like. Your preferences carry over to new chats."
        : "Keep your trip and preferences across visits. Save your password somewhere safe. Email recovery is unavailable.";
      let guest;
      if (offerTrial) {
        const cover = document.createElement("header");
        cover.className = "guest-cover";
        const route = document.createElement("p");
        route.textContent = "San Francisco → Los Angeles · 7 days";
        cover.append(heading, route);
        guest = document.createElement("button");
        guest.type = "button";
        guest.className = "primary guest-entry";
        guest.textContent = "Continue as guest";
        guest.addEventListener("click", () => {
          if (submit.disabled) return;
          remember({trial: true});
          openTrip("Opening your California road trip…");
        });
        copy.textContent = "Explore the drive and try a different stop on Day 5. No account needed.";
        const returning = document.createElement("p");
        returning.className = "returning-traveler";
        returning.textContent = "Sign in to keep your trip and preferences";
        const plan = document.createElement("button");
        plan.type = "button";
        plan.className = "guest-plan";
        plan.textContent = "Plan my own trip";
        plan.addEventListener("click", () => {
          if (submit.disabled) return;
          screen.dataset.planTrip = "yes";
          guest.click();
        });
        form.append(cover, copy, guest, plan, returning);
      } else form.append(heading, copy);
      const field = (name, label, autocomplete) => {
        const caption = document.createElement("label");
        const input = document.createElement("input");
        input.id = `hosted-sign-in-${name}`;
        input.name = name;
        input.type = name;
        input.autocomplete = autocomplete;
        input.required = true;
        caption.htmlFor = input.id;
        caption.textContent = label;
        form.append(caption, input);
        return input;
      };
      const email = mode === "reset" || byName ? null : field("email", "Email", "username");
      const username = byName ? field("text", "Username", "username") : null;
      if (username) {
        username.name = "username";
        username.maxLength = 32;
        username.pattern = "[a-zA-Z0-9][a-zA-Z0-9_\\-]{2,31}";
        username.title = "Use 3–32 letters, numbers, underscores or hyphens. Start with a letter or number.";
        username.placeholder = mode === "signup" ? "3–32 characters, e.g. coast_walker" : "Your username";
        username.autocapitalize = "none";
        username.spellcheck = false;
      }
      const password = mode === "recovery" ? null : field(
        "password", mode === "reset" ? "New password" : "Password",
        mode === "signin" ? "current-password" : "new-password",
      );
      if (password && mode !== "signin") password.minLength = byName ? 15 : 8;
      if (byName) {
        password.maxLength = 128;
        if (mode === "signup") password.placeholder = "At least 15 characters";
      }
      const error = document.createElement("p");
      error.id = "hosted-sign-in-error";
      error.setAttribute("role", successful ? "status" : "alert");
      error.textContent = notice;
      error.hidden = !notice;
      form.setAttribute("aria-describedby", error.id);
      const submit = document.createElement("button");
      submit.type = "submit";
      submit.className = "primary";
      submit.setAttribute("data-icon", {signin: "sign-in", signup: "email", recovery: "email", reset: "password"}[mode]);
      submit.textContent = {signin: "Sign in", signup: "Send confirmation email",
        recovery: "Send reset link", reset: "Update password"}[mode];
      if (byName && mode === "signup") {
        submit.textContent = "Create account";
        submit.setAttribute("data-icon", "sign-up");
      }
      form.append(error, submit);
      const navigate = (label, next) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.setAttribute("data-icon", {signin: "back", signup: "sign-up", recovery: "password"}[next]);
        button.textContent = label;
        button.addEventListener("click", () => {
          if (submit.disabled) return;
          if (mode === "reset") recoveryToken = null;
          render(next);
        });
        form.append(button);
      };
      if (mode === "signin") {
        if (!byName && emailFlows.recovery) navigate("Forgot password?", "recovery");
        if (byName || emailFlows.signup) navigate("Create an account", "signup");
      } else navigate("Back to sign in", "signin");
      // Replace the local loading copy and direct-file helper; never interpolate config or errors as HTML.
      screen.replaceChildren(form);
      form.addEventListener("submit", async event => {
        event.preventDefault();
        if (submit.disabled || !form.reportValidity()) return;
        submit.disabled = true;
        form.setAttribute("aria-busy", "true");
        error.hidden = true;
        const credentials = {};
        if (email) credentials.email = email.value.trim();
        if (username) credentials.username = username.value.trim();
        if (password) {
          credentials.password = password.value;
          password.value = "";
        }
        try {
          if (!byName && (mode === "signup" || mode === "recovery")) {
            await sendEmailLink(mode, credentials);
            render("signin", mode === "signup"
              ? "Check your email for a confirmation link."
              : "If an account matches this address, check your email for a reset link.", true);
            return;
          }
          if (mode === "reset") {
            await authJson("user", credentials, {method: "PUT", accessToken: recoveryToken});
            recoveryToken = null;
            clearSession();
            render("signin", "Password updated. Sign in with your new password.", true);
            return;
          }
          if (byName) await usernameLogin(mode, credentials);
          else await requestToken("password", credentials);
          openTrip(byName ? "Opening your trip…" : "Opening your workspace…");
        } catch (failure) {
          error.setAttribute("role", "alert");
          error.textContent = mode === "signin" ? SIGN_IN_ERROR : mode === "reset"
            ? "Could not update your password. Check the password requirements or request a new link."
            : "Could not send the email. Please try again later.";
          if (byName) {
            error.textContent = ({
              400: "Use 3–32 characters for your username and 15–128 for your password.",
              401: SIGN_IN_ERROR,
              409: "This username is taken. Try another or sign in.",
              429: "Too many attempts. Wait one minute and try again.",
            })[failure.status] || "We couldn't reach the account service. Please try again.";
          }
          error.hidden = false;
          (password ?? email).focus();
        } finally {
          credentials.password = "";
          submit.disabled = false;
          form.removeAttribute("aria-busy");
        }
      });
      (guest && !notice ? guest : username ?? email ?? password).focus();
    }
    render(recoveryToken ? "reset" : "signin", message, successful);
    return loginPromise;
  }

  async function ensureHostedLogin() {
    if (publicTrial && (!usernames || session?.trial)) return;
    if (callbackLogin) return callbackLogin;
    if (callbackPending) {
      callbackLogin = consumeEmailLink().then(
        callback => callback.mode === "recovery" ? mountLogin("", callback.token)
          : mountLogin("Email confirmed. Sign in to continue.", null, true),
        () => mountLogin("This link is invalid or expired. Request a new link in this browser."),
      );
      return callbackLogin;
    }
    if (session) {
      const epoch = authEpoch;
      try {
        await accessToken();
        if (epoch !== authEpoch) throw new Error(SESSION_ERROR);
        return;
      } catch { return mountLogin(SESSION_ERROR); }
    }
    return mountLogin();
  }

  async function productFetch(input, options) {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (typeof raw !== "string" || /[\s\\\u0000-\u001f\u007f]/.test(raw) || raw.startsWith("//")) {
      throw new TypeError("This request address is not allowed.");
    }
    const path = raw.split(/[?#]/)[0];
    if (/(?:^|\/)\.\.(?:\/|$)|\/\.(?:\/|$)|%(?:2e|2f|5c|25)/i.test(path)) {
      throw new TypeError("This request address is not allowed.");
    }
    const url = new URL(raw, location.href);
    const api = url.pathname.startsWith("/api/");
    if (url.username || url.password || ![page.origin, apiOrigin].includes(url.origin)
        || (!api && url.origin !== page.origin) || (api && (url.hash || url.pathname.includes("//")))) {
      throw new TypeError("This request address is not allowed.");
    }
    if (!api) return fetch(input, options);
    if (publicTrial && (!usernames || session?.trial)) {
      const target = `${apiOrigin}${url.pathname}${url.search}`;
      const request = typeof Request !== "undefined" && input instanceof Request ? new Request(target, input) : target;
      return fetch(request, {...options, credentials: "omit", redirect: "error", mode: "cors"});
    }
    const epoch = authEpoch;
    let token;
    try {
      token = await accessToken();
      if (epoch !== authEpoch) throw new Error(SESSION_ERROR);
    } catch {
      mountLogin(SESSION_ERROR);
      throw new Error(SESSION_ERROR);
    }
    const headers = new Headers(options?.headers ?? input?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const target = `${apiOrigin}${url.pathname}${url.search}`;
    const request = typeof Request !== "undefined" && input instanceof Request ? new Request(target, input) : target;
    const response = await fetch(request, {...options, headers, credentials: "omit", redirect: "error", mode: "cors"});
    if (epoch === authEpoch && (response.status === 401 || response.status === 403)) {
      clearSession();
      mountLogin(SESSION_ERROR);
    }
    return response;
  }

  function currentAppPath() {
    const view = new URL(location.href).searchParams.get("view");
    return `/app/${VIEWS.has(view) ? view : "itinerary"}`;
  }

  function appRouteUrl(route) {
    const view = typeof route === "string" && route.startsWith("/app/") ? route.slice(5) : "itinerary";
    const url = new URL(location.href);
    url.searchParams.delete("view");
    if (VIEWS.has(view) && view !== "itinerary") url.searchParams.set("view", view);
    return `${url.pathname}${url.search}${url.hash}`;
  }

  function workspaceAccountScope() {
    if (usernames) return session?.trial ? "" : session?.account_id ?? null;
    return emailFlows.signup ? claims(session?.access_token)?.sub ?? null : "";
  }

  return {productFetch, currentAppPath, appRouteUrl, ensureHostedLogin, signOutHosted, workspaceAccountScope,
    accountName: () => session?.username ?? ""};
}

let defaultClient;
let defaultWindow;
let defaultConfig;

function browserClient() {
  const browser = window;
  if (!defaultClient || defaultWindow !== browser || defaultConfig !== browser.PRODUCT_DEPLOYMENT) {
    let storage, recoveryStorage;
    if (browser.PRODUCT_DEPLOYMENT != null) {
      try { storage = browser.sessionStorage; } catch { /* Storage may be disabled. */ }
      if (browser.PRODUCT_DEPLOYMENT.allow_signup || browser.PRODUCT_DEPLOYMENT.allow_password_recovery) {
        try { recoveryStorage = browser.localStorage; } catch { /* Email links need shared browser storage. */ }
      }
    }
    defaultClient = createDeploymentClient({
      config: browser.PRODUCT_DEPLOYMENT, location: browser.location,
      fetch: (input, options) => browser.fetch(input, options), storage, document: browser.document,
      recoveryStorage, history: browser.history,
    });
    defaultWindow = browser;
    defaultConfig = browser.PRODUCT_DEPLOYMENT;
  }
  return defaultClient;
}

// Only the initial, read-only health check may be replayed on a cold start.
export async function loadTripHealth(api, status, hosted = globalThis.window?.PRODUCT_DEPLOYMENT?.static_frontend) {
  if (!hosted) return api("/api/health");
  const note = setTimeout(() => {
    status("Waking up the trip server… The first visit can take 10–20 seconds.");
  }, 1600);
  try {
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      try {
        const health = await api("/api/health", {signal: controller.signal});
        status("Opening your itinerary…");
        return health;
      } catch (error) {
        const transient = controller.signal.aborted || error instanceof TypeError || [502, 503, 504].includes(error.status);
        if (!transient || attempt >= 1) throw error;
      } finally {
        clearTimeout(timeout);
      }
      clearTimeout(note);
      status("Still connecting… Trying once more.");
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  } finally {
    clearTimeout(note);
  }
}

export function productFetch(input, options) {
  if (window.PRODUCT_DEPLOYMENT == null) return window.fetch(input, options);
  return browserClient().productFetch(input, options);
}
export function currentAppPath() { return browserClient().currentAppPath(); }
export function appRouteUrl(route) { return browserClient().appRouteUrl(route); }
export function ensureHostedLogin() { return browserClient().ensureHostedLogin(); }
export function accountName() { return browserClient().accountName?.() ?? ""; }
export function workspaceAccountScope() { return browserClient().workspaceAccountScope(); }
export function signOutHosted() {
  if (window.PRODUCT_DEPLOYMENT == null) return;
  return browserClient().signOutHosted();
}
