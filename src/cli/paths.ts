import { homedir } from "node:os";
import { join } from "node:path";

/** `$AGENTHUB_HOME`, else `$XDG_CONFIG_HOME/agenthub`, else `~/.config/agenthub`. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTHUB_HOME) return env.AGENTHUB_HOME;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agenthub");
}

export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "cache");
}
