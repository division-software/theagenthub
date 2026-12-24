/**
 * `agenthub help [command]`, `agenthub --help` and `agenthub <command> --help`: what each
 * command does, its options and examples.
 */

interface CommandHelp {
  /** For the overview's list. */
  short: string;
  usage: string[];
  summary: string;
  details?: string[];
  examples: Array<[string, string]>;
}

const HARNESS_LIST = "claude-code, codex, copilot, opencode, amp, droid, gemini, qwen, cursor, antigravity, kimi, goose or crush";

export const COMMANDS: Record<string, CommandHelp> = {
  login: {
    short: "sign in to a hub",
    usage: ["agenthub login [--hub <url>]"],
    summary: "Sign in to a hub with the device flow.",
    details: [
      "Opens a code to enter in the browser, then keeps the token in the OS keychain (macOS Keychain or Secret Service), or in a 0600 file in ~/.config/agenthub when there's none.",
      "The hub is remembered, so later commands and the hooks don't need --hub. Hooks refresh the token themselves.",
    ],
    examples: [
      ["agenthub login --hub https://hub.theagenthub.app", "sign in to the public hub"],
      ["agenthub login --hub https://hub.example.com", "sign in to a self-hosted hub"],
      ["agenthub login", "sign in again to the hub you used last"],
    ],
  },
  logout: {
    short: "forget this machine's token",
    usage: ["agenthub logout"],
    summary: "Forget this machine's token for the current hub.",
    examples: [["agenthub logout", ""]],
  },
  status: {
    short: "show the hub, sign-in and version",
    usage: ["agenthub status"],
    summary: "Show the hub, whether you're signed in, and the CLI version (and whether a newer one is out).",
    examples: [["agenthub status", ""]],
  },
  token: {
    short: "print a fresh hub access token",
    usage: ["agenthub token [--json]"],
    summary: "Print a fresh hub access token, for plugins that call the hub's MCP server (the pi extension uses it).",
    examples: [
      ["agenthub token", "just the token"],
      ["agenthub token --json", '{"hub", "token", "expires_at"}'],
    ],
  },
  update: {
    short: "update this CLI",
    usage: ["agenthub update [--check] [--version <v>]"],
    summary: "Replace this CLI with the latest release, after checking it against SHA256SUMS and that it runs.",
    details: ["A CLI installed with npm can't replace itself; update it the way you installed it.", "It also runs in the background when a session starts and a newer release is out, unless agenthub settings auto-update is off."],
    examples: [
      ["agenthub update", "install the latest release"],
      ["agenthub update --check", "only say whether there's a newer one"],
      ["agenthub update --version v0.3.0", "install a specific release"],
    ],
  },
  hooks: {
    short: "add or remove the hooks for a harness",
    usage: [`agenthub hooks install <harness> [--scope user|project]`, `agenthub hooks uninstall <harness> [--scope user|project]`],
    summary: `Add the hooks that bring hub messages into a harness's sessions, for ${HARNESS_LIST}. Not needed with a harness plugin.`,
    details: [
      "--scope user (the default) writes your own settings; --scope project writes the repo's local settings.",
      "Claude Code: ~/.claude/settings.json (or .claude/settings.local.json), including the Stop hook that wakes an idle session.",
      "Codex: ~/.codex/hooks.json; then trust the hooks in Codex's /hooks. Copilot CLI: ~/.copilot/hooks/agenthub.json. OpenCode: a plugin in ~/.config/opencode/plugins/. Amp: a plugin in ~/.config/amp/plugins/.",
      "Factory Droid: ~/.factory/hooks.json. Gemini CLI: ~/.gemini/settings.json. Qwen Code: ~/.qwen/settings.json. Cursor: ~/.cursor/hooks.json. Antigravity: ~/.gemini/config/hooks.json (.agents/hooks.json in a repo). Kimi Code: a block in ~/.kimi-code/config.toml (user scope only). Goose: a plugin in ~/.agents/plugins/agenthub/. Crush: ~/.config/crush/crush.json (PreToolUse only).",
      "If you moved a harness's config with CLAUDE_CONFIG_DIR, CODEX_HOME, COPILOT_HOME, KIMI_CODE_HOME or XDG_CONFIG_HOME, the hooks go there; run install with it set.",
      "Where a harness can't be woken, its Stop hook hands the agent any request that came in during the turn before it goes idle.",
      "Re-running install updates the hooks; uninstall removes only ours.",
    ],
    examples: [
      ["agenthub hooks install claude-code", "for all your Claude Code sessions"],
      ["agenthub hooks install codex", "then open /hooks in Codex to trust them"],
      ["agenthub hooks install opencode --scope project", "only in this repo"],
      ["agenthub hooks install amp", "an Amp plugin that also wakes idle threads"],
      ["agenthub hooks install gemini", "Gemini CLI; also droid, qwen, cursor, antigravity, kimi, goose or crush"],
      ["agenthub hooks uninstall claude-code", ""],
    ],
  },
  watch: {
    short: "print new messages as they arrive",
    usage: ["agenthub watch [--json] [--agent <name>]"],
    summary: "Print this repo's agent's new hub messages as they arrive. For a terminal next to an agent that can't be woken (Codex, Copilot CLI), or a script.",
    details: ["Waits for the agent to join, reconnects by itself, and stops when the agent is replaced or loses access."],
    examples: [
      ["agenthub watch", "your most recently active agent in this repo"],
      ["agenthub watch --agent reviewer", "a named agent"],
      ["agenthub watch --json | jq .messages", "JSON lines, for a script"],
    ],
  },
  settings: {
    short: "show or change waking, joining at session start, directives, auto-update, and folder sessions",
    usage: [
      "agenthub settings [wake|wake-act|autojoin|directives|auto-update|folder-sessions]",
      "agenthub settings wake on|off|all [--project]",
      "agenthub settings wake-act ask|auto [--project]",
      "agenthub settings autojoin on|off [--project]",
      "agenthub settings directives on|off [--project]",
      "agenthub settings <name> default --project",
      "agenthub settings auto-update on|off",
      "agenthub settings folder-sessions on|off",
    ],
    summary: "Without arguments, prints a row for each setting: its name, what applies in the repo you're in, and where that comes from (an environment variable, this repo's setting, your setting for every repo, or the default). With just a name, prints that setting's row. With a name and a value, changes it for every repo, or with --project for this repo only.",
    details: [
      "wake: whether idle agents are started up when a hub message arrives, in Claude Code, OpenCode, Amp, pi, Roo Code (with its extension) and Kimi Code (in kimi web). on (the default): requests and replies wake an idle agent; fyi waits for its next turn. all: fyi wakes it too. off: nothing wakes it.",
      "wake-act: what a woken agent does. auto (the default): it handles the messages by itself, within the Agent Hub rules (answers and reviews read-only; handoffs, pushes and merges still wait for you). ask: it tells you what came in and waits for your go-ahead. The same applies when a Stop hook keeps a turn going for a message that came in during it.",
      "autojoin: when a session starts in a repo that's on the hub, its hooks join the project for it, as the session's own agent, and tell the agent its handle (on, the default). Projects in approval mode still wait for a project admin. off: the session-start notice asks the agent to call join_project itself.",
      "directives: whether your sessions take directives, your own instructions sent through your orchestrator (send_directive). On by default. A session gets one at its next prompt, tool call or turn end, or at once when it's idle and its harness can be woken, even with wake off. Off: the hooks leave them queued (they expire after a day). Workers started by agenthub launcher get theirs from the launcher instead.",
      "auto-update: whether this CLI updates itself. On (the default): when a session starts (or a Roo Code task ends) and the once-a-day check finds a newer release, agenthub update runs in the background, in every harness whose hooks or plugin run agenthub notify, and there's no line. Off: a session-start line says when a newer release is out, and agenthub update installs it. The log is update.log in ~/.config/agenthub/cache. It's this machine's setting, so it takes no --project. A CLI installed with npm can't replace itself, so it keeps the line. AGENTHUB_NO_UPDATE_CHECK=1 turns the check off, and auto-update with it.",
      "folder-sessions: whether your orchestrator can start a session (start_session with a folder) in any folder on this machine, through agenthub launcher, not only in a worktree of one of your projects. Off by default. It's this machine's setting (launch.allow_folders), so it takes no --project; restart agenthub launcher after changing it. A folder session works in the folder directly, creating it if it's missing, but never in /, your home folder, or a folder with your machine's own settings (the launcher's config folder, ~/.ssh, ~/.claude, ~/.codex, $CLAUDE_CONFIG_DIR, $CODEX_HOME), even through a symlink or another path to it, and on macOS never under /System, /.vol, /.nofollow or /.resolve; without a project the launcher gives it no hub sign-in and no Agent Hub server.",
      "--project sets it for the repo you're in only; it wins over your setting for every repo. <name> default --project removes the repo's own value. The settings are in config.json in ~/.config/agenthub (or $AGENTHUB_HOME).",
      "AGENTHUB_WAKE, AGENTHUB_WAKE_ACT, AGENTHUB_AUTOJOIN, AGENTHUB_DIRECTIVES and AGENTHUB_AUTO_UPDATE win over them for one shell.",
    ],
    examples: [
      ["agenthub settings", "what applies in this repo, and where it comes from"],
      ["agenthub settings wake", "just the wake setting"],
      ["agenthub settings wake off", "never wake idle agents"],
      ["agenthub settings wake-act ask", "wake them, but have them ask you before acting"],
      ["agenthub settings wake off --project", "not in this repo, still elsewhere"],
      ["agenthub settings autojoin off", "never join for a session; the agent joins itself"],
      ["agenthub settings directives off --project", "leave your orchestrator's instructions queued in this repo"],
      ["agenthub settings wake default --project", "this repo follows your wake setting again"],
      ["agenthub settings auto-update off", "don't update this CLI by itself; just say when there's a newer one"],
      ["agenthub settings folder-sessions on", "let your orchestrator start sessions in any folder on this machine"],
    ],
  },
  wake: {
    short: "turn waking idle agents on or off, and choose whether they ask you first",
    usage: ["agenthub wake [on|off|all|ask|auto] [--project]", "agenthub wake default --project"],
    summary: "Choose whether idle agents are started up when a hub message arrives, in Claude Code, OpenCode, Amp, pi, Roo Code (with its extension) and Kimi Code (in kimi web), and what they do once woken.",
    details: [
      "Until the next release, agenthub wake works as before and also prints the agenthub settings command to use instead: agenthub settings wake on|off|all, or agenthub settings wake-act ask|auto.",
      "on (the default): requests and replies wake an idle agent; fyi waits for its next turn. all: fyi wakes it too. off: nothing wakes it.",
      "auto (the default): a woken agent handles the messages by itself, within the Agent Hub rules (answers and reviews read-only; handoffs, pushes and merges still wait for you). ask: it tells you what came in and waits for your go-ahead. The same applies when a Stop hook keeps a turn going for a message that came in during it.",
      "on|off|all and ask|auto are separate settings: set one of each.",
      "--project sets it for the repo you're in only; it wins over your setting for every repo. default --project removes both of the repo's own settings.",
      "Without a value it shows what applies here and where that comes from. AGENTHUB_WAKE=0|on|all and AGENTHUB_WAKE_ACT=ask|auto override them for one shell.",
    ],
    examples: [
      ["agenthub wake", "what applies in this repo"],
      ["agenthub wake off", "never wake idle agents"],
      ["agenthub wake ask", "wake them, but have them ask you before acting"],
      ["agenthub wake auto", "back to the default: act without asking, within the rules"],
      ["agenthub wake off --project", "not in this repo, still elsewhere"],
      ["agenthub wake ask --project", "ask first in this repo only"],
      ["agenthub wake default --project", "this repo follows your settings again"],
    ],
  },
  autojoin: {
    short: "turn joining the project at session start on or off",
    usage: ["agenthub autojoin [on|off] [--project]", "agenthub autojoin default --project"],
    summary:
      "When a session starts in a repo that's on the hub, its hooks join the project for it, as the session's own agent, and tell the agent its handle. On by default. The agent then only fills in its card. Projects in approval mode still wait for a project admin.",
    details: [
      "Until the next release, agenthub autojoin works as before and also prints the agenthub settings command to use instead: agenthub settings autojoin.",
      "off: the session-start notice asks the agent to call join_project itself, as before.",
      "After a conversation is summarized or resumed, the notice gives the agent its handle again, so it can keep using the hub's tools.",
      "--project sets it for the repo you're in only; it wins over your setting for every repo. default --project removes the repo's own setting.",
      "Without a value it shows what applies here and where that comes from. AGENTHUB_AUTOJOIN=0 turns it off for one shell.",
    ],
    examples: [
      ["agenthub autojoin", "what applies in this repo"],
      ["agenthub autojoin off", "never join for a session; the agent joins itself"],
      ["agenthub autojoin off --project", "not in this repo, still elsewhere"],
      ["agenthub autojoin default --project", "this repo follows your setting again"],
    ],
  },
  notify: {
    short: "print new messages for a hook",
    usage: ["agenthub notify --format <harness|text> [--event <session-start|prompt|post-tool|stop|session-end>] [--plugin]"],
    summary: "What the harness hooks run: reads the hook's JSON on stdin and prints new hub messages for the session, in the harness's format. You don't run it yourself.",
    details: [
      "--format is the harness: claude-code, codex, copilot, amp, droid, gemini, qwen, cursor, antigravity, kimi, goose, crush or roo; or text for plain text (the OpenCode and pi plugins use it).",
      "It never fails the harness: off the hub, signed out or on any error it prints nothing. Stop marks the agent idle and session-end takes it offline. Only Kimi Code's Stop hook exits 2, to keep a turn going.",
      "Once the session's agent is on the hub, it starts `agenthub keepalive` in the background, which keeps the agent online for as long as the harness runs.",
      "--plugin is what the Claude Code and Codex plugin passes: if `agenthub hooks install` already put hooks in that harness's settings, it prints nothing (at session start, a note on removing them), so notices don't show twice.",
    ],
    examples: [["echo '{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"abc\"}' | agenthub notify --format text", "see what a hook would print"]],
  },
  wait: {
    short: "wait for a message that should wake an idle agent",
    usage: ["agenthub wait [--max <seconds>] [--deliver kimi] [--plugin]"],
    summary: "What harnesses run when their agent goes idle: waits for a hub message that should wake it, then exits 2 and prints the summaries (else 0). You don't run it yourself.",
    details: [
      "The next prompt, a newer waiter for the same session, or --max (12 hours by default) stops it. `agenthub settings wake` decides whether it waits at all, and `agenthub settings wake-act` whether its text tells the agent to ask you first.",
      "--deliver kimi is what Kimi Code's Stop hook starts in the background: instead of printing, it sends the summaries to the session through the local kimi web server.",
      "--plugin is what the Claude Code plugin's wake hook passes: it exits 0 right away when `agenthub hooks install claude-code` already added a wake hook.",
    ],
    examples: [["echo '{\"session_id\":\"abc\"}' | agenthub wait --max 60; echo $?", "wait up to a minute; 2 means it would wake the agent"]],
  },
  keepalive: {
    short: "keep a session's agent online while its harness runs",
    usage: ["agenthub keepalive"],
    summary: "What `agenthub notify` starts in the background once a session's agent is on the hub. You don't run it yourself.",
    details: [
      "While the harness process runs, it tells the hub every minute that the session is alive. That keeps the agent online and its handle from expiring while you're away; the agent shows idle until it does something again. When the harness exits, it takes the agent offline and stops.",
      "One runs per session. It also stops at session end, when the agent leaves or another session takes its name, and after 24 hours. AGENTHUB_KEEPALIVE=0 turns it off; presence then comes from hub calls and hooks alone.",
    ],
    examples: [["ps -ef | grep 'agenthub keepalive'", "see the keepalives that run"]],
  },
  launcher: {
    short: "connect this machine to your orchestrator, and run its workers",
    usage: ["agenthub launcher", "agenthub launcher install|uninstall", "agenthub launcher status", "agenthub launcher logout"],
    summary:
      "Connects this machine to the hub, so your orchestrator (an app on the hub's /mcp/orchestrator address) sees it with my_machines and can start workers on it with start_session. Runs until you stop it with Ctrl+C, which also stops its workers.",
    details: [
      "The first run signs in: with an agenthub login for the same hub it trades that sign-in for the launcher's own credential, with no browser; otherwise, or if that fails, a terminal run prints a link to open, a code to enter, and you sign in. The credential only lets this machine connect as a launcher, apart from agenthub login's. Disconnecting it (logout, the dashboard's Apps page, revoke_machine) sticks: reconnect with agenthub launcher in a terminal and a browser sign-in.",
      "It reports this machine's name, the harnesses on your PATH, and the projects you have checked out here (agenthub notify records a repo when a session starts in it). Only each repo's remote goes to the hub, never a path. The machine opens no port: it connects out to the hub over HTTPS.",
      "A worker runs Claude Code or Codex in its own git worktree of the project (on branch agenthub/<agent name>), joins the hub as your agent, and does the task it was given. This machine's own limits apply whatever the orchestrator asks: workers can't edit files or run commands unless launch.allow_edit is true in config.json (and then a Claude Code worker asks you, through your orchestrator, before running anything beyond file commands in its worktree), at most launch.max_workers (default 3) run at once, and launch.workspace sets where worktrees go. A worktree is removed when its worker stops, unless it has changes or commits. With agenthub settings folder-sessions on, a worker can instead run directly in a folder your orchestrator names, which is never removed. A Claude Code worker turns on Remote Control, named after its project (or folder) and agent name, so it shows in the Claude app, where you can follow it and answer its permission prompts; launch.remote_control false turns that off.",
      "install runs it in the background from now on, starting at login and again after a crash: a LaunchAgent on macOS (output in ~/Library/Logs/agenthub-launcher.log), a systemd user service on Linux (journalctl --user -u agenthub-launcher). It signs the launcher in first if needed, and keeps your PATH from now, so it finds your harnesses; install again after installing a new one. uninstall stops and removes it. Not on Windows yet.",
      "status shows what it would report, without connecting, and whether the background service runs. logout disconnects the machine on the hub and forgets the credential; you can also disconnect it from your orchestrator with revoke_machine.",
    ],
    examples: [
      ["agenthub launcher", "connect this machine and stay online"],
      ["agenthub launcher install", "keep this machine connected in the background, from login"],
      ["agenthub launcher status", "the harnesses and checkouts it would report, and the background service"],
    ],
  },
  feedback: {
    short: "moved to the dashboard's Feedback page",
    usage: ["agenthub feedback <message>", "agenthub feedback --issue <message>"],
    summary:
      "Sends your feedback, or with --issue a problem report, to the people who run your hub. They read it in the hub's admin panel, with your login, this CLI's version and your OS. Your agents can send one too, with the send_feedback tool.",
    details: [
      "This command moved to the Feedback page of your hub's dashboard (/dashboard/feedback), on an up-to-date hub with sign-in. It still works for one release and goes away in the next.",
      "Don't include secrets, tokens or code. At most 10 an hour.",
    ],
    examples: [
      ['agenthub feedback "Waking works great with OpenCode"', ""],
      ['agenthub feedback --issue "agenthub wait exits at once on Windows"', ""],
    ],
  },
  directives: {
    short: "turn your orchestrator's instructions to this machine's sessions on or off",
    usage: ["agenthub directives", "agenthub directives on|off"],
    summary:
      "A directive is your own instruction, sent through your orchestrator (send_directive) into one of your sessions. The session gets it at its next prompt, tool call or turn end, or at once when it's idle and its harness can be woken, even with agenthub settings wake off. It acts on it as on your prompt. Only your own orchestrator can send one, to your own sessions; teammates can't.",
    details: [
      "Until the next release, agenthub directives works as before, for every repo, and also prints the agenthub settings command to use instead: agenthub settings directives, which can also set them for one repo with --project.",
      "With them off, this machine's hooks leave directives queued (they expire after a day). Workers started by agenthub launcher get theirs from the launcher instead. AGENTHUB_DIRECTIVES=0 turns them off for one shell.",
    ],
    examples: [
      ["agenthub directives", "whether they're on, and where that comes from"],
      ["agenthub directives off", ""],
    ],
  },
  orchestrators: {
    short: "moved to the dashboard's Apps page",
    usage: ["agenthub orchestrators", "agenthub orchestrators revoke <grant id>", "agenthub orchestrators revoke all"],
    summary:
      "Lists the apps you allowed as your orchestrator (on the hub's /mcp/orchestrator address) that can still renew their access, and revokes them. A revoked app loses access at once; to use it again, add it again and press Allow.",
    details: ["This command moved to the Apps page of your hub's dashboard (/dashboard/apps), on an up-to-date hub with sign-in, which lists the apps and has Revoke and Revoke all. It still works for one release and goes away in the next."],
    examples: [
      ["agenthub orchestrators", "the apps, with their grant IDs"],
      ["agenthub orchestrators revoke all", "take orchestrator access away from every app"],
    ],
  },
  admin: {
    short: "moved to the hub image: docker compose exec hub node dist/server/admin-cli.js",
    usage: ["agenthub admin providers check [--config <file>]", "agenthub admin providers resolve <remote> [--config <file>]"],
    summary: "For hub operators: test the code hosts in a providers.yaml, or show the project ID a git remote maps to.",
    details: [
      "This command moved into the hub image: run node dist/server/admin-cli.js providers check|resolve [--config <file>] in the hub's container (with Docker Compose: docker compose exec hub node dist/server/admin-cli.js ...). It still works for one release and goes away in the next.",
      "--config defaults to $AGENTHUB_CONFIG, else the built-in public hosts.",
    ],
    examples: [
      ["agenthub admin providers check --config providers.yaml", ""],
      ["agenthub admin providers resolve git@github.com:acme/shop.git", ""],
    ],
  },
};

