import { pathToFileURL } from "node:url";
import { providersAdmin } from "../providers/admin-command.js";

const USAGE = `usage: node dist/server/admin-cli.js providers check [--config <file>]
       node dist/server/admin-cli.js providers resolve <remote> [--config <file>]
--config defaults to $AGENTHUB_CONFIG, else the built-in public hosts.`;

/** Operator commands that run inside the hub image. */
export function adminCli(args: string[]): Promise<number> {
  return providersAdmin(args, USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  adminCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: Error) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
