import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_DOWNLOAD_URL, cachedLatest, downloadUrl, selfUpdate } from "../src/cli/update.js";

const tmp = () => mkdtempSync(join(tmpdir(), "agenthub-update-"));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function server(files: Record<string, string>) {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL) => {
    const u = new URL(String(url));
    calls.push(u.hostname + u.pathname);
    const body = files[u.hostname + u.pathname];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const GET = "get.theagenthub.app";
const GH = "github.com/division-software/theagenthub/releases/download/v0.2.0/SHA256SUMS";
const asset = "agenthub-linux-x64";

function run(files: Record<string, string>, env: NodeJS.ProcessEnv, probe: () => string = () => "0.2.0") {
  const binary = join(tmp(), "agenthub");
  writeFileSync(binary, "old");
  const s = server(files);
  const p = selfUpdate({ binary, current: "0.1.0", version: "0.2.0", env, fetch: s.fetchFn, platform: "linux", arch: "x64", log: () => {}, probe });
  return { p, binary, calls: s.calls };
}

describe("download URL", () => {
  it("must be https, except for localhost", async () => {
    for (const bad of ["http://get.example.com", "ftp://x.example", "get.example.com", "http://localhost.evil.com", "http://127.0.0.1.evil.com", "http://localhost@evil.com"]) {
      expect(() => downloadUrl({ AGENTHUB_DOWNLOAD_URL: bad }), bad).toThrow(/AGENTHUB_DOWNLOAD_URL/);
    }
    for (const ok of ["https://get.example.com/", "http://localhost:8080", "http://127.0.0.1:9", "http://[::1]:3000/x"]) {
      expect(() => downloadUrl({ AGENTHUB_DOWNLOAD_URL: ok }), ok).not.toThrow();
    }
    expect(downloadUrl({})).toBe(DEFAULT_DOWNLOAD_URL);
  });

  it("makes update fail clearly and the background check stay quiet", async () => {
    const env = { AGENTHUB_DOWNLOAD_URL: "http://evil.example" };
    expect(await cachedLatest({ env: { ...env, AGENTHUB_HOME: tmp() } })).toBeUndefined();
    await expect(run({}, env).p).rejects.toThrow("AGENTHUB_DOWNLOAD_URL");
  });
});

describe("checksums from a second origin", () => {
  const evil = { [`${GET}/releases/v0.2.0/SHA256SUMS`]: `${sha("evil")}  ${asset}\n`, [`${GET}/releases/v0.2.0/${asset}`]: "evil" };

  it("on the default server, the GitHub release decides", async () => {
    const files = { ...evil, [GH]: `${sha("good")}  ${asset}\n` };
    const bad = run(files, {}, () => {
      throw new Error("must not run the binary");
    });
    await expect(bad.p).rejects.toThrow("checksum mismatch");
    expect(readFileSync(bad.binary, "utf8")).toBe("old");

    const ok = run({ ...files, [`${GET}/releases/v0.2.0/${asset}`]: "good" }, {});
    await expect(ok.p).resolves.toBe(0);
    expect(readFileSync(ok.binary, "utf8")).toBe("good");
  });

  it("fails without falling back when GitHub lacks the file or is unreachable", async () => {
    const missing = run({ ...evil, [`${GET}/releases/v0.2.0/SHA256SUMS`]: `${sha("good")}  ${asset}\n`, [`${GET}/releases/v0.2.0/${asset}`]: "good" }, {});
    await expect(missing.p).rejects.toThrow(/github\.com.*SHA256SUMS/);
    expect(readFileSync(missing.binary, "utf8")).toBe("old");

    const binary = join(tmp(), "agenthub");
    writeFileSync(binary, "old");
    const fetchFn = (async (url: string | URL) => {
      if (new URL(String(url)).hostname === "github.com") throw new Error("offline");
      return new Response("x");
    }) as typeof fetch;
    await expect(selfUpdate({ binary, current: "0.1.0", version: "0.2.0", env: {}, fetch: fetchFn, platform: "linux", arch: "x64", log: () => {}, probe: () => "0.2.0" })).rejects.toThrow(/github\.com/);
    expect(readFileSync(binary, "utf8")).toBe("old");
  });

  it("with a custom download URL, skips GitHub", async () => {
    const files = { "mirror.example/releases/v0.2.0/SHA256SUMS": `${sha("good")}  ${asset}\n`, [`mirror.example/releases/v0.2.0/${asset}`]: "good" };
    const r = run(files, { AGENTHUB_DOWNLOAD_URL: "https://mirror.example" });
    await expect(r.p).resolves.toBe(0);
    expect(r.calls.some((c) => c.startsWith("github.com"))).toBe(false);
  });
});
