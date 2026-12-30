import { createHmac, webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_JS } from "../../src/signup/client.js";

const NONCE = "n".repeat(32);
const CHALLENGE = "c".repeat(43);
const DESKTOP_HASH = `#desktop=${NONCE}.${CHALLENGE}`;
const SILENT_URL =
  "https://acme.open-artifacts.app/auth/login/google?silent=ticket&next=%2F";

class FakeNode {
  parentNode: FakeElement | null = null;
  textContent = "";
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  className = "";
  hidden = false;
  children: FakeNode[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  get id() {
    return this.attrs.get("id") ?? "";
  }

  set id(v: string) {
    this.attrs.set("id", v);
  }

  get href() {
    return this.attrs.get("href") ?? "";
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }

  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click() {
    const ev = { currentTarget: this, preventDefault() {} };
    for (const fn of this.listeners.get("click") ?? []) fn(ev);
  }

  appendChild(child: FakeNode) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }

  cloneNode(): FakeElement {
    const copy = new FakeElement(this.tagName);
    copy.className = this.className;
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    return copy;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    if (target === this) return true;
    for (const c of this.children) {
      if (c === target) return true;
      if (c instanceof FakeElement && c.contains(target)) return true;
    }
    return false;
  }

  findAll(pred: (el: FakeElement) => boolean, out: FakeElement[] = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) {
      if (c instanceof FakeElement) c.findAll(pred, out);
    }
    return out;
  }

  text(): string {
    return this.children
      .map((c) => (c instanceof FakeElement ? c.text() : c.textContent))
      .join("");
  }
}

