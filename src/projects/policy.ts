import { atLeast, type AccessLevel } from "../providers/types.js";
import type { Membership, Project } from "./store.js";

/**
 * Who may join a project.
 *
 * - Join needs write access by default (push on GitHub/Bitbucket, Developer+ on GitLab).
 * - A project admin can lower that to read, but never on a public repo: read access to a
 *   public repo is everyone, so it never grants a join there.
 * - Read-only users get in only with an admin invite (and still need read access).
 * - In `approval` mode a repo admin approves each new member.
 */

export type JoinDecision =
  | { kind: "allow"; role: Membership["role"]; source: Membership["source"] }
  | { kind: "pending" }
  | { kind: "deny"; code: "NO_REPO_ACCESS" | "INVITE_REQUIRED"; message: string };

export function decideJoin(args: {
  access: AccessLevel;
  project: Pick<Project, "isPublic" | "membershipMode" | "minAccess" | "projectId">;
  invited: boolean;
  existing?: Membership | undefined;
}): JoinDecision {
  const { access, project, invited, existing } = args;
  if (access === "none") {
    return { kind: "deny", code: "NO_REPO_ACCESS", message: `you have no access to ${project.projectId} on its code host` };
  }
  const role: Membership["role"] = access === "admin" ? "admin" : "member";
  const min: AccessLevel = project.isPublic ? "write" : project.minAccess;
  const byAccess = atLeast(access, min);
  if (!byAccess && !invited) {
    return {
      kind: "deny",
      code: "INVITE_REQUIRED",
      message: project.isPublic
        ? `${project.projectId} is public, so joining needs write access or an invite from a project admin`
        : `joining ${project.projectId} needs ${min} access or an invite from a project admin`,
    };
  }
  const source: Membership["source"] = byAccess ? "repo-access" : "invite";
  // Admins never wait for approval; neither do people already approved or invited.
  if (project.membershipMode === "approval" && role !== "admin" && !invited && existing?.status !== "active") {
    return { kind: "pending" };
  }
  return { kind: "allow", role, source };
}

/** Matches a project ID against allowlist patterns; `*` matches within one path segment, `**` across segments. */
export function allowlisted(projectId: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => globToRegExp(p.toLowerCase()).test(projectId));
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A trailing `/*` also covers nested GitLab groups: `gitlab.acme.internal/*` means everything on that host.
  if (glob.endsWith("/*")) re = re.slice(0, -"[^/]*".length) + ".+";
  return new RegExp(`^${re}$`);
}
