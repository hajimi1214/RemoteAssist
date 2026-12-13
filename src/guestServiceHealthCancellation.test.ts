import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type Request = { signal: AbortSignal; resolve: (value: number) => void; reject: (error: Error) => void };
const bridgeKey = Symbol.for("remoteassist.guestHealthCancellation.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const server = await createServer({
  configFile: false,
  plugins: [{
    name: "guest-health-cancellation-hooks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "react") return "\0guest-health-hooks";
      if (source === "react/jsx-runtime" || source === "react/jsx-dev-runtime") return "\0guest-health-jsx";
      if (["./ui", "./forms", "./workspaceChrome"].includes(source) && importer?.endsWith("/src/MobileHome.tsx")) return "\0guest-health-ui";
      return null;
    },
    load(id) {
      if (id === "\0guest-health-hooks") return `
        const current = () => globalThis[Symbol.for("remoteassist.guestHealthCancellation.test")].current;
        export const useState = value => current().useState(value);
        export const useRef = value => current().useRef(value);
        export const useEffect = effect => current().useEffect(effect);`;
      if (id === "\0guest-health-jsx") return `
        const element = (type, props) => ({ type, props: props ?? {} });
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;
        export const Fragment = Symbol.for("guest-health-test.fragment");`;
      if (id === "\0guest-health-ui") return "export const Icon = () => null; export const FloatingField = () => null; export const ModalFrame = () => null;";
      return null;
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null },
  ssr: { noExternal: true },
  logLevel: "error",
});
after(async () => {
  await server.close();
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
});
const { GuestServiceHealthCheck, GuestServiceHealthResultStatus } = await server.ssrLoadModule("/src/MobileHome.tsx");

function elements(tree: unknown): ElementNode[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== "object" || !("props" in tree)) return [];
  const node = tree as ElementNode;
  return [node, ...elements(node.props.children)];
}
function text(tree: unknown): string {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join("");
  return tree && typeof tree === "object" && "props" in tree ? text((tree as ElementNode).props.children) : "";
}
function button(tree: ElementNode, label: string) {
  return elements(tree).find(node => node.type === "button" && text(node) === label);
}
function createHarness() {
  const address = "https://guest.example.test";
  const slots: { value?: unknown; current?: unknown }[] = [];
  const requests: Request[] = [];
  let settingsOpens = 0;
  let cursor = 0;
  const pendingEffects: Array<() => unknown> = [];
  let confirmedResult: { address: string; elapsedMs?: number; checkedAt: number } | null = null;
  const signaling = {
    serviceURL: () => address,
    testServerHealth: (_url: string, signal: AbortSignal) => new Promise<number>((resolve, reject) => {
      requests.push({ signal, resolve, reject });
    }),
  };
  const harness = {
    requests,
    get settingsOpens() { return settingsOpens; },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value };
      return [slots[index].value, (next: unknown) => { slots[index].value = next; }];
    },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useEffect(effect: () => unknown) { cursor++; pendingEffects.push(effect); },
    render(): ElementNode {
      cursor = 0;
      pendingEffects.length = 0;
      bridge.current = harness;
      return GuestServiceHealthCheck({ address, signaling: {
        ...signaling,
      }, confirmedResult, onOpenServiceSettings: () => { settingsOpens++; } });
    },
    confirmCurrentService(result: { address: string; elapsedMs?: number; checkedAt: number }) { confirmedResult = result; },
    setOldError() {
      slots[0] = { value: { address, value: { kind: "error", address, message: "当前服务暂时不可用，请检查服务地址后重试。" }, checkedAt: Date.now() } };
    },
    applyConfirmationEffect() { pendingEffects[1]?.(); },
    status(tree: ElementNode) {
      const node = elements(tree).find(item => item.type === GuestServiceHealthResultStatus);
      assert.ok(node);
      return text(GuestServiceHealthResultStatus(node.props));
    },
  };
  return harness;
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("a confirmed current-service health result replaces a stale guest error without another request", () => {
  const harness = createHarness();
  harness.setOldError();
  const stale = harness.render();
  assert.match(harness.status(stale), /当前服务暂时不可用/);
  assert.equal(harness.requests.length, 0);

  harness.confirmCurrentService({ address: "https://guest.example.test", elapsedMs: 12, checkedAt: Date.now() });
  harness.render();
  harness.applyConfirmationEffect();
  const refreshed = harness.render();

  assert.match(harness.status(refreshed), /健康检查通过/);
  assert.doesNotMatch(harness.status(refreshed), /当前服务暂时不可用/);
  assert.equal(harness.requests.length, 0, "returning the already-tested result does not issue another health request");
});

