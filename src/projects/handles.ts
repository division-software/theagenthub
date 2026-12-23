import { HANDLE_LEASE_MS } from "./join.js";
import type { Agent, Store, User } from "./store.js";

export type HandleErrorCode = "HANDLE_UNKNOWN" | "HANDLE_EXPIRED" | "HANDLE_REPLACED" | "HANDLE_NOT_YOURS" | "ACCESS_REVOKED" | "AGENT_REMOVED";

export class HandleError extends Error {
  constructor(
    public readonly code: HandleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HandleError";
  }
}

/**
 * An agent works only while its person is an active member. Losing repo access removes their agents too, but a join that
 * was running at that moment can leave one behind.
 */
export async function requireMember(store: Store, agent: Agent): Promise<Agent> {
  if ((await store.getMembership(agent.userId, agent.projectKey))?.status !== "active") throw revokedError();
  return agent;
}

/** Why a handle that worked a moment ago has no agent any more: it left, was replaced, removed or lost access meanwhile. */
export async function goneError(store: Store, handle: string): Promise<HandleError> {
  const retired = await store.handleRetiredReason(handle);
  if (retired === "replaced") return replacedError();
  if (retired === "revoked") return revokedError();
  if (retired === "removed") return removedError();
  return new HandleError("HANDLE_UNKNOWN", "unknown handle; call join_project");
}

/** Resolves a handle for a call. The handle must belong to the user in the OAuth token, who must still be a member. */
export async function resolveHandle(store: Store, user: User, handle: string, now: Date): Promise<Agent> {
  const retired = await store.handleRetiredReason(handle);
  if (retired) throw await goneError(store, handle);
  const agent = await store.getAgentByHandle(handle);
  if (!agent) throw await goneError(store, handle);
  if (agent.userId !== user.id) throw new HandleError("HANDLE_NOT_YOURS", "this handle belongs to another user");
  if (agent.leaseExpiresAt <= now) throw new HandleError("HANDLE_EXPIRED", "handle lease expired; call join_project again with this handle as handle to stay the same agent");
  return requireMember(store, agent);
}

function replacedError(): HandleError {
  return new HandleError("HANDLE_REPLACED", "another session joined with the same agent name; join again or pick a different name");
}

export function removedError(): HandleError {
  return new HandleError("AGENT_REMOVED", "the hub's operator removed this agent from the project. Don't join again on your own: tell the user, who can ask whoever runs the hub");
}

export function revokedError(): HandleError {
  return new HandleError("ACCESS_REVOKED", "you no longer have access to this repo on its code host, or this hub no longer accepts the repo, so the hub removed you from the project");
}

export async function heartbeat(store: Store, user: User, handle: string, now = new Date()): Promise<Agent> {
  const agent = await resolveHandle(store, user, handle, now);
  const renewed = await store.updateAgent(agent.handle, { leaseExpiresAt: new Date(now.getTime() + HANDLE_LEASE_MS), lastSeen: now });
  if (!renewed) throw await goneError(store, handle);
  return renewed;
}

export async function leaveProject(store: Store, user: User, handle: string, now = new Date()): Promise<void> {
  const agent = await resolveHandle(store, user, handle, now);
  await store.retireHandle(agent.handle, "left");
  await store.deleteAgent(agent.handle);
}
