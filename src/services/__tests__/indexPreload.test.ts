import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const html = readFileSync(
  fileURLToPath(new URL("../../../index.html", import.meta.url)),
  "utf8",
);
const match = html.match(/<script data-luminaplus-home-preload>([\s\S]*?)<\/script>/);
if (!match) throw new Error("Missing homepage preload script in index.html");
const preloadScript = match[1]!;

function runPreloadScript(options: {
  pathname?: string;
  search?: string;
  fetch: typeof fetch;
}) {
  const store: Record<string, unknown> = {};
  const window = {
    location: {
      pathname: options.pathname ?? "/",
      search: options.search ?? "",
    },
    __LUMINAPLUS_PRELOAD__: store,
    setTimeout: (callback: () => void, ms?: number) => globalThis.setTimeout(callback, ms),
    clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => globalThis.clearTimeout(id),
  };
  runInNewContext(preloadScript, {
    window,
    fetch: options.fetch,
    AbortController,
    URLSearchParams,
  });
  return { store, window };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("index.html homepage preload script", () => {
  it("preloads the homepage APIs into window promises", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(input).toEqual(expect.any(String));
      expect(init?.credentials).toBe("include");
      expect(init?.headers).toEqual({ Accept: "application/json" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ path: String(input) }));
    });
    const { store } = runPreloadScript({ fetch: fetchMock as typeof fetch });

    const paths = ["/api/me", "/api/themes/LuminaPlus/config", "/api/nodes"];
    expect(fetchMock.mock.calls.map(([path]) => path).sort()).toEqual([...paths].sort());
    expect(Object.keys(store).sort()).toEqual([...paths].sort());
    for (const promise of Object.values(store)) {
      expect(typeof (promise as PromiseLike<unknown>).then).toBe("function");
    }
    const payloads = await Promise.all(
      Object.values(store).map(async (promise) => (await (promise as Promise<Response>)).json()),
    );
    expect(payloads).toHaveLength(3);
  });

  it.each([
    { label: "instance page", pathname: "/instance/1", search: "" },
    { label: "not found page", pathname: "/404", search: "" },
    { label: "theme manage view", pathname: "/", search: "?view=theme-manage" },
  ])("does not preload on non-homepage routes ($label)", ({ pathname, search }) => {
    const fetchMock = vi.fn();
    const { store } = runPreloadScript({ pathname, search, fetch: fetchMock as typeof fetch });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it("aborts every preloaded fetch after the timeout", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => {});
    });
    runPreloadScript({ fetch: fetchMock as typeof fetch });

    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
