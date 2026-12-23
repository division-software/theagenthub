import { sanitizeLogin } from "../auth/store.js";
import type { Store } from "./store.js";

/**
 * The person's usernames on one code-host instance, from the hub's linked accounts. Undefined when the hub can't tell
 * (no sign-in, as in dev mode), which falls back to the hub login.
 */
export type UsernamesOn = (userId: string, instanceId: string) => Promise<string[] | undefined>;

/**
 * Whether a project's admin invited this person. An invite names a username on the project's code host, so it's checked
 * against the person's own accounts on that host: exactly, ignoring case, since `a.b`, `a_b` and `a-b` can be three
 * people. Invites from before that were stored spelled like a hub login (lowercase letters, digits and dashes); only
 * those also match a username with other characters by that spelling. An empty username never matches; with no usable
 * one, as in dev mode, the hub login is checked instead. Someone with no account on that host has no invite.
 */
export async function isInvited(store: Store, projectKey: string, instanceId: string, user: { id: string; login: string }, usernamesOn?: UsernamesOn): Promise<boolean> {
  const all = usernamesOn ? await usernamesOn(user.id, instanceId) : undefined;
  const names = all?.map((n) => n.trim().toLowerCase()).filter((n) => n !== "");
  if (all === undefined || (all.length > 0 && names!.length === 0)) return store.hasInvite(projectKey, user.login);
  for (const name of names!) {
    if (await store.hasInvite(projectKey, name)) return true;
    // An older invite can't have a dot or underscore, so such a username is matched by its sanitized spelling, unless
    // nothing of it is left (sanitizeLogin would call that "user").
    if (/^[a-z0-9-]*$/.test(name) || !/[a-z0-9]/.test(name)) continue;
    if (await store.hasOldInvite(projectKey, sanitizeLogin(name))) return true;
  }
  return false;
}
