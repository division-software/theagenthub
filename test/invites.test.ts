import { describe, expect, it } from "vitest";
import { isInvited } from "../src/projects/invites.js";
import { MemoryStore } from "../src/projects/store.js";

const user = { id: "u1", login: "bob" };

async function invited(invites: string[], hostNames: string[] | undefined) {
  const store = new MemoryStore();
  for (const i of invites) await store.addInvite("github:1", i);
  return isInvited(store, "github:1", "github", user, hostNames === undefined ? undefined : async () => hostNames);
}

/** The same, with invites stored before they kept the exact username. */
async function invitedBefore(invites: string[], hostNames: string[]) {
  const store = new MemoryStore();
  for (const i of invites) store.addOldInvite("github:1", i);
  return isInvited(store, "github:1", "github", user, async () => hostNames);
}

describe("invites", () => {
  it("match the person's username on the code host, ignoring case", async () => {
    expect(await invited(["alice"], ["Alice"])).toBe(true);
    expect(await invited(["alice"], ["carol", "ALICE"])).toBe(true);
    expect(await invited(["alice"], ["carol"])).toBe(false);
    expect(await invited(["alice"], [])).toBe(false);
  });

  it("match only that exact username, so a look-alike doesn't get in", async () => {
    expect(await invited(["jane-doe"], ["jane_doe"])).toBe(false);
    expect(await invited(["jane-doe"], ["jane.doe"])).toBe(false);
    expect(await invited(["jane.doe"], ["Jane.Doe"])).toBe(true);
    expect(await invited(["jane_doe"], ["jane_doe"])).toBe(true);
  });

  it("from before exact matching still match a username through its old spelling", async () => {
    expect(await invitedBefore(["a-b"], ["a.b"])).toBe(true);
    expect(await invitedBefore(["a-b"], ["a-b"])).toBe(true);
    expect(await invitedBefore(["ab"], ["a.b"])).toBe(false);
  });

  it("don't let a name made only of other characters become the login `user`", async () => {
    expect(await invitedBefore(["user"], ["___"])).toBe(false);
    expect(await invitedBefore(["user"], ["."])).toBe(false);
  });

  it("an empty username (dev mode) never matches the invite `user`; the hub login is used instead", async () => {
    expect(await invited(["user"], [""])).toBe(false);
    expect(await invited(["bob"], [""])).toBe(true);
    expect(await invited(["bob"], ["", " "])).toBe(true);
    expect(await invited(["bob"], undefined)).toBe(true);
  });
});
