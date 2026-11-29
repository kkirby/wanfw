import { describe, expect, it } from "vitest";
import { checkIntervalMs, effectiveUpdatePolicy, isInWindow } from "./policy.js";
import { digestFor, imageHasDigest, repoOf, shortId } from "./image-ref.js";

describe("effectiveUpdatePolicy", () => {
  it("defaults to notify, checked daily, no window", () => {
    expect(effectiveUpdatePolicy(undefined, undefined)).toEqual({ mode: "notify", check: "daily" });
  });

  it("takes the framework's defaults, and the service's own settings over them", () => {
    const framework = { mode: "auto", check: "weekly", window: "03:00-05:00" };
    expect(effectiveUpdatePolicy(undefined, framework)).toEqual(framework);
    expect(effectiveUpdatePolicy({ mode: "off" }, framework)).toEqual({ mode: "off", check: "weekly", window: "03:00-05:00" });
    expect(effectiveUpdatePolicy({ check: "hourly", window: "01:00-02:00" }, framework)).toEqual({ mode: "auto", check: "hourly", window: "01:00-02:00" });
  });

  it("ignores values it doesn't understand instead of throwing (a hand-edited doc)", () => {
    expect(effectiveUpdatePolicy({ mode: "sometimes", check: 5, window: "3am" }, { mode: "auto" })).toEqual({ mode: "auto", check: "daily" });
  });

  it("knows each check interval", () => {
    expect(checkIntervalMs("hourly")).toBe(3600_000);
    expect(checkIntervalMs("6h")).toBe(6 * 3600_000);
    expect(checkIntervalMs("daily")).toBe(86_400_000);
    expect(checkIntervalMs("weekly")).toBe(7 * 86_400_000);
  });
});

describe("isInWindow (local time)", () => {
  const at = (h: number, m: number) => new Date(2026, 10, 29, h, m);

  it("no window means any time", () => {
    expect(isInWindow(undefined, at(14, 0))).toBe(true);
  });

  it("a same-day window includes its start and excludes its end", () => {
    expect(isInWindow("03:00-05:00", at(2, 59))).toBe(false);
    expect(isInWindow("03:00-05:00", at(3, 0))).toBe(true);
    expect(isInWindow("03:00-05:00", at(4, 59))).toBe(true);
    expect(isInWindow("03:00-05:00", at(5, 0))).toBe(false);
  });

  it("a window can cross midnight", () => {
    expect(isInWindow("23:00-02:00", at(23, 30))).toBe(true);
    expect(isInWindow("23:00-02:00", at(1, 59))).toBe(true);
    expect(isInWindow("23:00-02:00", at(2, 0))).toBe(false);
    expect(isInWindow("23:00-02:00", at(12, 0))).toBe(false);
  });
});

describe("image references", () => {
  it("finds the repository of any reference form", () => {
    expect(repoOf("nginx")).toBe("nginx");
    expect(repoOf("nginx:1.27")).toBe("nginx");
    expect(repoOf("docker.io/library/nginx:1.27")).toBe("nginx");
    expect(repoOf("linuxserver/jellyfin:latest")).toBe("linuxserver/jellyfin");
    expect(repoOf("docker.io/linuxserver/jellyfin")).toBe("linuxserver/jellyfin");
    expect(repoOf("localhost:5000/app:v2")).toBe("localhost:5000/app");
    expect(repoOf("localhost:5000/app")).toBe("localhost:5000/app");
    expect(repoOf("ghcr.io/foo/bar@sha256:abc")).toBe("ghcr.io/foo/bar");
  });

  it("matches registry digests by repository", () => {
    const image = { id: "sha256:img", repoTags: ["linuxserver/jellyfin:latest"], repoDigests: ["other/thing@sha256:zzz", "linuxserver/jellyfin@sha256:abc"] };
    expect(digestFor(image, "linuxserver/jellyfin:latest")).toBe("linuxserver/jellyfin@sha256:abc");
    expect(digestFor(image, "docker.io/linuxserver/jellyfin:latest")).toBe("linuxserver/jellyfin@sha256:abc");
    expect(imageHasDigest(image, "linuxserver/jellyfin:latest", "sha256:abc")).toBe(true);
    expect(imageHasDigest(image, "linuxserver/jellyfin:latest", "sha256:zzz")).toBe(false);
    expect(digestFor({ id: "sha256:local", repoTags: ["puppy:latest"], repoDigests: [] }, "puppy:latest")).toBeNull();
  });

  it("shortens ids and digests the way Docker does", () => {
    expect(shortId("sha256:0123456789abcdef0123")).toBe("0123456789ab");
    expect(shortId("repo@sha256:0123456789abcdef0123")).toBe("0123456789ab");
    expect(shortId(null)).toBe("");
  });
});
