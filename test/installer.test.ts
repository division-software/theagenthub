import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sh = "deploy/server/get/install.sh";
const ps1 = "deploy/server/get/install.ps1";

describe("installers", () => {
  it.each(["http://evil.example", "ftp://x.example", "http://localhost.evil.com", "http://localhost@evil.com", "get.example.com"])("install.sh refuses AGENTHUB_DOWNLOAD_URL=%s", (url) => {
    const r = spawnSync("sh", [sh], { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", AGENTHUB_DOWNLOAD_URL: url }, encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("AGENTHUB_DOWNLOAD_URL must start with https://");
  });

  it("install.sh lets localhost through to the network step", () => {
    const r = spawnSync("sh", [sh], { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", AGENTHUB_DOWNLOAD_URL: "http://127.0.0.1:1" }, encoding: "utf8", timeout: 10_000 });
    expect(r.stderr).not.toContain("must start with https://");
  });

  it("both installers read the checksums of the default server from the GitHub release", () => {
    for (const f of [sh, ps1]) {
      const text = readFileSync(f, "utf8");
      expect(text).toContain("https://github.com/division-software/theagenthub/releases/download");
      expect(text).toContain("must start with https://");
    }
  });

  async function runWithLatest(latest: string | null, extraEnv: Record<string, string> = {}) {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end(req.url === "/latest" && latest !== null ? latest : "x");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const child = spawn("sh", [sh], { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", AGENTHUB_DOWNLOAD_URL: `http://127.0.0.1:${port}`, ...extraEnv } });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const status = await new Promise<number | null>((r) => child.on("close", r));
      return { status, stderr, hits };
    } finally {
      server.close();
    }
  }

  it.each(["v1/../../../../attacker/repo/releases/download/v1", "1.2", "v1.2.3/x", "v1.2.3 ; rm", "v1.2.3?x=1"])("install.sh rejects the server's latest=%s before downloading anything", async (latest) => {
    const r = await runWithLatest(latest);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("isn't a release version");
    expect(r.hits).toEqual(["/latest"]);
  });

  it("install.sh rejects a malformed AGENTHUB_VERSION too", async () => {
    const r = await runWithLatest(null, { AGENTHUB_VERSION: "1.2.3/../x" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("isn't a release version");
  });

  it.each(["v1.2.3", "1.2.3", "v1.2.3-rc.1"])("install.sh accepts latest=%s and goes on to download", async (latest) => {
    const r = await runWithLatest(latest);
    expect(r.stderr).not.toContain("isn't a release version");
    expect(r.hits.some((h) => h.startsWith("/releases/v1.2.3"))).toBe(true);
  });

  it("install.ps1 validates the version the same way", () => {
    expect(readFileSync(ps1, "utf8")).toContain("'^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$'");
  });
});
