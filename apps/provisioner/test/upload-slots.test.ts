import { describe, expect, it } from "vitest";
import { UPLOAD_SLOTS, withUploadSlot } from "../src/upload-slots.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("withUploadSlot", () => {
  it("never holds more than UPLOAD_SLOTS, runs all, in arrival order", async () => {
    let inFlight = 0;
    let max = 0;
    const started: number[] = [];
    const gates = Array.from({ length: 10 }, deferred);
    const runs = gates.map((g, i) =>
      withUploadSlot(async () => {
        started.push(i);
        inFlight++;
        max = Math.max(max, inFlight);
        await g.promise;
        inFlight--;
        return i;
      }),
    );
    // The first holders have started; nobody else has.
    expect(started).toEqual(Array.from({ length: UPLOAD_SLOTS }, (_, i) => i));
    for (const g of gates) {
      g.resolve();
      await Promise.resolve();
    }
    expect(await Promise.all(runs)).toEqual(gates.map((_, i) => i));
    expect(started).toEqual(gates.map((_, i) => i));
    expect(max).toBe(UPLOAD_SLOTS);
    expect(inFlight).toBe(0);
  });

  it("a throwing fn frees its slot for the next waiter and its error propagates", async () => {
    const hold = Array.from({ length: UPLOAD_SLOTS }, deferred);
    const holders = hold.map((h) => withUploadSlot(() => h.promise));
    const boom = new Error("boom");
    let ran = false;
    const waiter = withUploadSlot(async () => {
      ran = true;
      return "ok";
    });
    expect(ran).toBe(false);
    const thrower = withUploadSlot(async () => {
      throw boom;
    });
    hold[0]?.resolve();
    await expect(waiter).resolves.toBe("ok");
    await expect(thrower).rejects.toBe(boom);
    // The slot the thrower held is free again.
    await expect(withUploadSlot(async () => "after")).resolves.toBe("after");
    for (const h of hold) h.resolve();
    await Promise.all(holders);
  });
});
