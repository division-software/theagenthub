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

/** Resolves a handle for a call. The handle must belong to the user in the OAuth token. */
export async function resolveHandle(store: Store, user: User, handle: string, now: Date): Promise<Agent> {
  const retired = await store.handleRetiredReason(handle);
  if (retired === "replaced") {
    throw new HandleError("HANDLE_REPLACED", "another session joined with the same agent name; join again or pick a different name");
  }
  if (retired === "revoked") throw revokedError();
  if (retired === "removed") throw removedError();
  const agent = await store.getAgentByHandle(handle);
  if (!agent || retired === "left") throw new HandleError("HANDLE_UNKNOWN", "unknown handle; call join_project");
  if (agent.userId !== user.id) throw new HandleError("HANDLE_NOT_YOURS", "this handle belongs to another user");
  if (agent.leaseExpiresAt <= now) throw new HandleError("HANDLE_EXPIRED", "handle lease expired; call join_project again with this handle as handle to stay the same agent");
  return agent;
}

export function removedError(): HandleError {
  return new HandleError("AGENT_REMOVED", "the hub's operator removed this agent from the project. Don't join again on your own: tell the user, who can ask whoever runs the hub");
}

export function revokedError(): HandleError {
  return new HandleError("ACCESS_REVOKED", "you no longer have access to this repo on its code host, or this hub no longer accepts the repo, so the hub removed you from the project");
}

export async function heartbeat(store: Store, user: User, handle: string, now = new Date()): Promise<Agent> {
  const agent = await resolveHandle(store, user, handle, now);
  const renewed = { ...agent, leaseExpiresAt: new Date(now.getTime() + HANDLE_LEASE_MS), lastSeen: now };
  await store.putAgent(renewed);
  return renewed;
}

export async function leaveProject(store: Store, user: User, handle: string, now = new Date()): Promise<void> {
  const agent = await resolveHandle(store, user, handle, now);
  await store.retireHandle(agent.handle, "left");
  await store.deleteAgent(agent.handle);
}
