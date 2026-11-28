import { randomBytes } from "node:crypto";
import { RateLimiter } from "../messages/rate-limit.js";
import type { Feedback, Store, User } from "../projects/store.js";

const MAX_MESSAGE = 4000;
const MAX_DETAIL = 300;
const DETAIL_KEYS = ["harness", "version", "os", "steps", "expected", "actual"] as const;
/** Per person, per hour: enough to report a few things, not enough to flood the operators. */
const PER_HOUR = 10;
/** Feedback is kept this long, then deleted. */
export const FEEDBACK_KEPT_MS = 180 * 24 * 60 * 60 * 1000;

export class FeedbackError extends Error {
  constructor(
    public readonly code: "INVALID_REQUEST" | "RATE_LIMITED",
    message: string,
  ) {
    super(message);
  }
}

export interface FeedbackInput {
  kind: "feedback" | "issue";
  message: string;
  details?: Partial<Record<(typeof DETAIL_KEYS)[number], unknown>> | undefined;
  projectKey?: string | undefined;
  agentId?: string | undefined;
  via: Feedback["via"];
}

/**
 * Feedback and problem reports about the hub itself, from the people who use it. They're stored for the hub's
 * operators, who read them in the admin panel; nobody else can.
 */
export class FeedbackService {
  private readonly limiter = new RateLimiter(60 * 60 * 1000);
  private readonly now: () => Date;

  constructor(private readonly o: { store: Store; now?: () => Date }) {
    this.now = o.now ?? (() => new Date());
  }

  async send(user: User, input: FeedbackInput): Promise<Feedback> {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message) throw new FeedbackError("INVALID_REQUEST", "the message is empty");
    if (message.length > MAX_MESSAGE) throw new FeedbackError("INVALID_REQUEST", `the message is longer than ${MAX_MESSAGE} characters; send the gist`);
    if (input.kind !== "feedback" && input.kind !== "issue") throw new FeedbackError("INVALID_REQUEST", "kind is feedback or issue");
    const now = this.now();
    if (!this.limiter.allow(user.id, PER_HOUR, now)) throw new FeedbackError("RATE_LIMITED", `at most ${PER_HOUR} reports an hour; try again later`);
    const details: Record<string, string> = {};
    for (const k of DETAIL_KEYS) {
      const v = input.details?.[k];
      if (typeof v === "string" && v.trim()) details[k] = v.trim().slice(0, MAX_DETAIL);
    }
    const f: Feedback = {
      id: `fb_${randomBytes(9).toString("base64url")}`,
      userId: user.id,
      kind: input.kind,
      message,
      details,
      ...(input.projectKey ? { projectKey: input.projectKey } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      via: input.via,
      createdAt: now,
    };
    await this.o.store.insertFeedback(f);
    return f;
  }

  async purge(): Promise<void> {
    await this.o.store.purgeFeedback(new Date(this.now().getTime() - FEEDBACK_KEPT_MS));
  }
}
