import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import {
  consumeGuestServiceContinuationDetails,
  rememberGuestServiceContinuation,
  type GuestHealthCheckContinuation,
  type GuestServiceContinuationStorage,
} from "./guestServiceContinuation.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
type Slot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const bridgeKey = Symbol.for("remoteassist.guestHealthSwitchReload.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const storageValues = new Map<string, string>();
const storage: GuestServiceContinuationStorage = {
  getItem: key => storageValues.get(key) ?? null,
  setItem: (key, value) => { storageValues.set(key, value); },
  removeItem: key => { storageValues.delete(key); },
};
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { localStorage: storage, setTimeout, clearTimeout },
});

const virtualModules = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.guestHealthSwitchReload.test")].current;
    export const useEffect = effect => current().useEffect(effect);
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);`],
  ["react/jsx-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("guest-health-switch-reload.fragment");
    export const jsx = element; export const jsxs = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("guest-health-switch-reload.fragment");
    export const jsxDEV = element;`],
  ["./platform", "export const androidClient = false; export const developmentBuild = false; export const lanTestBuild = false;"],
  ["./mobileInput", `export const normalizeServerAddress = value => { const url = new URL(value.trim()); if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("invalid"); return url.origin; };
    export const isSameServerAddress = (candidate, current) => { try { return normalizeServerAddress(candidate) === normalizeServerAddress(current); } catch { return false; } };`],
  ["./serviceProfile", `export const classifyServiceAddress = value => { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/" ? "self-hosted" : "invalid"; } catch { return "invalid"; } };
    export const readServiceAddress = signaling => ({ address: signaling.serviceURL(), profile: classifyServiceAddress(signaling.serviceURL()) });
    export const serviceProfileDescription = () => "test"; export const serviceProfileLabel = () => "HTTPS service";`],
  ["./serviceHealthCheckMessage", `export const serviceHealthCheckMessage = () => "health check failed"; export const serviceHealthCheckSuccessMessage = () => "健康检查通过。此检查不验证账号登录或远程桌面连接。";`],
  ["./serviceHealthCheckStatus", `export const SERVICE_HEALTH_RESULT_TTL_MS = 30000;
    export const isServiceHealthCheckFresh = (result, address, now = Date.now()) => !!result && result.address === address && Number.isFinite(result.checkedAt) && now >= result.checkedAt && now - result.checkedAt <= 30000;`],
  ["./guestServiceHealth", `export const checkGuestServiceHealth = async () => ({ kind: "healthy" });`],
  ["./serverAddressStorage", `export const readSavedServerAddresses = () => []; export const removeSavedServerAddress = () => {}; export const setSavedServerAddressName = () => {};`],
  ["./forms", `export const FloatingField = props => ({ type: "input", props });`],
  ["./workspaceChrome", `export const ModalFrame = ({ children, title }) => ({ type: "section", props: { title, children } });`],
  ["./ui", `export const Icon = () => null;`],
]);

let server: ViteDevServer;
let ServerDialog: (props: Record<string, unknown>) => ElementNode;

before(async () => {
  server = await createServer({
    configFile: false,
    appType: "custom",
    logLevel: "error",
    ssr: { noExternal: true },
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [{
      name: "guest-health-switch-reload-test-stubs",
      enforce: "pre",
      resolveId(source, importer) {
        if (source.startsWith("react")) return `\0guest-health-switch-reload:${source}`;
        if (virtualModules.has(source) && importer?.endsWith("/src/MobileHome.tsx")) return `\0guest-health-switch-reload:${source}`;
        return null;
      },
      load(id) {
        if (!id.startsWith("\0guest-health-switch-reload:")) return null;
        return virtualModules.get(id.slice("\0guest-health-switch-reload:".length)) ?? null;
      },
    }],
  });
  ({ ServerDialog } = await server.ssrLoadModule("/src/MobileHome.tsx"));
});

after(async () => {
  await server?.close();
  storageValues.clear();
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
});

