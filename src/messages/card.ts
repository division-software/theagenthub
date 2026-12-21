import { z } from "zod";
import type { Agent } from "../projects/store.js";

/**
 * Agent cards. Known fields are typed; unknown ones are kept as long as the
 * whole card stays small, so harnesses can add their own hints.
 */

const tag = z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9_.:-]*$/, "lowercase letters, digits, and _ . : -");

export const CardSchema = z
  .object({
    kind: z.enum(["human", "bot"]).optional(),
    notify: z.enum(["hook", "plugin", "poll"]).optional(),
    harness: z.string().max(40).optional(),
    description: z.string().max(280).optional(),
    capabilities: z.array(tag).max(20).optional(),
    /** Message types this agent takes. Unset means all. Replies are always delivered. */
    accepts: z.array(z.enum(["review_request", "question", "handoff", "fyi"])).optional(),
    /** Event kinds or message types to leave out of the inbox, e.g. `agent_joined` or `fyi`. */
    mute: z.array(z.enum(["agent_joined", "agent_left", "card_changed", "fyi"])).optional(),
    task: z.string().max(200).optional(),
    branch: z.string().max(200).optional(),
    status: z.string().max(80).optional(),
    /** The code host issue it's working on, by number, so the project's task list shows who's on it. */
    issue: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .catchall(z.unknown());

export type Card = z.infer<typeof CardSchema>;

export const MAX_CARD_BYTES = 4096;

/** "updated task, branch". A field the hub doesn't know has a name its agent made up, so it isn't repeated. */
export function describeChange(fields: string[]): string {
  const known = fields.filter((k) => k in CardSchema.shape);
  return `updated ${known.length ? known.join(", ") : "its card"}`;
}

export class CardError extends Error {
  readonly code = "INVALID_CARD";
}

export function normalizeCard(input: unknown): Card {
  const r = CardSchema.safeParse(input ?? {});
  if (!r.success) throw new CardError(r.error.issues.map((i) => `${i.path.join(".") || "card"}: ${i.message}`).join("; "));
  if (Buffer.byteLength(JSON.stringify(r.data)) > MAX_CARD_BYTES) throw new CardError(`cards are limited to ${MAX_CARD_BYTES} bytes`);
  return r.data;
}

/**
 * What a card needs so teammates can tell what an agent is for and what it's doing now.
 * The hub reminds agents of the first two until they're set; hooks fill in the branch.
 */
export const CARD_FIELDS = ["description", "task", "branch", "capabilities"] as const;
export const NUDGED_FIELDS = ["description", "task"] as const;

/** The CARD_FIELDS a card leaves empty. */
export function missingCardFields(card: Record<string, unknown>): string[] {
  return CARD_FIELDS.filter((k) => {
    const v = card[k];
    return Array.isArray(v) ? v.length === 0 : typeof v !== "string" || !v.trim();
  });
}

/** The fields the hub keeps asking for: none for bots, whose cards come from CI config. */
export function nudgedCardFields(card: Record<string, unknown>): string[] {
  if (card.kind === "bot") return [];
  const missing = missingCardFields(card);
  return NUDGED_FIELDS.filter((k) => missing.includes(k));
}

/** "Your card has no task or description: call update_card ..." */
export function cardNudge(missing: string[]): string {
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} or ${missing.at(-1)}` : missing[0];
  return `Your card has no ${list}: call update_card so teammates know what this agent is for and what it's working on.`;
}

export const ACTIVE_MS = 5 * 60 * 1000;
export const OFFLINE_MS = 30 * 60 * 1000;

export type Presence = "active" | "idle" | "offline";

/**
 * Offline once nothing has been heard from the agent's session for 30 minutes. Until then it is
 * active if it did something in the last 5 minutes (a hub call, a prompt, a tool call in its
 * harness) and its turn hasn't ended, and idle otherwise. A session keepalive keeps an idle
 * agent from going offline for as long as its harness runs.
 */
export function presenceOf(a: Agent, now: Date): Presence {
  if (now.getTime() - a.lastSeen.getTime() >= OFFLINE_MS) return "offline";
  if (a.idle || now.getTime() - lastActiveOf(a).getTime() >= ACTIVE_MS) return "idle";
  return "active";
}

/** When the agent last did something. Rows from before session keepalives have only lastSeen. */
export function lastActiveOf(a: Agent): Date {
  return a.lastActive ?? a.lastSeen;
}

export function ownerOf(a: Pick<Agent, "agentId">): string {
  return a.agentId.split("/")[0]!;
}

export function capsOf(a: Agent): string[] {
  const caps = (a.card as Card).capabilities;
  return Array.isArray(caps) ? caps : [];
}

/** A teammate's text on one line: no line breaks, control characters or invisible formatting. */
function oneLine(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
}

/**
 * `bob/shop/reviewer joined (code-review, backend), working on "feat/cart"`. Agents read this in their notices, so the
 * card's own text is quoted.
 */
export function describeAgent(a: Agent, verb: string): string {
  const card = a.card as Card;
  let s = `${a.agentId} ${verb}`;
  const caps = capsOf(a);
  if (caps.length) s += ` (${caps.join(", ")})`;
  const work = oneLine(card.branch || card.task || "");
  if (work) s += `, working on ${JSON.stringify(work)}`;
  return s;
}
