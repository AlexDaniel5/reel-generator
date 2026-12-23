import { afterEach, describe, it, expect, vi } from "vitest";
import { oneOf } from "./config";

afterEach(() => vi.unstubAllEnvs());

describe("oneOf", () => {
  it("accepts a listed value and defaults when unset", () => {
    vi.stubEnv("X_PROVIDER", "ytdlp");
    expect(oneOf("X_PROVIDER", ["mock", "ytdlp"], "mock")).toBe("ytdlp");
    vi.stubEnv("X_PROVIDER", "");
    expect(oneOf("X_PROVIDER", ["mock", "ytdlp"], "mock")).toBe("mock");
  });

  it("rejects a typo instead of quietly using the mock", () => {
    vi.stubEnv("X_PROVIDER", "yt-dlp");
    expect(() => oneOf("X_PROVIDER", ["mock", "ytdlp"], "mock")).toThrow(
      'X_PROVIDER="yt-dlp" is not valid. Use one of: mock, ytdlp.',
    );
  });
});
