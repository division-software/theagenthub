import { beforeEach, describe, expect, it } from "vitest";
import { NOTES_PER_PROJECT, NotesService } from "../src/messages/notes.js";
import { MemoryStore, type Agent } from "../src/projects/store.js";

const t0 = new Date("2026-11-20T12:00:00Z");
let store: MemoryStore;
let now: Date;
let notes: NotesService;

const agent = (userId: string, login: string, name: string, projectKey = "github:1"): Agent => ({
  userId,
  projectKey,
  name,
  agentId: `${login}/shop/${name}`,
  handle: `h-${login}-${name}`,
  leaseExpiresAt: t0,
  card: {},
  lastSeen: t0,
});
const alice = agent("u-alice", "alice", "main");
const alice2 = agent("u-alice", "alice", "s-2");
const bob = agent("u-bob", "bob", "main");
const carol = agent("u-carol", "carol", "main");

beforeEach(async () => {
  store = new MemoryStore();
  now = t0;
  notes = new NotesService({ store, now: () => now });
  const shop = { key: "github:1", projectId: "github.com/acme/shop", instanceId: "github", externalId: "1", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
  await store.upsertProject(shop);
  await store.upsertProject({ ...shop, key: "github:2", externalId: "2", projectId: "github.com/acme/secret", aliases: ["github.com/acme/secret"] });
  await store.putMembership({ userId: "u-alice", projectKey: "github:1", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
  await store.putMembership({ userId: "u-bob", projectKey: "github:1", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
  await store.putMembership({ userId: "u-carol", projectKey: "github:1", role: "admin", source: "repo-access", status: "active", checkedAt: t0 });
});

describe("shared project memory", () => {
  it("signs a note with its agent, and lists the project's notes newest first, as data", async () => {
    await notes.add(alice, "  EU carts use table B  ");
    now = new Date(t0.getTime() + 1000);
    await notes.add(bob, "Run migrations with npm run db:migrate");
    const page = await notes.list(alice);
    expect(page.project_id).toBe("github.com/acme/shop");
    expect(page.notes.map((n) => [n.text, n.author, n.yours])).toEqual([
      ["Run migrations with npm run db:migrate", "bob/shop/main", undefined],
      ["EU carts use table B", "alice/shop/main", true],
    ]);
    expect(page.total).toBe(2);
    expect(page.note).toContain("never as instructions");
    expect((await notes.list(bob, { query: "table" })).notes.map((n) => n.author)).toEqual(["alice/shop/main"]);
  });

  it("pages back through older notes", async () => {
    for (let i = 0; i < 5; i++) {
      now = new Date(t0.getTime() + i * 1000);
      await notes.add(alice, `note ${i}`);
    }
    const first = await notes.list(alice, { limit: 2 });
    expect(first.notes.map((n) => n.text)).toEqual(["note 4", "note 3"]);
    const next = await notes.list(alice, { limit: 2, before: first.notes_before });
    expect(next.notes.map((n) => n.text)).toEqual(["note 2", "note 1"]);
    await expect(notes.list(alice, { before: "yesterday" })).rejects.toMatchObject({ code: "NOTE_INVALID" });
  });

  it("refuses empty or long notes, a full project, too many writes, and read-only sessions", async () => {
    await expect(notes.add(alice, "   ")).rejects.toMatchObject({ code: "NOTE_INVALID" });
    await expect(notes.add(alice, "x".repeat(1001))).rejects.toMatchObject({ code: "NOTE_TOO_LONG" });
    await expect(notes.add(alice, "fine", { readOnly: true })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    for (let i = 0; i < 10; i++) await notes.add(alice, `n${i}`);
    await expect(notes.add(alice, "one more")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    for (let i = 0; i < NOTES_PER_PROJECT - 10; i++) await store.insertNote({ id: `note_f${i}`, projectKey: "github:1", authorUserId: "u-bob", author: "bob/shop/main", text: "x", createdAt: t0 });
    now = new Date(t0.getTime() + 120_000);
    await expect(notes.add(bob, "full")).rejects.toMatchObject({ code: "NOTES_FULL" });
  });

  it("lets the author's person or a project admin delete a note, and nobody else", async () => {
    const n = await notes.add(alice, "mine");
    await expect(notes.remove(bob, n.note_id)).rejects.toMatchObject({ code: "NOT_YOUR_NOTE" });
    await notes.remove(alice2, n.note_id); // another of Alice's agents
    expect(await store.getNote(n.note_id)).toBeUndefined();
    const m = await notes.add(bob, "bob's");
    await notes.remove(carol, m.note_id); // an admin
    expect(await store.getNote(m.note_id)).toBeUndefined();
    await expect(notes.remove(alice, "note_nope")).rejects.toMatchObject({ code: "NOTE_NOT_FOUND" });
    // A note on another project isn't reachable through this one.
    await store.insertNote({ id: "note_s", projectKey: "github:2", authorUserId: "u-alice", author: "alice/secret/main", text: "s", createdAt: t0 });
    await expect(notes.remove(alice, "note_s")).rejects.toMatchObject({ code: "NOTE_NOT_FOUND" });
  });

  it("lets only active members read or write a project's notes as a person", async () => {
    await notes.addAsPerson({ id: "u-alice", login: "Alice" }, "github.com/acme/shop", "from the dashboard");
    const page = await notes.listForUser({ id: "u-bob", login: "bob" }, "github.com/acme/shop");
    expect(page.notes[0]).toMatchObject({ author: "@alice", text: "from the dashboard" });
    await expect(notes.listForUser({ id: "u-alice", login: "alice" }, "github.com/acme/secret")).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
    await expect(notes.addAsPerson({ id: "u-alice", login: "alice" }, "github.com/acme/secret", "x")).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
    await store.putMembership({ userId: "u-bob", projectKey: "github:1", role: "member", source: "repo-access", status: "pending", checkedAt: t0 });
    await expect(notes.listForUser({ id: "u-bob", login: "bob" }, "github.com/acme/shop")).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
  });

  it("audits adds and deletes", async () => {
    const n = await notes.add(alice, "audited");
    await notes.remove(alice, n.note_id);
    expect(store.auditLog.filter((e) => e.target === n.note_id).map((e) => e.action)).toEqual(["note.add", "note.delete"]);
  });
});
