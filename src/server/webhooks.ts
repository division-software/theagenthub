import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TriggerFact, TriggerService } from "../launcher/triggers.js";
import type { Store } from "../projects/store.js";

/*
 * `POST /api/webhooks/github`: deliveries from the hub's GitHub App, for webhook triggers. Off unless a secret is set.
 * Each delivery is checked against the App's secret over the raw body (`X-Hub-Signature-256: sha256=<hex HMAC>`),
 * recorded by its `X-GitHub-Delivery` ID so a redelivery does nothing, and answered at once, the same way for repos the
 * hub knows and repos it doesn't. Only a push to the default branch and a pull request opened (or marked ready for
 * review) are used, and only their repo ID, commit SHAs, number and whether it comes from a fork.
 */

/** GitHub caps a delivery's payload at 25 MB, but a push's lists at most 2048 commits; 5 MB leaves room for that. */
const MAX_BODY = 5 * 1024 * 1024;
const SIGNATURE = /^sha256=[0-9a-f]{64}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;

export interface GitHubWebhook {
  /** The provider instance the App belongs to: projects are keyed `<instanceId>:<repo id>`. */
  instanceId: string;
  secret: string;
}

export function verifyGitHubSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);

/** The trigger fact in a delivery, if it's one the hub acts on. */
export function githubFact(instanceId: string, event: string, payload: unknown): TriggerFact | undefined {
  const p = obj(payload);
  const repo = obj(p?.repository);
  const repoId = typeof repo?.id === "number" ? String(repo.id) : undefined;
  if (!p || !repo || !repoId) return undefined;
  if (event === "push") {
    const branch = typeof repo.default_branch === "string" ? repo.default_branch : undefined;
    if (!branch || p.ref !== `refs/heads/${branch}` || p.created === true || p.deleted === true) return undefined;
    if (typeof p.before !== "string" || typeof p.after !== "string") return undefined;
    return { event: "push_main", instanceId, repoId, before: p.before, after: p.after };
  }
  if (event === "pull_request") {
    const pr = obj(p.pull_request);
    const opened = (p.action === "opened" && pr?.draft !== true) || p.action === "ready_for_review";
    if (!pr || !opened || typeof p.number !== "number") return undefined;
    const head = obj(obj(pr.head)?.repo);
    const base = obj(obj(pr.base)?.repo);
    // A deleted head repo, or one that isn't the base repo, is a fork.
    const fork = !head || !base || head.id !== base.id;
    const headSha = obj(pr.head)?.sha;
    const baseSha = obj(pr.base)?.sha;
    if (typeof headSha !== "string" || typeof baseSha !== "string") return undefined;
    return { event: "pr_opened", instanceId, repoId, number: p.number, fork, head: headSha, base: baseSha };
  }
  return undefined;
}

export async function handleGitHubWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  o: { webhook?: GitHubWebhook | undefined; store: Store; triggers?: TriggerService | undefined; now?: () => Date },
): Promise<void> {
  const send = (status: number, body: Obj) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (!o.webhook || !o.triggers) return send(404, { error: "NOT_FOUND" });
  if (req.method !== "POST") return send(405, { error: "METHOD_NOT_ALLOWED" });
  if (!SIGNATURE.test(header(req, "x-hub-signature-256") ?? "")) return send(401, { error: "BAD_SIGNATURE" });
  // A declared length over the cap is refused without reading any of the body.
  const declared = Number(header(req, "content-length") ?? 0);
  if (declared > MAX_BODY) return send(413, { error: "TOO_LARGE" });

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return send(413, { error: "TOO_LARGE" });
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks);
  if (!verifyGitHubSignature(o.webhook.secret, raw, header(req, "x-hub-signature-256"))) return send(401, { error: "BAD_SIGNATURE" });

  const delivery = header(req, "x-github-delivery");
  const event = header(req, "x-github-event") ?? "";
  if (!delivery || !DELIVERY_ID.test(delivery)) return send(400, { error: "NO_DELIVERY_ID" });
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return send(400, { error: "INVALID_JSON" });
  }
  if (event === "ping") return send(200, { ok: true });
  if (!(await o.store.recordDelivery(delivery, (o.now ?? (() => new Date()))()))) return send(200, { ok: true, duplicate: true });

  const fact = githubFact(o.webhook.instanceId, event, payload);
  // Answered before acting, the same way whether or not the repo is a project on this hub.
  send(202, { ok: true });
  if (fact) void o.triggers.fire(fact).catch((err) => console.error("webhook trigger failed", err));
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
