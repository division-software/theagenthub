import { providersAdmin } from "../providers/admin-command.js";

/** `agenthub admin providers check|resolve`: kept one more release; it now lives in the hub image. */
export async function admin(args: string[], usage: string): Promise<number> {
  console.error(
    "run it on the hub, in its container: node dist/server/admin-cli.js providers check|resolve (with Docker Compose: docker compose exec hub node dist/server/admin-cli.js providers check|resolve)",
  );
  return providersAdmin(args, usage);
}
