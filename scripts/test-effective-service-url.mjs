// Run from any directory with Node and the repository's npm dependencies installed.
// Playwright is intentionally optional: set PLAYWRIGHT_MODULE_PATH to an existing
// Playwright package if it is not otherwise resolvable. No browser is downloaded.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright"));
} catch {
  throw new Error("Playwright is unavailable. Set PLAYWRIGHT_MODULE_PATH to an installed Playwright package; this check does not install dependencies or browsers.");
}

const root = fileURLToPath(new URL("../", import.meta.url));
const localRoot = path.join(root, ".local");
await mkdir(localRoot, { recursive: true });
const scratch = await mkdtemp(path.join(localRoot, "effective-service-url-"));
const originalEnv = { ...process.env };
const builtin = "https://builtin.example.invalid";
const override = "https://override.example.invalid";
const replacement = "https://replacement.example.invalid";
const credentialSentinels = ["display-check-user", "display-check-password"];
const invalidCredentials = `https://${credentialSentinels.join(":")}@invalid.example.invalid/`;
const labels = { public: "公网 HTTPS 服务", lan: "局域网服务", local: "本机服务", empty: "尚未配置", invalid: "地址无效或不安全" };
const androidUA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36";

const variants = [
  { name: "builtin", url: builtin },
  { name: "empty", url: "" },
  { name: "invalid-builtin", url: invalidCredentials }
];
const cases = [
  { name: "built-in HTTPS", variant: "builtin", address: builtin, profile: "public" },
  { name: "local override wins and normalizes trailing slash", variant: "builtin", stored: `${override}/`, address: override, profile: "public" },
  { name: "empty override retains built-in default", variant: "builtin", stored: "", address: builtin, profile: "public" },
  { name: "LAN HTTPS override", variant: "builtin", stored: "https://192.168.55.44:8443", address: "https://192.168.55.44:8443", profile: "lan" },
  { name: "loopback HTTPS override", variant: "builtin", stored: "https://localhost:9443", address: "https://localhost:9443", profile: "local" },
  { name: "invalid credential-bearing override fails closed", variant: "builtin", stored: invalidCredentials, address: "", profile: "invalid" },
  { name: "production HTTP override fails closed", variant: "builtin", stored: "http://insecure.example.invalid", address: "", profile: "invalid" },
  { name: "production loopback HTTP override fails closed", variant: "builtin", stored: "http://localhost:8080", address: "", profile: "invalid" },
  { name: "malformed override fails closed", variant: "builtin", stored: "not-a-server", address: "", profile: "invalid" },
  { name: "path-bearing override fails closed", variant: "builtin", stored: `${override}/api`, address: "", profile: "invalid" },
  { name: "unconfigured build", variant: "empty", address: "", profile: "empty" },
  { name: "invalid built-in address fails closed", variant: "invalid-builtin", address: "", profile: "invalid" },
  { name: "built-in instance survives later storage override", variant: "builtin", mutate: replacement, address: builtin, profile: "public" },
  { name: "override instance survives later invalid storage", variant: "builtin", stored: override, mutate: invalidCredentials, address: override, profile: "public" },
  { name: "invalid instance stays invalid after storage repair", variant: "builtin", stored: invalidCredentials, mutate: override, address: "", profile: "invalid" },
  { name: "unreadable local override uses selected built-in", variant: "builtin", stored: override, denyServerRead: true, address: builtin, profile: "public" },
  { name: "signed-in cancellation preserves the account", variant: "builtin", address: builtin, profile: "public", signedIn: true }
];

let browser;
const servers = [];
const origins = new Map();
const failures = [];
let passed = 0;

function check(condition, message) { assert.ok(condition, message); }