function createHarness(onSave: (url: string) => Promise<void>) {
  const slots: Slot[] = [];
  let cursor = 0;
  let healthChecks = 0;
  let closeCalls = 0;
  const healthSuccesses: GuestHealthCheckContinuation[] = [];
  const props = {
    signaling: {
      serviceURL: () => "https://old.example.test",
      async testServerHealth() { healthChecks++; return 18; },
    },
    onSave,
    onClose() { closeCalls++; },
    onHealthCheckSuccess(result: GuestHealthCheckContinuation) { healthSuccesses.push(result); },
  };
  const harness = {
    get healthChecks() { return healthChecks; },
    get closeCalls() { return closeCalls; },
    healthSuccesses,
    props,
    useEffect(_effect: () => unknown) { cursor++; },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? (value as () => unknown)() : value };
      return [slots[index]!.value, (next: unknown) => {
        slots[index]!.value = typeof next === "function" ? (next as (previous: unknown) => unknown)(slots[index]!.value) : next;
      }];
    },
    render() {
      cursor = 0;
      bridge.current = harness;
      return ServerDialog(props);
    },
  };
  return harness;
}

function elements(node: unknown): ElementNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ElementNode;
  if (typeof element.type === "function") return [element, ...elements((element.type as (props: Record<string, any>) => unknown)(element.props))];
  return [element, ...elements(element.props.children)];
}

function text(node: unknown): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return text((node as ElementNode).props.children);
}

async function testCandidateService(harness: Harness): Promise<void> {
  let tree = harness.render();
  const addressField = elements(tree).find(element => element.type === "input" && element.props.label === "服务地址");
  assert.ok(addressField, "ServerDialog exposes the candidate address field");
  addressField.props.onChange({ target: { value: "https://new.example.test/" } });
  tree = harness.render();
  const check = elements(tree).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(check, "candidate health check is explicitly available");
  check.props.onClick();
  await Promise.resolve();
  await Promise.resolve();
}

test("healthy candidate check survives service save and reload as one matching guest confirmation", async () => {
  storageValues.clear();
  const newService = "https://new.example.test";
  let savedAddress = "";
  const harness = createHarness(async address => {
    savedAddress = address;
    assert.equal(rememberGuestServiceContinuation("Remote Assist", address, () => storage, "guest_service_settings", harness.healthSuccesses[0]), true);
  });
  await testCandidateService(harness);

  assert.equal(harness.healthChecks, 1);
  assert.equal(harness.healthSuccesses.length, 1);
  assert.equal(harness.healthSuccesses[0]!.address, newService);
  assert.equal(harness.healthSuccesses[0]!.elapsedMs, 18);
  assert.ok(harness.healthSuccesses[0]!.checkedAt > 0);

  const save = elements(harness.render()).find(element => element.type === "button" && element.props.type === "submit");
  assert.ok(save);
  assert.equal(save.props.disabled, false, "a fresh successful check enables address switching");
  assert.equal(storageValues.has("remoteassist.guestServiceContinuation"), false, "the continuation is not written before save");
  save.props.onClick?.();
  const form = elements(harness.render()).find(element => element.type === "form");
  assert.ok(form);
  form.props.onSubmit({ preventDefault() {} });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(savedAddress, newService);

  const reloaded = consumeGuestServiceContinuationDetails(savedAddress, () => storage);
  assert.deepEqual(reloaded, {
    view: "Remote Assist",
    reason: "guest_service_settings",
    healthCheck: harness.healthSuccesses[0],
  });
  assert.equal(consumeGuestServiceContinuationDetails(savedAddress, () => storage), null, "reload state is one-shot");

  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  assert.match(appSource, /guestContinuation\.view === "Remote Assist" && guestContinuation\.healthCheck/);
  assert.match(appSource, /rememberGuestServiceContinuation\(guestContinuationView, url, undefined, guestContinuationReason, confirmedGuestHealth\)/);
  assert.match(appSource, /confirmedHealthResult=\{guestHealthConfirmation\}/);
});

test("reload does not restore a mismatched or expired guest health result", () => {
  const address = "https://new.example.test";
  const fresh = Date.now();
  assert.equal(rememberGuestServiceContinuation("Remote Assist", address, () => storage, null, {
    address: "https://other.example.test", checkedAt: fresh, elapsedMs: 8,
  }), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails(address, () => storage), {
    view: "Remote Assist", reason: null,
  });

  assert.equal(rememberGuestServiceContinuation("Remote Assist", address, () => storage, null, {
    address, checkedAt: fresh - 31_000, elapsedMs: 8,
  }), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails(address, () => storage), {
    view: "Remote Assist", reason: null,
  });
});
