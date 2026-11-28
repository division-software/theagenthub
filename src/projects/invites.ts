import { sanitizeLogin } from "../auth/store.js";
import type { Store } from "./store.js";

/**
 * The person's usernames on one code-host instance, from the hub's linked accounts. Undefined when the hub can't tell
 * (no sign-in, as in dev mode), which falls back to the hub login.
 */
export type UsernamesOn = (userId: string, instanceId: string) => Promise<string[] | undefined>;

/**
 * Whether a project's admin invited this person. An invite names a login on the project's code host, stored the way a
 * hub login is spelled (lowercase letters, digits and dashes), so it's checked against the person's own accounts on
 * that host: first their username lowercased as it is, and only for a username with other characters (`a.b`, `a_b`),
 * in the spelling the invite was stored in. An empty username never matches; with no usable one, as in dev mode, the
 * hub login is checked instead. Someone with no account on that host has no invite.
 */
export async function isInvited(store: Store, projectKey: string, instanceId: string, user: { id: string; login: string }, usernamesOn?: UsernamesOn): Promise<boolean> {
  const all = usernamesOn ? await usernamesOn(user.id, instanceId) : undefined;
  const names = all?.map((n) => n.trim().toLowerCase()).filter((n) => n !== "");
  if (all === undefined || (all.length > 0 && names!.length === 0)) return store.hasInvite(projectKey, user.login);
  for (const name of names!) {
    if (await store.hasInvite(projectKey, name)) return true;
    // Stored invites can't have a dot or underscore, so such a username is matched by its sanitized spelling, unless
    // nothing of it is left (sanitizeLogin would call that "user").
    if (/^[a-z0-9-]*$/.test(name) || !/[a-z0-9]/.test(name)) continue;
    if (await store.hasInvite(projectKey, sanitizeLogin(name))) return true;
  }
  return false;
}