async function startVariant(variant) {
  for (const key of Object.keys(process.env)) if (key.startsWith("VITE_")) delete process.env[key];
  process.env.NODE_ENV = "production";
  process.env.VITE_SIGNALING_URL = variant.url;
  const outDir = path.join(scratch, variant.name);
  await build({ root, envDir: scratch, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const server = await preview({ root, configFile: false, logLevel: "silent", build: { outDir }, preview: { host: "127.0.0.1", port: 0, strictPort: true } });
  servers.push(server);
  const address = server.httpServer.address();
  check(address && typeof address !== "string", "preview must bind a loopback TCP endpoint");
  origins.set(variant.name, `http://127.0.0.1:${address.port}`);
}

async function runCase(item) {
  const origin = origins.get(item.variant);
  const context = await browser.newContext({
    viewport: { width: item.signedIn ? 1280 : 430, height: 932 },
    userAgent: item.signedIn ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36" : androidUA,
    serviceWorkers: "block"
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const pageErrors = [];
  const requests = [];
  let navigations = 0;
  let unexpectedRequests = 0;
  await context.routeWebSocket("**/*", socket => { unexpectedRequests++; socket.close(); });
  page.on("pageerror", () => pageErrors.push("application exception"));
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  const user = { id: "synthetic-ui-user", username: "synthetic-ui-user", email: "synthetic@example.invalid", role: "user" };
  const auth = { user, accessToken: "synthetic-ui-access", refreshToken: "synthetic-ui-refresh", expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  const device = { id: "synthetic-ui-device", userId: user.id, deviceName: "Synthetic UI device", deviceFingerprint: "9f8f4249-a37c-4936-a082-a5ea5dcd5f64", osName: "Android", appVersion: "test", note: "", lastSeenAt: new Date().toISOString(), online: true, current: true };
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && !url.pathname.startsWith("/api/")) return route.continue();
    requests.push({ method: route.request().method(), path: url.pathname });
    if (item.signedIn && url.origin === builtin) {
      let body;
      if (url.pathname === "/api/v1/auth/login" && route.request().method() === "POST") body = auth;
      if (url.pathname === "/api/v1/auth/me") body = { user };
      if (url.pathname === "/api/v1/devices/register" || url.pathname.endsWith("/heartbeat")) body = { device };
      if (url.pathname === "/api/v1/devices") body = { devices: [device] };
      if (body) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    unexpectedRequests++;
    return route.abort();
  });
  await page.addInitScript(({ stored, denyServerRead }) => {
    if (stored !== undefined) localStorage.setItem("remoteassist.serverURL", stored);
    const nativeGet = Storage.prototype.getItem;
    if (denyServerRead) Storage.prototype.getItem = function (key) {
      if (this === localStorage && key === "remoteassist.serverURL") throw new DOMException("Synthetic storage read denied", "SecurityError");
      return nativeGet.call(this, key);
    };
    globalThis.__serviceUrlAudit = { mutations: [], documentId: crypto.randomUUID() };
    for (const operation of ["setItem", "removeItem", "clear"]) {
      const original = Storage.prototype[operation];
      Storage.prototype[operation] = function (...args) {
        globalThis.__serviceUrlAudit.mutations.push({ operation, key: operation === "clear" ? null : String(args[0]) });
        return original.apply(this, args);
      };
    }
  }, { stored: item.stored, denyServerRead: item.denyServerRead === true });

  function assertAddress(text, contextName) {
    check(text.includes(item.address || labels[item.profile]), `${contextName}: selected address or explicit state must be visible`);
    check(text.includes(labels[item.profile]), `${contextName}: service category must match selected instance`);
    if (item.profile === "invalid") check(!text.includes(builtin), `${contextName}: invalid selection must not fall back to built-in address`);
  }
  async function assertNoCredentialEcho() {
    const safe = await page.evaluate(sentinels => {
      const html = document.documentElement.innerHTML;
      return sentinels.every(sentinel => !html.includes(sentinel) && [...document.querySelectorAll("input")].every(input => !input.value.includes(sentinel)));
    }, credentialSentinels);
    check(safe, "AC3: credential-bearing invalid URLs must never be echoed into DOM or input values");
  }
  async function verifyDialog(open) {
    await open();
    const dialog = page.locator(".server-dialog");
    await dialog.waitFor();
    check(await dialog.locator('input[type="url"]').inputValue() === item.address, "dialog: initial field must match the active validated instance");
    check((await dialog.locator(".service-profile-summary").innerText()).includes(labels[item.profile]), "dialog: initial service category must match the active instance");
    await assertNoCredentialEcho();
    await dialog.getByRole("button", { name: "关闭弹窗", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await open();
    await dialog.locator('input[type="url"]').fill(replacement);
    check((await dialog.locator(".service-profile-summary").innerText()).includes(labels.public), "dialog: editing must reclassify the draft");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await open();
    check(await dialog.locator('input[type="url"]').inputValue() === item.address, "dialog: cancelling a draft must restore the selected instance on reopen");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }

  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(".mobile-server-link").waitFor();
    await page.getByText("自由浏览", { exact: true }).waitFor({ state: "attached" });
    if (item.signedIn) {
      await page.locator(".nav-login").click();
      const login = page.locator(".login-dialog");
      await login.locator('input[name="login"]').fill("synthetic-ui-user");
      await login.locator('input[name="password"]').fill("synthetic-ui-password");
      await login.getByRole("button", { name: "登录", exact: true }).click();
      await page.locator(".device-workspace").waitFor();
      await page.waitForLoadState("networkidle");
    }
    if (Object.hasOwn(item, "mutate")) await page.evaluate(value => localStorage.setItem("remoteassist.serverURL", value), item.mutate);
    const before = await page.evaluate(() => {
      globalThis.__serviceUrlAudit.mutations = [];
      globalThis.__serviceUrlStorageBefore = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
      return globalThis.__serviceUrlAudit.documentId;
    });
    const navigationBefore = navigations;
    const requestCountBefore = requests.length;

    if (!item.signedIn) {
      const entry = page.locator(".mobile-server-link");
      assertAddress(await entry.innerText(), "mobile home");
      await assertNoCredentialEcho();
      await verifyDialog(() => entry.click());
      await page.getByRole("navigation", { name: "主要导航" }).getByRole("button", { name: "会话记录", exact: true }).click();
      await page.locator(".mobile-guest-page").waitFor();
      assertAddress(await entry.innerText(), "mobile guest");
      await assertNoCredentialEcho();
      await verifyDialog(() => entry.click());
    }
    await page.getByRole("navigation", { name: "主要导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "连接服务" }).click();
    assertAddress(await page.locator(".settings-service-copy").innerText(), "settings");
    await assertNoCredentialEcho();
    const change = page.getByRole("button", { name: "修改服务地址", exact: true });
    await verifyDialog(() => change.click());

    if (item.name === "built-in HTTPS") {
      await change.click();
      const dialog = page.locator(".server-dialog");
      await dialog.locator('input[type="url"]').fill("http://insecure.example.invalid");
      await dialog.getByRole("button", { name: "保存并重新载入", exact: true }).click();
      await dialog.locator(".field-error").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
    }
    const audit = await page.evaluate(() => ({
      mutationCount: globalThis.__serviceUrlAudit.mutations.length,
      sameDocument: globalThis.__serviceUrlAudit.documentId,
      unchangedStorage: globalThis.__serviceUrlStorageBefore === JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])
    }));
    check(audit.mutationCount === 0, "AC4: view/edit/cancel must not write or delete browser storage");
    check(audit.unchangedStorage, "AC4: view/edit/cancel must preserve stored state");
    check(audit.sameDocument === before && navigations === navigationBefore, "AC4: view/edit/cancel must not reload or navigate the document");
    await assertNoCredentialEcho();
    check(pageErrors.length === 0, "UI interactions must not raise an application exception");
    check(unexpectedRequests === 0, "UI check must not attempt an unexpected service request");
    check(requests.slice(requestCountBefore).every(request => request.path !== "/api/v1/auth/logout"), "AC4: view/edit/cancel must not log out");
    if (item.signedIn) check(await page.locator(".user-chip").count() === 1, "AC4: cancelling must preserve the signed-in UI");
    else check(requests.length === 0, "guest display interactions must not contact any service");
    console.log(`PASS ${item.name}; address/category, dialog cancellation, storage, navigation, credential redaction`);
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL || "chrome" });
  console.log(`Runtime: Node ${process.version}; Chromium ${await browser.version()}; forced production build; all service traffic intercepted.`);
  for (const variant of variants) await startVariant(variant);
  for (const item of cases) {
    try {
      await runCase(item);
      passed++;
    } catch (error) {
      failures.push({ name: item.name, message: error instanceof Error ? error.message : "unknown validation error" });
      console.error(`FAIL ${item.name}: ${error instanceof Error ? error.message : "unknown validation error"}`);
    }
  }
  console.log(`Effective service URL UI: ${passed}/${cases.length} scenarios passed; ${failures.length} failed.`);
  if (failures.length) process.exitCode = 1;
} finally {
  const cleanupResults = await Promise.allSettled([
    Promise.resolve().then(() => browser?.close()),
    ...servers.map(server => new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve())))
  ]);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  const resolved = path.resolve(scratch);
  try {
    if (!resolved.startsWith(path.resolve(localRoot) + path.sep) || !path.basename(resolved).startsWith("effective-service-url-")) throw new Error("Refusing to clean an unexpected temporary output path.");
    await rm(resolved, { recursive: true, force: true });
  } catch {
    cleanupResults.push({ status: "rejected" });
  }
  if (cleanupResults.some(result => result.status === "rejected")) {
    console.error("FAIL cleanup: one or more owned browser, preview or temporary output resources could not be closed or removed.");
    process.exitCode = 1;
  }
}
