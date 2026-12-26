// Exercises PICKER_SCRIPT directly in node:vm against a lightweight DOM stub
// covering checkbox/default promotion, zero-selection gating, and pointer vs.
// keyboard focus handling on `.def-radio` (cloud #1110).

import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { PICKER_SCRIPT, renderPicker } from "../../src/consent.js";

type Listener = (event: Record<string, unknown>) => void;

class ClassList {
  private set: Set<string>;
  constructor(initial: string[]) {
    this.set = new Set(initial);
  }
  contains(cls: string): boolean {
    return this.set.has(cls);
  }
  toggle(cls: string, force?: boolean): boolean {
    const on = force === undefined ? !this.set.has(cls) : Boolean(force);
    if (on) this.set.add(cls);
    else this.set.delete(cls);
    return on;
  }
}

class FakeTarget {
  private listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

class FakeElement extends FakeTarget {
  nodeType = 1;
  classList: ClassList;
  parentElement: FakeElement | null = null;
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  blurCount = 0;
  private attrs = new Map<string, string>();
  private children = new Map<string, FakeElement>();

  constructor(classes: string[] = []) {
    super();
    this.classList = new ClassList(classes);
  }
  setChild(selector: string, el: FakeElement): void {
    if (!el.parentElement) el.parentElement = this;
    this.children.set(selector, el);
  }
  querySelector(selector: string): FakeElement | null {
    return this.children.get(selector) ?? null;
  }
  closest(selector: string): FakeElement | null {
    const cls = selector.startsWith(".") ? selector.slice(1) : selector;
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.classList.contains(cls)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  blur(): void {
    this.blurCount++;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
}

function mountPicker(count = 4) {
  const form = new FakeElement(["consent-card"]);
  const ok = new FakeElement(["btn", "primary"]);
  const lbl = new FakeElement();
  const none = new FakeElement();
  none.hidden = true;
  const hint = new FakeElement();

  const rows = Array.from({ length: count }, (_, i) => {
    const row = new FakeElement(["ws-row", "checked"]);
    const check = new FakeElement(["ws-check"]);
    check.checked = true;
    const defBtn = new FakeElement(["def-btn"]);
    defBtn.parentElement = row;
    const radio = new FakeElement(["def-radio"]);
    radio.checked = i === 0;
    radio.parentElement = defBtn;
    row.setChild(".ws-check", check);
    row.setChild(".def-radio", radio);
    return { row, check, defBtn, radio };
  });

  const selectors: Record<string, FakeElement> = {
    "[data-approve]": ok,
    "[data-approve-lbl]": lbl,
    "[data-none]": none,
    "[data-hint]": hint,
  };
  const formWithQueries = Object.assign(form, {
    querySelector: (s: string) => selectors[s] ?? null,
    querySelectorAll: (s: string) =>
      s === ".ws-row[data-ws]" ? rows.map((r) => r.row) : [],
  });

  const doc = Object.assign(new FakeTarget(), {
    getElementById: (id: string) =>
      id === "picker-form" ? formWithQueries : null,
  });
  const win = new FakeTarget();

  vm.runInNewContext(PICKER_SCRIPT, {
    document: doc,
    addEventListener: win.addEventListener.bind(win),
  });

  const selectRadio = (idx: number) => {
    for (const [i, r] of rows.entries()) r.radio.checked = i === idx;
    formWithQueries.dispatch("change");
  };

  return { form: formWithQueries, doc, ok, lbl, none, hint, rows, selectRadio };
}

describe("renderPicker SSR markup (#1110)", () => {
  const base = {
    gatewayHost: "mcp.example.test",
    client: { name: "Claude", redirectHost: "claude.ai" },
    hidden: { client_id: "c1" },
    csrf: "csrf-1",
    email: "ada@example.com",
    signupUrl: "https://signup.example.test/",
  };

  it("keeps is-default on single-workspace rows and omits it on multi-workspace rows", () => {
    const single = renderPicker({
      ...base,
      workspaces: [{ id: "hosted:1", name: "canary", host: "canary.test" }],
    });
    expect(single).toContain('<div class="ws-row is-default single">');

    const multi = renderPicker({
      ...base,
      workspaces: [
        { id: "hosted:1", name: "canary", host: "canary.test" },
        { id: "hosted:2", name: "m2-walk", host: "m2-walk.test" },
      ],
    });
    expect(multi).not.toContain("ws-row checked is-default");
    expect(multi.match(/<div class="ws-row checked" data-ws>/g)).toHaveLength(
      2,
    );
    expect(multi).toContain(
      'class="def-radio" name="default" value="hosted:1" checked',
    );
    expect(multi).toContain(
      'class="def-radio" name="default" value="hosted:2" aria-label=',
    );
  });
});

describe("PICKER_SCRIPT interactions (#1110)", () => {
  it("blurs .def-radio after a pointer click on the pill or its label border, while keeping keyboard focus intact", () => {
    const { form, doc, rows, selectRadio } = mountPicker(4);

    // Direct pointer click on m2-walk's .def-radio (inset: 0 inside .def-btn).
    form.dispatch("pointerdown", { target: rows[2].radio });
    selectRadio(2);
    form.dispatch("click", { target: rows[2].radio });
    expect(rows[2].radio.checked).toBe(true);
    expect(rows[0].radio.checked).toBe(false);
    expect(rows[2].radio.blurCount).toBe(1);

    // Pointer click on <label class="def-btn"> border forwards click to .def-radio.
    form.dispatch("pointerdown", { target: rows[1].defBtn });
    form.dispatch("click", { target: rows[1].defBtn });
    selectRadio(1);
    form.dispatch("click", { target: rows[1].radio });
    expect(rows[1].radio.checked).toBe(true);
    expect(rows[1].radio.blurCount).toBe(1);

    // Keyboard navigation (Tab / Arrow keys) must NOT blur .def-radio.
    doc.dispatch("keydown");
    selectRadio(3);
    form.dispatch("click", { target: rows[3].radio });
    expect(rows[3].radio.checked).toBe(true);
    expect(rows[3].radio.blurCount).toBe(0);
  });

  it("promotes the next checked row when the default is unchecked and disables Approve at zero", () => {
    const { form, ok, lbl, none, hint, rows, selectRadio } = mountPicker(3);
    expect(lbl.textContent).toBe("Approve 3 workspaces");
    expect(ok.disabled).toBe(false);

    // Make row 1 default, then uncheck it -> row 0 is promoted.
    selectRadio(1);
    rows[1].check.checked = false;
    form.dispatch("change");
    expect(rows[1].row.classList.contains("checked")).toBe(false);
    expect(rows[1].radio.disabled).toBe(true);
    expect(rows[1].radio.checked).toBe(false);
    expect(rows[0].radio.checked).toBe(true);
    expect(lbl.textContent).toBe("Approve 2 workspaces");

    // Uncheck remaining rows -> zero default, Approve disabled, alert shown.
    rows[0].check.checked = false;
    rows[2].check.checked = false;
    form.dispatch("change");
    expect(rows.every((r) => !r.radio.checked)).toBe(true);
    expect(ok.disabled).toBe(true);
    expect(none.hidden).toBe(false);
    expect(hint.hidden).toBe(true);

    // Re-checking row 2 promotes it to default and re-enables Approve (singular).
    rows[2].check.checked = true;
    form.dispatch("change");
    expect(rows[2].radio.checked).toBe(true);
    expect(ok.disabled).toBe(false);
    expect(lbl.textContent).toBe("Approve");
    expect(none.hidden).toBe(true);
    expect(hint.hidden).toBe(false);
  });
});
