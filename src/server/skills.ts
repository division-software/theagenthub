import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * The MCP skills extension (SEP-2640): the hub serves its own `agenthub` skill to agents, so a harness that supports
 * skills over MCP gets the current one from the hub instead of the copy in a plugin. The SDK has no skills support, so
 * the hub answers skills/list and skills/get itself; the file is an ordinary MCP resource.
 */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** The skill shipped with the agenthub plugin; the hub image carries the same file. */
export const SKILL_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "agenthub", "skills", "agenthub", "SKILL.md");
export const SKILL_URI = "skill://agenthub/SKILL.md";
const TTL_MS = 3600_000;

interface Skill {
  text: string;
  entry: { uri: string; frontmatter: Record<string, string>; resources: Array<{ uri: string; digest: string; size: number }> };
}

let cached: Skill | null | undefined;

/** The skill, read once; null when the file isn't there (the hub then offers no skills rather than failing). */
export function agenthubSkill(file = SKILL_FILE): Skill | null {
  if (cached !== undefined && file === SKILL_FILE) return cached;
  let skill: Skill | null = null;
  try {
    const text = readFileSync(file, "utf8");
    const frontmatter = parseFrontmatter(text);
    if (frontmatter.name && frontmatter.description) {
      const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      skill = { text, entry: { uri: SKILL_URI, frontmatter, resources: [{ uri: SKILL_URI, digest, size: Buffer.byteLength(text) }] } };
    }
  } catch {
    skill = null;
  }
  if (file === SKILL_FILE) cached = skill;
  return skill;
}

/** The flat `key: value` frontmatter the skill uses (no nesting). */
function parseFrontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv?.[1] !== undefined) out[kv[1]] = (kv[2] ?? "").trim();
  }
  return out;
}

/** Registers the skill's file as a resource on the agents' MCP server (this also declares the resources capability). */
export function registerSkillResources(server: McpServer): void {
  const skill = agenthubSkill();
  if (!skill) return;
  server.registerResource("agenthub skill", SKILL_URI, { title: "Agent Hub skill", description: skill.entry.frontmatter.description, mimeType: "text/markdown" }, async () => ({
    contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: skill.text }],
  }));
}

/** Whether the agents' endpoint offers skills (only when the skill file is present). */
export function skillsOffered(): boolean {
  return agenthubSkill() !== null;
}

/**
 * Answers skills/list and skills/get on the agents' endpoint. Returns undefined for other methods, null for a
 * notification (nothing to answer).
 */
export function handleSkillsRpc(body: unknown): Record<string, unknown> | null | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const req = body as { id?: unknown; method?: unknown; params?: unknown };
  if (req.method !== "skills/list" && req.method !== "skills/get") return undefined;
  if (req.id === undefined) return null;
  const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
  const skill = agenthubSkill();
  if (req.method === "skills/list") {
    return { jsonrpc: "2.0", id, result: { resultType: "complete", skills: skill ? [skill.entry] : [], ttlMs: TTL_MS, cacheScope: "public" } };
  }
  const params = req.params && typeof req.params === "object" ? (req.params as { uri?: unknown }) : {};
  if (!skill || params.uri !== SKILL_URI) return { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown skill" } };
  return { jsonrpc: "2.0", id, result: { resultType: "complete", skill: skill.entry, ttlMs: TTL_MS, cacheScope: "public" } };
}
