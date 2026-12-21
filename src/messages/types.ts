/** Message and event types shared by the store and the messaging service. */

export const MESSAGE_TYPES = ["review_request", "question", "handoff", "fyi", "reply"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

/** Types a sender can pick. `reply` messages are created by complete, decline and expiry. */
export const SENDABLE_TYPES = ["review_request", "question", "handoff", "fyi"] as const;

/** Requests are claimed by exactly one agent. `fyi` and `reply` are just read. */
export const CLAIMABLE: ReadonlySet<MessageType> = new Set(["review_request", "question", "handoff"]);

export type MessageStatus = "pending" | "claimed" | "done" | "declined" | "expired" | "cancelled";
export const OPEN_STATUSES: MessageStatus[] = ["pending", "claimed"];

/** `agent`: one exact agent. `user`: any of a person's agents. `cap`: any agent with a capability. `all`: broadcast. */
export type AddressKind = "agent" | "user" | "cap" | "all";

export type Priority = "high" | "low";

export interface Message {
  id: string;
  /** Monotonic per hub; drives "new since last check". A message offered to others again takes a new one. */
  seq: number;
  projectKey: string;
  fromAgentId: string;
  fromUserId: string;
  /** The address as the sender wrote it, e.g. `@bob` or `cap:code-review`. */
  to: string;
  toKind: AddressKind;
  toValue: string;
  type: MessageType;
  priority: Priority;
  subject: string;
  body: string;
  refs: Record<string, unknown>;
  status: MessageStatus;
  claimedBy?: string | undefined;
  claimedByUserId?: string | undefined;
  claimExpiresAt?: Date | undefined;
  /** Agents that declined; they aren't offered the message again. */
  declinedBy: string[];
  threadId: string;
  inReplyTo?: string | undefined;
  result?: string | undefined;
  createdAt: Date;
  expiresAt: Date;
  closedAt?: Date | undefined;
}

export type NewMessage = Omit<Message, "seq">;

/** Fields a status change may set. `null` clears a field. */
export interface MessagePatch {
  status?: MessageStatus;
  claimedBy?: string | null;
  claimedByUserId?: string | null;
  claimExpiresAt?: Date | null;
  declinedBy?: string[];
  result?: string;
  closedAt?: Date;
  /** Offered to others again: gives it a new `seq`, so it's new to them, and signals the project. */
  reoffer?: boolean;
}

/** The update applies only if the message still matches; this is what makes claims atomic. */
export interface MessageCondition {
  statuses: MessageStatus[];
  claimedBy?: string;
  /** Only match a claim whose lease ran out before this time. */
  claimExpiredBefore?: Date;
  /** Only match while this many agents have declined it, so two declines at once don't lose one. */
  declines?: number;
}

/** Coarse inbox query; the service applies the card-dependent rules on top. */
export interface InboxQuery {
  agentId: string;
  owner: string;
  caps: string[];
  /** Only messages after this seq (default: from the start). */
  afterSeq?: number;
  /** Only broadcasts after this seq (default: all), so the ones an agent has seen don't use up `limit`. */
  broadcastsAfterSeq?: number;
  /** At most this many, oldest first (default 500). */
  limit?: number;
}

export type EventKind = "agent_joined" | "agent_left" | "card_changed";

export interface HubEvent {
  seq: number;
  projectKey: string;
  kind: EventKind;
  agentId: string;
  summary: string;
  createdAt: Date;
}

export interface AuditEntry {
  actorUserId: string;
  actorAgentId?: string | undefined;
  action: string;
  target: string;
  projectKey?: string | undefined;
  at: Date;
}
