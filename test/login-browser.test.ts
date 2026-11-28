import { describe, expect, it } from "vitest";
import { browserCommand, openBrowser } from "../src/cli/login.js";

describe("opening the sign-in URL", () => {
  it("never goes through cmd on Windows, and passes the URL as one argument to rundll32", () => {
    const url = "https://hub.example/device?user_code=AB-CD&x=%20y&calc.exe";
    const c = browserCommand(url, "win32");
    expect(c).toEqual(["rundll32", ["url.dll,FileProtocolHandler", url]]);
    expect(c![0]).not.toMatch(/cmd/i);
  });

  it("uses open and xdg-open elsewhere", () => {
    expect(browserCommand("https://a.example/x", "darwin")).toEqual(["open", ["https://a.example/x"]]);
    expect(browserCommand("http://a.example/x", "linux")).toEqual(["xdg-open", ["http://a.example/x"]]);
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://a.example/ x",
    "https://a.example/\nx",
    'https://a.example/"x',
    "https://a.example/\u0007",
    "not a url",
  ])("opens nothing for %j", (url) => {
    for (const p of ["win32", "darwin", "linux"] as const) expect(browserCommand(url, p)).toBeUndefined();
  });

  it("spawns nothing when the URL is rejected", () => {
    const calls: unknown[] = [];
    const fake = ((...a: unknown[]) => {
      calls.push(a);
      return { on() { return this; }, unref() {} };
    }) as never;
    openBrowser("https://a.example/ & calc", "win32", fake, {});
    expect(calls).toEqual([]);
    openBrowser("https://a.example/ok", "win32", fake, {});
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["https:calc.exe", "https://calc.exe/"],
    ["https:\\\\host\\x", "https://host/x"],
    ["HTTPS://Hub.Example:443/a", "https://hub.example/a"],
  ])("hands over the normalized href, not the raw string, for %j", (raw, href) => {
    for (const [p, c] of [["win32", ["rundll32", ["url.dll,FileProtocolHandler", href]]], ["darwin", ["open", [href]]], ["linux", ["xdg-open", [href]]]] as const) {
      expect(browserCommand(raw, p)).toEqual(c);
    }
  });
});
