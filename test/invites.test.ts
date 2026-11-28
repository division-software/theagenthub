import { describe, expect, it } from "vitest";
import { isInvited } from "../src/projects/invites.js";
import { MemoryStore } from "../src/projects/store.js";

const user = { id: "u1", login: "bob" };

async function invited(invites: string[], hostNames: string[] | undefined) {
  const store = new MemoryStore();
  for (const i of invites) await store.addInvite("github:1", i);
  return isInvited(store, "github:1", "github", user, hostNames === undefined ? undefined : async () => hostNames);
}

describe("invites", () => {
  it("match the person's username on the code host, ignoring case", async () => {
    expect(await invited(["alice"], ["Alice"])).toBe(true);
    expect(await invited(["alice"], ["carol", "ALICE"])).toBe(true);
    expect(await invited(["alice"], ["carol"])).toBe(false);
    expect(await invited(["alice"], [])).toBe(false);
  });

  it("match a username with characters a login can't have through its sanitized form, as the invite was stored", async () => {
    expect(await invited(["a-b"], ["a.b"])).toBe(true);
  });

  it("don't let a name made only of other characters become the login `user`", async () => {
    expect(await invited(["user"], ["___"])).toBe(false);
    expect(await invited(["user"], ["."])).toBe(false);
  });

  it("an empty username (dev mode) never matches the invite `user`; the hub login is used instead", async () => {
    expect(await invited(["user"], [""])).toBe(false);
    expect(await invited(["bob"], [""])).toBe(true);
    expect(await invited(["bob"], ["", " "])).toBe(true);
    expect(await invited(["bob"], undefined)).toBe(true);
  });

  it("an exact login match wins over sanitizing, so a.b doesn't need to match a-b when the invite is a.b-like", async () => {
    expect(await invited(["a-b"], ["a-b"])).toBe(true);
    expect(await invited(["ab"], ["a.b"])).toBe(false);
  });
});
