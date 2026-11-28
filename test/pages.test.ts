import { describe, expect, it } from "vitest";
import { pickerPage, successPage } from "../src/auth/pages.js";
import { buildConfig } from "../src/providers/config.js";
import { ENV } from "./helpers.js";

const instances = buildConfig({}, { env: { ...ENV, AGENTHUB_GITHUB_APP_SLUG: "theagenthub-app" } }).instances.filter((i) => i.enabled);
const href = (i: { id: string }) => `/oauth/login/${i.id}?txn=t&x=1`;

describe("sign-in pages", () => {
  it("shows a logo button per code host, with no images to load", () => {
    const html = pickerPage("Claude Code", instances, href);
    expect(html).toContain("Continue with GitHub");
    expect(html).toContain("Continue with GitLab");
    expect(html).toContain("Continue with Bitbucket");
    expect(html.match(/<a class="btn"[^>]*>\s*<svg/g)).toHaveLength(instances.length);
    expect(html).not.toMatch(/<img|src=/);
    // Only the hub's own icon, from its own host.
    for (const link of html.match(/<link[^>]*>/g) ?? []) expect(link).toMatch(/^<link rel="(icon|apple-touch-icon)" href="\/(favicon\.svg|favicon\.png|apple-touch-icon\.png)"/);
    expect(html).toContain('href="/oauth/login/github?txn=t&amp;x=1"');
  });

  it("puts the last used host first, without skipping the page", () => {
    const html = pickerPage("Claude Code", instances, href, undefined, "gitlab");
    const order = [...html.matchAll(/Continue with ([A-Z]\w+)/g)].map((m) => m[1]);
    expect(order).toEqual(["GitLab", "GitHub", "Bitbucket"]);
    expect(html).toContain('class="btn primary" href="/oauth/login/gitlab');
    expect(html).toContain("Last used");
    expect(pickerPage("Claude Code", instances, href, undefined, "nope")).not.toContain("Last used");
  });

  it("still says who is asking", () => {
    const html = pickerPage("<b>Evil</b>", instances, href, { from: "claude.ai", returnsTo: "localhost", localOnly: true }, "github");
    expect(html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).toContain("continue only if you just started it yourself");
  });

  it("offers to install the GitHub App after a GitHub sign-in", () => {
    const gh = instances.find((i) => i.id === "github")!;
    expect(successPage("You're signed in", "Signed in as alice.", gh)).toContain('href="https://github.com/apps/theagenthub-app/installations/new"');
    const gl = instances.find((i) => i.id === "gitlab")!;
    expect(successPage("Account linked", "GitLab is now linked.", gl)).not.toContain("Install");
  });
});
