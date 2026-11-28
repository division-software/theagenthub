import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admin } from "../src/cli/admin.js";
import { adminCli } from "../src/server/admin-cli.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  return { out, err };
}

beforeEach(() => {
  vi.stubEnv("AGENTHUB_CONFIG", "");
  vi.stubEnv("AGENTHUB_GITHUB_CLIENT_ID", "id");
  vi.stubEnv("AGENTHUB_GITHUB_CLIENT_SECRET", "secret");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("hub admin entry", () => {
  it("resolves a remote to its project id", async () => {
    const { out } = capture();
    expect(await adminCli(["providers", "resolve", "git@github.com:acme/shop.git"])).toBe(0);
    expect(out.join("\n")).toContain("github.com/acme/shop");
  });

  it("answers an unknown command with usage and exit 2", async () => {
    const { err } = capture();
    expect(await adminCli(["nope"])).toBe(2);
    expect(err.join("\n")).toContain("providers check");
  });
});

describe("agenthub admin (deprecated)", () => {
  it("still works, with one stderr line pointing at the hub command", async () => {
    const { out, err } = capture();
    expect(await admin(["providers", "resolve", "git@github.com:acme/shop.git"], "usage")).toBe(0);
    expect(out.join("\n")).toContain("github.com/acme/shop");
    expect(err).toEqual(["run it on the hub, in its container: node dist/server/admin-cli.js providers check|resolve (with Docker Compose: docker compose exec hub node dist/server/admin-cli.js providers check|resolve)"]);
  });

  it("keeps its exit code for bad usage", async () => {
    const { err } = capture();
    expect(await admin(["nope"], "usage")).toBe(2);
    expect(err).toContain("usage");
  });
});
