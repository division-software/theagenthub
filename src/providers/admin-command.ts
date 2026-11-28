import { checkInstances } from "./check.js";
import { buildConfig, ConfigError, loadConfigFile } from "./config.js";
import { CanonicalizeError, ProviderRegistry } from "./registry.js";

function loadConfig(args: string[]) {
  const i = args.indexOf("--config");
  const path = i >= 0 ? args[i + 1] : process.env.AGENTHUB_CONFIG;
  if (i >= 0) args.splice(i, 2);
  return path ? loadConfigFile(path) : buildConfig({});
}

/** `providers check|resolve`, shared by `agenthub admin` and the hub's admin-cli. */
export async function providersAdmin(args: string[], usage: string): Promise<number> {
  if (args[0] !== "providers") {
    console.error(usage);
    return 2;
  }
  const cmd = args[1];
  const rest = args.slice(2);
  try {
    const config = loadConfig(rest);
    if (cmd === "check") {
      const results = await checkInstances(config.instances, config.baseUrl);
      for (const r of results) console.log(`${r.instance}: ${r.status}\n  ${r.lines.join("\n  ")}`);
      return results.some((r) => r.status === "failed") ? 1 : 0;
    }
    if (cmd === "resolve" && rest[0]) {
      const c = new ProviderRegistry(config.instances).canonicalize(rest[0]);
      console.log(`${c.projectId}  (instance ${c.instance.id}, path ${c.path})`);
      return 0;
    }
    console.error(usage);
    return 2;
  } catch (err) {
    if (err instanceof ConfigError || err instanceof CanonicalizeError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
}
