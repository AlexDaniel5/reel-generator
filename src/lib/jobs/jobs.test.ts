import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { removeStaleDownloads } from "./cleanup";
import { createLimiter } from "./limiter";

describe("createLimiter", () => {
  it("caps how many run at once, in order, and survives failures", async () => {
    const limit = createLimiter(2);
    let active = 0;
    let most = 0;
    const order: number[] = [];
    const results = await Promise.allSettled(
      Array.from({ length: 9 }, (_, i) =>
        limit(async () => {
          order.push(i);
          most = Math.max(most, ++active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
          if (i % 3 === 0) throw new Error("boom");
        }),
      ),
    );
    expect(most).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(3);
  });
});

describe("removeStaleDownloads", () => {
  it("removes only this app's own, long-abandoned download folders", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cleanup-test-"));
    const old = new Date(Date.now() - 7 * 3600_000);
    for (const [name, isOld] of [["reel-src-old", true], ["reel-src-live", false], ["family-photos", true]] as const) {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, "f"), "x");
      if (isOld) utimesSync(path.join(dir, name), old, old);
    }
    expect(await removeStaleDownloads(dir)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["family-photos", "reel-src-live"]);
    expect(await removeStaleDownloads(path.join(dir, "missing"))).toBe(0);
    rmSync(dir, { recursive: true });
  });
});
