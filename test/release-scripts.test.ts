import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";

// The release and deploy scripts, against repos in a temporary folder and stand-ins for ssh, docker and npm: nothing
// here reaches a server or a registry.
const repo = join(import.meta.dirname, "..");
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "pipe" }).toString().trim();
const stub = (dir: string, name: string, body: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};
/** A repo with a commit, and its tag, for each version. */
const withTags = (versions: string[], change: (dir: string, version: string) => void = () => undefined) => {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  git(dir, "init", "-q", "-b", "main");
  for (const v of versions) {
    change(dir, v);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--allow-empty", "-m", v);
    git(dir, "tag", v);
  }
  return dir;
};

describe("ci/newest-tag.sh", () => {
  const newest = (tag: string, tags: string[]) => spawnSync(join(repo, "ci", "newest-tag.sh"), [tag, withTags(tags)], { encoding: "utf8" });

  it("passes only for the newest release tag, by version and not by name", () => {
    const tags = ["v0.5.9", "v0.5.10", "v0.4.0", "vNext"];
    expect(newest("v0.5.10", tags).status).toBe(0);
    const old = newest("v0.5.9", tags);
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("v0.5.9 isn't the newest release (v0.5.10 is)");
  });

  it("fails when it can't list the tags, rather than let a release through", () => {
    expect(spawnSync(join(repo, "ci", "newest-tag.sh"), ["v1.0.0", join(tmpdir(), "no-such-repo")], { encoding: "utf8" }).status).toBeGreaterThan(1);
  });
});

describe("release.yml, run again for an older tag", () => {
  type Job = { steps: Array<{ run?: string; uses?: string }> };
  const { jobs } = parse(readFileSync(join(repo, ".github", "workflows", "release.yml"), "utf8")) as { jobs: Record<string, Job> };

  it("stops the jobs that replace what everyone gets, before they do anything", () => {
    for (const name of ["plugin-repo", "publish-get", "deploy-hub"]) {
      const [checkout, check] = jobs[name]!.steps;
      expect(checkout!.uses).toContain("actions/checkout@");
      expect({ name, run: check!.run }).toEqual({ name, run: 'ci/newest-tag.sh "$GITHUB_REF_NAME"' });
    }
  });

  it("marks the GitHub release and the image as latest only for the newest tag", () => {
    for (const name of ["release", "image"]) expect(stringify(jobs[name])).toContain("ci/newest-tag.sh");
    expect(stringify(jobs["release"])).not.toMatch(/--latest(?!=)/);
    expect(readFileSync(join(repo, ".github", "workflows", "release.yml"), "utf8")).not.toMatch(/^\s+ghcr\.io\S+:latest$/m);
  });
});

describe("scripts/publish-npm.sh", () => {
  it("doesn't make an older version npm's latest", () => {
    const publish = (version: string, latest: string) => {
      const dir = mkdtempSync(join(tmpdir(), "npm-"));
      mkdirSync(join(dir, "dist-plugins", "npm", "cli"), { recursive: true });
      writeFileSync(join(dir, "dist-plugins", "npm", "cli", "package.json"), JSON.stringify({ name: "@theagenthub/cli", version }));
      // `npm view <name>@<version> version` finds nothing; `npm view <name> version` is the latest.
      stub(join(dir, "bin"), "npm", `if [ "$1" = view ]; then case "$2" in *cli@*) exit 1;; *) echo "${latest}";; esac; else echo "$@" >> "${dir}/published"; fi`);
      execFileSync("sh", [join(repo, "scripts", "publish-npm.sh")], { cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` }, stdio: "pipe" });
      return readFileSync(join(dir, "published"), "utf8").trim();
    };
    expect(publish("0.5.10", "0.5.9")).toBe("publish --access public");
    expect(publish("0.5.9", "0.5.10")).toBe("publish --access public --tag older");
    expect(publish("0.1.0", "")).toBe("publish --access public"); // the first ever
  });
});

describe("scripts/deploy-hub.sh", () => {
  it("restarts Caddy when the release changed its Caddyfile, which it doesn't see by itself, and only then", () => {
    const from = withTags(["v1.0.0", "v1.0.1", "v1.1.0"], (dir, v) => {
      mkdirSync(join(dir, "deploy", "server"), { recursive: true });
      writeFileSync(join(dir, "deploy", "server", "version"), v);
      writeFileSync(join(dir, "deploy", "server", "Caddyfile"), v === "v1.1.0" ? "new\n" : "old\n");
    });
    const box = mkdtempSync(join(tmpdir(), "server-"));
    const server = join(box, "agenthub");
    execFileSync("git", ["clone", "-q", from, server], { stdio: "pipe" });
    git(server, "checkout", "-q", "--detach", "v1.0.0");
    const log = join(box, "docker.log");
    // ssh runs the command here, on the "server".
    stub(join(box, "bin"), "ssh", `for a; do last=$a; done; exec sh -c "$last"`);
    // The Caddyfile Caddy's container has: the one from when it started, whatever git did to the file since.
    const mounted = join(box, "mounted");
    writeFileSync(mounted, "old\n");
    stub(join(box, "bin"), "docker", `echo "$@" >> "${log}"\ncase "$*" in "compose up"*) exit "\${UNHEALTHY:-0}";; "compose exec -T caddy cat"*) cat "${mounted}";; "compose restart caddy") cp Caddyfile "${mounted}";; esac`);
    const deploy = (tag: string, unhealthy = "0") => {
      writeFileSync(log, "");
      const r = spawnSync("sh", [join(repo, "scripts", "deploy-hub.sh"), "box", tag], { cwd: from, env: { ...process.env, HUB_ROOT: server, UNHEALTHY: unhealthy, PATH: `${join(box, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
      expect(r.status === 0, r.stderr).toBe(unhealthy === "0");
      expect(readFileSync(join(server, "deploy", "server", "version"), "utf8")).toBe(tag);
      return readFileSync(log, "utf8").trim().split("\n");
    };
    expect(deploy("v1.0.1")).not.toContain("compose restart caddy");
    // One that stopped at the healthcheck, then ran again: still restarted.
    expect(deploy("v1.1.0", "1")).not.toContain("compose restart caddy");
    const calls = deploy("v1.1.0");
    expect(calls).toContain("compose restart caddy");
    expect(calls.indexOf("compose restart caddy")).toBeGreaterThan(calls.findIndex((c) => c.startsWith("compose up")));
    expect(deploy("v1.1.0")).not.toContain("compose restart caddy"); // again, nothing changed
    // Where the container does see the new file, Caddy still hasn't read it.
    writeFileSync(mounted, "old\n");
    expect(deploy("v1.0.1")).toContain("compose restart caddy");
  });
});