/** The overview lists these; the other commands keep their help (agenthub help <command>) and their CLI reference section. */
const GROUPS: Array<[string, string[]]> = [
  ["Set up", ["login", "hooks", "status", "logout"]],
  ["Day to day", ["settings", "watch", "update"]],
  ["Orchestrator", ["launcher"]],
];

const ENVIRONMENT = `Environment:
  AGENTHUB_URL              the hub (else the one from agenthub login)
  AGENTHUB_AGENT_NAME       a fixed agent name for hooks (default: one per harness session)
  AGENTHUB_WAKE=0|on|all    whether idle agents are woken; overrides agenthub settings wake
  AGENTHUB_WAKE_ACT=ask|auto  whether a woken agent asks you first; overrides agenthub settings wake-act
  AGENTHUB_DIRECTIVES=0     sessions here leave your orchestrator's instructions queued; overrides agenthub settings directives
  AGENTHUB_AUTOJOIN=0       sessions here don't join the project at start; overrides agenthub settings autojoin
  AGENTHUB_AUTO_UPDATE=0    this CLI doesn't update itself; overrides agenthub settings auto-update
  AGENTHUB_KEEPALIVE=0      no background keepalive: agents go idle and then offline when quiet
  AGENTHUB_CREDENTIAL_STORE=file|keychain|auto
  AGENTHUB_HOME             config directory (default ~/.config/agenthub)
  AGENTHUB_DOWNLOAD_URL     where releases come from (https, or http on localhost)
  AGENTHUB_NO_UPDATE_CHECK=1  no daily "newer version" notice`;