test("an anonymous health error opens existing service settings without retrying or logging in", async () => {
  const harness = createHarness();
  button(harness.render(), "检查当前服务")!.props.onClick();
  harness.requests[0]!.reject(new Error("synthetic-health-error"));
  await flush();
  const failed = harness.render();
  button(failed, "检查服务设置")!.props.onClick();
  assert.equal(harness.settingsOpens, 1);
  assert.equal(harness.requests.length, 1);
  assert.doesNotMatch(harness.status(failed), /synthetic-health-error/);
});

for (const lateOutcome of ["success", "failure"] as const) {
  test(`guest health cancellation permits retry and ignores late ${lateOutcome}`, async () => {
    const harness = createHarness();
    assert.equal(button(harness.render(), "取消检查"), undefined);
    button(harness.render(), "检查当前服务")!.props.onClick();
    assert.equal(harness.requests.length, 1);
    assert.equal(button(harness.render(), "正在检查当前服务…")!.props.disabled, true);
    button(harness.render(), "取消检查")!.props.onClick();
    assert.equal(harness.requests[0]!.signal.aborted, true);
    const cancelled = harness.render();
    assert.equal(button(cancelled, "取消检查"), undefined);
    assert.equal(button(cancelled, "检查当前服务")!.props.disabled, false);
    assert.equal(harness.status(cancelled), "检查已取消，可以重新检查当前服务。");

    button(cancelled, "检查当前服务")!.props.onClick();
    assert.equal(harness.requests.length, 2);
    const [previous, current] = harness.requests;
    if (lateOutcome === "success") previous!.resolve(1);
    else previous!.reject(new Error("invalid-late-fixture-failure"));
    await flush();
    assert.equal(current!.signal.aborted, false);
    assert.equal(button(harness.render(), "正在检查当前服务…")!.props.disabled, true);
    assert.match(harness.status(harness.render()), /正在匿名检查/);

    current!.resolve(35);
    await flush();
    const complete = harness.render();
    assert.equal(button(complete, "取消检查"), undefined);
    assert.equal(button(complete, "检查当前服务")!.props.disabled, false);
    assert.match(harness.status(complete), /35/);
    assert.doesNotMatch(harness.status(complete), /取消|invalid-late/);
  });
}

for (const lateOutcome of ["success", "failure"] as const) {
  test(`a fresh service-settings confirmation aborts an in-flight check and ignores its late ${lateOutcome}`, async () => {
    const harness = createHarness();
    button(harness.render(), "检查当前服务")!.props.onClick();
    assert.equal(harness.requests.length, 1);
    const previous = harness.requests[0]!;
    assert.equal(previous.signal.aborted, false);

    harness.confirmCurrentService({ address: "https://guest.example.test", elapsedMs: 18, checkedAt: Date.now() });
    harness.render();
    harness.applyConfirmationEffect();
    assert.equal(previous.signal.aborted, true, "a matching fresh confirmation supersedes the page check");

    if (lateOutcome === "success") previous.resolve(999);
    else previous.reject(new Error("late-page-check-failure"));
    await flush();

    const confirmed = harness.render();
    assert.match(harness.status(confirmed), /健康检查通过/);
    assert.match(harness.status(confirmed), /18/);
    assert.doesNotMatch(harness.status(confirmed), /999|late-page-check-failure|暂时不可用/);
  });
}

for (const confirmation of [
  { address: "https://guest.example.test", checkedAt: Date.now() - 30_001 },
  { address: "https://other.example.test", checkedAt: Date.now() },
]) {
  test(`a stale or mismatched settings confirmation does not cancel the in-flight page check (${confirmation.address})`, () => {
    const harness = createHarness();
    button(harness.render(), "检查当前服务")!.props.onClick();
    assert.equal(harness.requests.length, 1);
    const current = harness.requests[0]!;

    harness.confirmCurrentService({ ...confirmation, elapsedMs: 4 });
    harness.render();
    harness.applyConfirmationEffect();

    const pending = harness.render();
    assert.equal(button(pending, "正在检查当前服务…")?.props.disabled, true);
    assert.ok(button(pending, "取消检查"), "the original cancellation action remains available");
    assert.match(harness.status(pending), /正在匿名检查/);
    assert.equal(current.signal.aborted, false);
    current.resolve(22);
    return flush().then(() => {
      assert.equal(current.signal.aborted, false);
      assert.match(harness.status(harness.render()), /健康检查通过/);
      assert.match(harness.status(harness.render()), /22/);
    });
  });
}