class FakeStorage {
  private map = new Map<string, string>();
  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) this.map.set(k, v);
    }
  }
  getItem(k: string) {
    return this.map.has(k) ? (this.map.get(k) ?? null) : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

type OpenHandler = () => { status: number; body: unknown } | "reject";

function mountClient(opts: {
  hash?: string;
  historyState?: unknown;
  storage?: FakeStorage;
  signupStage: () => { stage: string; slug: string; host: string };
  openHandler: OpenHandler;
}) {
  const storage = opts.storage ?? new FakeStorage();
  const body = new FakeElement("body");
  const splitShell = new FakeElement("div");
  splitShell.id = "split-shell";
  const app = new FakeElement("div");
  app.id = "app";
  splitShell.appendChild(app);
  body.appendChild(splitShell);

  const iconTemplate = {
    content: { firstElementChild: new FakeElement("svg") },
  };

  const doc = {
    body,
    hidden: false,
    head: new FakeElement("head"),
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
    getElementById: (id: string) => {
      if (id === "app") return app;
      if (id === "split-shell") return splitShell;
      if (id.startsWith("i-")) return iconTemplate;
      return null;
    },
    querySelector: () => null,
    addEventListener: () => {},
  };

  const assigned: string[] = [];
  let openCalls = 0;
  let historyState: unknown = opts.historyState ?? null;

  const location = {
    pathname: "/",
    search: "",
    hash: opts.hash ?? "",
    assign: (url: string) => {
      assigned.push(url);
    },
  };

  const history = {
    get state() {
      return historyState;
    },
    replaceState(nextState: unknown, _title: string, _url?: string) {
      historyState = nextState;
      location.hash = "";
    },
  };

  const fetchMock = async (input: string | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input.toString();
    const jsonRes = (data: unknown, status = 200) => ({
      status,
      json: async () => data,
      text: async () => JSON.stringify(data),
    });

    if (path === "/api/v1/config") {
      return jsonRes({
        open: true,
        appDomain: "open-artifacts.app",
        turnstileSiteKey: "1x00000000000000000000AA",
        billing: true,
      });
    }
    if (path === "/api/v1/me") {
      return jsonRes({
        principal: "user",
        email: "ada@acme.com",
        csrf: "csrf-tok",
      });
    }
    if (path === "/api/v1/signup") {
      return jsonRes(opts.signupStage());
    }
    if (path === "/auth/open" && init?.method === "POST") {
      openCalls++;
      const res = opts.openHandler();
      if (res === "reject") throw new Error("network failure");
      return jsonRes(res.body, res.status);
    }
    return jsonRes({ error: { code: "not_found" } }, 404);
  };

  const win: Record<string, unknown> = {
    document: doc,
    location,
    history,
    sessionStorage: storage,
    addEventListener: () => {},
    fetch: fetchMock,
    crypto: webcrypto,
  };

  const runner = new Function(
    "window",
    "document",
    "sessionStorage",
    "fetch",
    "crypto",
    CLIENT_JS,
  );
  runner(win, doc, storage, fetchMock, webcrypto);

  return {
    app,
    storage,
    assigned,
    get openCalls() {
      return openCalls;
    },
    get historyState() {
      return historyState;
    },
    heading() {
      return app.findAll((el) => el.tagName === "H1")[0]?.text() ?? "";
    },
    buttons() {
      return app.findAll((el) => el.tagName === "BUTTON");
    },
    links() {
      return app.findAll((el) => el.tagName === "A");
    },
  };
}

describe("signup Desktop ready auto-handoff (open-artifacts#6091)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("auto-invokes openDesktop once when signup transitions to ready and preserves all controls and PKCE state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    let stage = "creating";

    const view = mountClient({
      hash: DESKTOP_HASH,
      signupStage: () => ({
        stage,
        slug: "acme",
        host: "acme.open-artifacts.app",
      }),
      openHandler: () => ({
        status: 200,
        body: { url: SILENT_URL, silent: true },
      }),
    });

    await vi.waitFor(() => {
      expect(view.heading()).toBe("Creating your workspace");
    });
    expect(view.openCalls).toBe(0);
    expect(view.assigned).toEqual([]);
    expect(view.storage.getItem("oa-signup-desktop-opened:acme")).toBeNull();

    stage = "ready";
    await vi.advanceTimersByTimeAsync(5000);

    await vi.waitFor(() => {
      expect(view.assigned).toHaveLength(1);
    });
    expect(view.openCalls).toBe(1);
    expect(view.heading()).toBe("Your workspace is ready");
    expect(view.buttons().map((b) => b.text())).toEqual([
      "Open in Open Artifacts Desktop",
      "Didn\u2019t open?",
    ]);
    expect(view.links().map((a) => a.text())).toEqual(["Continue in browser"]);
    expect(view.storage.getItem("oa-signup-desktop-opened:acme")).toBe("1");

    const nav = new URL(view.assigned[0] ?? "");
    expect(nav.origin).toBe("https://acme.open-artifacts.app");
    expect(nav.pathname).toBe("/auth/login/google");
    expect(nav.searchParams.get("silent")).toBe("ticket");
    const next = new URL(nav.searchParams.get("next") ?? "", nav.origin);
    expect(next.pathname).toBe("/auth/desktop/authorize");
    const mac = createHmac("sha256", NONCE).update("acme").digest("base64url");
    expect(Object.fromEntries(next.searchParams)).toEqual({
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: CHALLENGE,
      state: `${mac}.acme`,
      redirect_uri: "open-artifacts://auth/callback",
    });
    expect(nav.href).not.toContain(NONCE);
  });

  it("sessionStorage guard prevents reload and failure loops while manual retry still works", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    const storage = new FakeStorage();
    let shouldFail = true;

    const first = mountClient({
      hash: DESKTOP_HASH,
      storage,
      signupStage: () => ({
        stage: "ready",
        slug: "acme",
        host: "acme.open-artifacts.app",
      }),
      openHandler: () =>
        shouldFail
          ? { status: 200, body: { url: SILENT_URL, silent: false } }
          : { status: 200, body: { url: SILENT_URL, silent: true } },
    });

    await vi.waitFor(() => {
      expect(first.heading()).toBe("Didn\u2019t open?");
    });
    expect(first.openCalls).toBe(1);
    expect(first.assigned).toEqual([]);
    expect(storage.getItem("oa-signup-desktop-opened:acme")).toBe("1");

    // Manual retry on viewDesktop(true) succeeds once /auth/open recovers.
    shouldFail = false;
    const retryBtn = first
      .buttons()
      .find((b) => b.text() === "Open in Open Artifacts Desktop");
    expect(retryBtn).toBeDefined();
    retryBtn?.click();

    await vi.waitFor(() => {
      expect(first.assigned).toHaveLength(1);
    });
    expect(first.openCalls).toBe(2);

    // Reloading in the same tab session does not auto-invoke again.
    const reloaded = mountClient({
      historyState: first.historyState,
      storage,
      signupStage: () => ({
        stage: "ready",
        slug: "acme",
        host: "acme.open-artifacts.app",
      }),
      openHandler: () => ({
        status: 200,
        body: { url: SILENT_URL, silent: true },
      }),
    });

    await vi.waitFor(() => {
      expect(reloaded.heading()).toBe("Your workspace is ready");
    });
    expect(reloaded.openCalls).toBe(0);
    expect(reloaded.assigned).toEqual([]);
    expect(reloaded.buttons().map((b) => b.text())).toEqual([
      "Open in Open Artifacts Desktop",
      "Didn\u2019t open?",
    ]);

    // Manual click after reload still retries handoff.
    reloaded.buttons()[0]?.click();
    await vi.waitFor(() => {
      expect(reloaded.assigned).toHaveLength(1);
    });
    expect(reloaded.openCalls).toBe(1);
  });

  it("network failure falls back cleanly to viewDesktop(true) without looping", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    const storage = new FakeStorage();

    const view = mountClient({
      hash: DESKTOP_HASH,
      storage,
      signupStage: () => ({
        stage: "ready",
        slug: "acme",
        host: "acme.open-artifacts.app",
      }),
      openHandler: () => "reject",
    });

    await vi.waitFor(() => {
      expect(view.heading()).toBe("Didn\u2019t open?");
    });
    expect(view.openCalls).toBe(1);
    expect(view.assigned).toEqual([]);
    expect(storage.getItem("oa-signup-desktop-opened:acme")).toBe("1");
  });

  it("expired Desktop launch does not auto-invoke openDesktop", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-12-30T12:00:00Z").getTime();
    vi.setSystemTime(now);
    const storage = new FakeStorage();

    const view = mountClient({
      historyState: {
        desktop: { hash: DESKTOP_HASH, start: now - 30 * 60_000 },
      },
      storage,
      signupStage: () => ({
        stage: "ready",
        slug: "acme",
        host: "acme.open-artifacts.app",
      }),
      openHandler: () => ({
        status: 200,
        body: { url: SILENT_URL, silent: true },
      }),
    });

    await vi.waitFor(() => {
      expect(view.heading()).toBe("This link has expired");
    });
    expect(view.openCalls).toBe(0);
    expect(view.assigned).toEqual([]);
    expect(storage.getItem("oa-signup-desktop-opened:acme")).toBeNull();
    expect(view.buttons()).toEqual([]);
    expect(view.links().map((a) => a.text())).toEqual(["Continue in browser"]);
  });
});