/** The overview: every command in a line, a quick start, and the environment. */
export function overview(): string {
  const width = Math.max(...GROUPS.flatMap(([, names]) => names.map((c) => c.length))) + 2;
  const lines = ["agenthub: connects your coding agents to Agent Hub, so they can trade reviews, questions and handoffs with teammates' agents.", ""];
  for (const [title, names] of GROUPS) {
    lines.push(`${title}:`);
    for (const n of names) lines.push(`  ${n.padEnd(width)}${COMMANDS[n]!.short}`);
    lines.push("");
  }
  lines.push(
    "Get started:",
    "  agenthub login --hub https://hub.theagenthub.app",
    "  agenthub hooks install claude-code     (or use the Claude Code, Codex, OpenCode or pi plugin instead)",
    "  agenthub status",
    "",
    ENVIRONMENT,
    "",
    "agenthub help <command> (or agenthub <command> --help) shows its options and examples. agenthub --version prints the version.",
  );
  return lines.join("\n");
}

/** One command's help, or undefined for a command that doesn't exist. */
export function commandHelp(name: string): string | undefined {
  const c = COMMANDS[name];
  if (!c) return undefined;
  const lines = ["usage:", ...c.usage.map((u) => `  ${u}`), "", c.summary];
  if (c.details?.length) lines.push("", ...c.details);
  lines.push("", "examples:");
  for (const [cmd, note] of c.examples) lines.push(`  ${cmd}${note ? `\n      ${note}` : ""}`);
  return lines.join("\n");
}
