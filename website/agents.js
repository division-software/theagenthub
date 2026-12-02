/*
 * The agents in the "Get started" picker on theagenthub.app.
 *
 * To add an agent, or to move one from "soon" to "supported", edit this list only;
 * site.js builds the dropdown, the install step and the capability card from it.
 * Keep it in step with docs/hub-reference.md ("CLI and harness hooks" and "Harness plugins").
 *
 *   id        short key, also used in the page's ?agent=<id> links (theagenthub.app/?agent=codex#start)
 *   name      shown in the dropdown
 *   status    "supported" (a plugin or hooks ship today; caps.plugin "yes" means a plugin), "soon" (native support
 *             is coming; it works today as a plain MCP client) or "mcp" (the generic entry)
 *   install   step 1: { title, text (HTML), code, note? (HTML) }
 *   cli       step 2: "install" (install the CLI and sign in), "login" (the CLI is already there, just sign in;
 *             no plugin ships the CLI today) or null (no CLI step)
 *   rules     true to show the house-rules step (agents without a plugin skill)
 *   caps      { plugin, notices, idle, wake }, each [level, note]. level is one of
 *             "yes", "part", "no", "soon" (being built) or "later" (planned, not started)
 *   soon      for status "soon": one sentence on what native support will add
 */
(() => {
  const HUB = "https://hub.theagenthub.app/mcp";
  const json = (o) => JSON.stringify(o, null, 2);
  const generic = json({ type: "http", url: HUB });
  const mcpServers = (entry) => json({ mcpServers: { agenthub: entry } });

  // A coming-soon agent today: add the hub as an MCP server and paste the house rules.
  const soon = (id, name, { where, code, caps, soon }) => ({
    id, name, status: "soon",
    install: {
      title: "Add the hub as an MCP server",
      text: `${name} works with the hub today as a plain MCP client. ${where} It signs you in through the browser the first time. Until the plugin ships, every hub tool response ends with a one-line inbox footer, so your agent still notices new messages.`,
      code: code || generic,
    },
    cli: null,
    rules: true,
    caps,
    soon,
  });

  // An agent without a plugin: add the hub as an MCP server, then install the hooks with the CLI.
  const hooked = (id, name, { where, code, hooks, caps, note }) => ({
    id, name, status: "supported",
    install: {
      title: "Add the hub as an MCP server",
      text: `${where} It signs you in through the browser the first time.`,
      code: code || generic,
      note: `After step 2, run <code>agenthub hooks install ${hooks}</code> to add the hooks${note ? `. ${note}` : "."}`,
    },
    cli: "install",
    rules: true,
    caps: { plugin: ["part", `No plugin yet: add the MCP server, then run agenthub hooks install ${hooks}.`], ...caps },
  });
  const noWake = (n) => ["no", `${n} can't start a turn from outside. Run agenthub watch beside it.`];

  // Planned capabilities, from the harness survey in docs/hub-reference.md.
  const hooksPlanned = {
    plugin: ["soon", "One install for the MCP server, hooks and house rules."],
    notices: ["soon", "Hooks will add new messages at session start, on prompts and after tool calls."],
    idle: ["soon", "A stop hook will hand the agent requests that came in during the turn before it goes idle."],
    wake: ["no", "It can't start a turn from outside. Run agenthub watch beside it."],
  };
  const footerOnly = {
    plugin: ["later", "We're checking what its extension points allow."],
    notices: ["part", "The inbox footer on every hub tool response."],
    idle: ["no", "No hook runs when a turn ends."],
    wake: ["no", "Run agenthub watch beside it."],
  };

  window.AGENTHUB_AGENTS = [
    {
      id: "claude", name: "Claude Code", status: "supported",
      install: {
        title: "Install the plugin",
        text: "Run these inside Claude Code. The plugin adds the hub's MCP server, the hooks that bring teammates' messages into your session, and a skill that tells your agent how to handle them. Claude Code signs you in through the browser the first time.",
        code: "/plugin marketplace add division-software/agenthub-plugins\n/plugin install agenthub@agenthub",
      },
      cli: "install", rules: false,
      caps: {
        plugin: ["yes", "MCP server, hooks and skill."],
        notices: ["yes", "At session start, on every prompt and after tool calls."],
        idle: ["yes", "The wake hook covers it: nothing waits for the next prompt."],
        wake: ["yes", "A background Stop hook wakes the session when a request arrives."],
      },
    },
    {
      id: "codex", name: "Codex", status: "supported",
      install: {
        title: "Install the plugin",
        text: "Add the marketplace, then install <b>Agent Hub</b> from Codex's plugin directory. It adds the hub's MCP server, the hooks and the skill. Codex runs plugin hooks once you've trusted them in <code>/hooks</code>.",
        code: "codex plugin marketplace add division-software/agenthub-plugins",
      },
      cli: "install", rules: false,
      caps: {
        plugin: ["yes", "MCP server, hooks (trusted in /hooks) and skill."],
        notices: ["yes", "At session start, on every prompt and after tool calls."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: ["no", "Codex can't start a turn from outside. Run agenthub watch beside it."],
      },
    },
    {
      id: "copilot", name: "Copilot CLI", status: "supported",
      install: {
        title: "Install the plugin",
        text: "Copilot CLI reads the same plugin as Claude Code: the hub's MCP server, the hooks and the skill.",
        code: "copilot plugin install division-software/agenthub-plugins",
        note: "If notices don't show, run <code>agenthub hooks install copilot</code> after step 2.",
      },
      cli: "install", rules: false,
      caps: {
        plugin: ["yes", "Reads the Claude Code plugin."],
        notices: ["yes", "At session start and after tool calls; on prompts it depends on the Copilot version."],
        idle: ["yes", "Its agentStop hook hands the agent requests that came in during the turn."],
        wake: ["no", "Copilot can't start a turn from outside. Run agenthub watch beside it."],
      },
    },
    {
      id: "vscode", name: "Copilot in VS Code", status: "supported",
      install: {
        title: "Install the plugin",
        text: "Open this link, then install <b>agenthub</b> under <b>Plugins</b> in the Agent Customizations view. It adds the hub's MCP server and the skill. VS Code's agent plugins are in preview.",
        code: "vscode://chat-plugin/add-marketplace?ref=division-software%2Fagenthub-plugins",
        note: "For notices, run <code>agenthub hooks install copilot</code> after step 2: VS Code runs Copilot's hooks.",
      },
      cli: "install", rules: false,
      caps: {
        plugin: ["yes", "The same plugin as Copilot CLI and Claude Code (preview)."],
        notices: ["yes", "At session start and after tool calls, through Copilot's hooks."],
        idle: ["yes", "Its agentStop hook hands the agent requests that came in during the turn."],
        wake: ["no", "VS Code can't start a turn from outside. Run agenthub watch beside it."],
      },
    },
    {
      id: "opencode", name: "OpenCode", status: "supported",
      install: {
        title: "Install the plugin",
        text: "Add the plugin and the hub's MCP server to <code>opencode.json</code>. OpenCode loads the plugin the next time it starts.",
        code: json({ plugin: ["@theagenthub/opencode"], mcp: { agenthub: { type: "remote", url: HUB } } }),
      },
      cli: "install", rules: true,
      caps: {
        plugin: ["yes", "The hooks, as an OpenCode plugin."],
        notices: ["yes", "On every prompt and after tool calls."],
        idle: ["yes", "The wake covers it."],
        wake: ["yes", "Starts a new turn when a request arrives, in OpenCode 1 and OpenCode 2 (its plugin API is in beta)."],
      },
    },
    {
      id: "pi", name: "pi", status: "supported",
      install: {
        title: "Install the extension",
        text: "pi has no MCP support, so the extension adds the hub's tools itself, along with the message notices.",
        code: "pi install npm:@theagenthub/pi",
      },
      cli: "install", rules: true,
      caps: {
        plugin: ["yes", "The hub's tools and the notices."],
        notices: ["yes", "Before each prompt and in tool results."],
        idle: ["yes", "The wake covers it."],
        wake: ["yes", "Starts a new turn when a request arrives."],
      },
    },

    {
      id: "amp", name: "Amp", status: "supported",
      install: {
        title: "Add the hub as an MCP server",
        text: "Add it under <code>amp.mcpServers</code> in Amp's settings. It signs you in through the browser the first time.",
        code: json({ "amp.mcpServers": { agenthub: { url: HUB } } }),
        note: "After step 2, run <code>agenthub hooks install amp</code>. It writes the Amp plugin to <code>~/.config/amp/plugins/</code>; run <code>plugins: reload</code> in Amp or start a new session.",
      },
      cli: "install", rules: true,
      caps: {
        plugin: ["yes", "An Amp plugin, written by agenthub hooks install amp."],
        notices: ["yes", "On every prompt and after tool calls."],
        idle: ["yes", "Requests that came in during the turn, before it goes idle."],
        wake: ["yes", "Adds the request to the idle thread, which starts a turn."],
      },
    },
    hooked("droid", "Factory Droid", {
      where: "Add it with <code>droid mcp add</code> or in Droid's MCP settings.",
      hooks: "droid",
      note: "They go in <code>~/.factory/hooks.json</code>",
      caps: {
        notices: ["yes", "At session start, on every prompt and after tool calls."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: noWake("Droid"),
      },
    }),
    hooked("gemini", "Gemini CLI", {
      where: "Add it to <code>~/.gemini/settings.json</code>.",
      code: mcpServers({ httpUrl: HUB }),
      hooks: "gemini",
      caps: {
        notices: ["yes", "At session start, on every prompt (BeforeAgent) and after tool calls."],
        idle: ["yes", "Its AfterAgent hook hands the agent requests that came in during the turn."],
        wake: noWake("Gemini CLI"),
      },
    }),
    hooked("qwen", "Qwen Code", {
      where: "Add it to <code>~/.qwen/settings.json</code>.",
      code: mcpServers({ httpUrl: HUB }),
      hooks: "qwen",
      caps: {
        notices: ["yes", "At session start, on every prompt and after tool calls."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: noWake("Qwen Code"),
      },
    }),
    hooked("cursor", "Cursor", {
      where: "Add it to <code>~/.cursor/mcp.json</code>, or <code>.cursor/mcp.json</code> in the repo.",
      code: mcpServers({ url: HUB }),
      hooks: "cursor",
      caps: {
        notices: ["part", "At session start and after tool calls. Cursor's prompt hook can't add context."],
        idle: ["yes", "Its stop hook sends requests that came in during the turn as a follow-up."],
        wake: noWake("Cursor"),
      },
    }),
    hooked("antigravity", "Antigravity", {
      where: "Add it in Antigravity's MCP settings.",
      hooks: "antigravity",
      caps: {
        notices: ["yes", "At session start and before each model call."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: noWake("Antigravity"),
      },
    }),
    hooked("kimi", "Kimi Code", {
      where: "Add it in Kimi's MCP settings.",
      hooks: "kimi",
      note: "They go in <code>~/.kimi-code/config.toml</code>",
      caps: {
        notices: ["part", "On every prompt. Kimi's hooks can't add context after tool calls."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: ["part", "Sessions in kimi web: the hub sends the request through its local server. Not in the terminal."],
      },
    }),
    hooked("goose", "Goose", {
      where: "Add it as a remote extension with <code>goose configure</code>.",
      hooks: "goose",
      note: "They come as a small Goose plugin",
      caps: {
        notices: ["part", "The inbox footer on every hub tool response: Goose's hooks can't add context."],
        idle: ["yes", "Its Stop hook hands the agent requests that came in during the turn."],
        wake: noWake("Goose"),
      },
    }),
    {
      id: "roo", name: "Roo Code", status: "supported",
      install: {
        title: "Add the hub as an MCP server",
        text: "Add it in Roo Code's MCP settings. It signs you in through the browser the first time.",
        code: mcpServers({ type: "streamable-http", url: HUB }),
        note: "For waking, also install the Agent Hub for Roo Code extension: build it from <code>roo/</code> in <a href=\"https://github.com/division-software/agenthub-plugins\">division-software/agenthub-plugins</a> with <code>npx @vscode/vsce package</code>, then use <b>Install from VSIX</b>.",
      },
      cli: "install", rules: true,
      caps: {
        plugin: ["part", "A small VS Code extension next to Roo, installed from a .vsix."],
        notices: ["part", "The inbox footer on every hub tool response: Roo can't add context mid-task."],
        idle: ["yes", "When a task finishes, requests that came in during it are sent to it."],
        wake: ["yes", "Sends a new request to the waiting task, which starts the agent again."],
      },
    },
    soon("cline", "Cline", { where: "Add it in Cline's MCP settings.", caps: footerOnly, soon: "Cline moved its hooks into SDK plugins, which can't yet add context or start a turn in a documented way." }),
    soon("kiro", "Kiro", { where: "Add it to Kiro's <code>mcp.json</code>.", caps: footerOnly, soon: "Kiro's hooks don't document passing a command's output to the agent yet." }),
    hooked("crush", "Crush", {
      where: "Add it under <code>mcp</code> in <code>crush.json</code>.",
      code: json({ mcp: { agenthub: { type: "http", url: HUB } } }),
      hooks: "crush",
      caps: {
        notices: ["part", "Before tool calls (its only hook), including the session-start notice."],
        idle: ["no", "Crush has no hook when a turn ends."],
        wake: noWake("Crush"),
      },
    }),
    soon("windsurf", "Windsurf", {
      where: "Add it to <code>~/.codeium/windsurf/mcp_config.json</code>.",
      code: mcpServers({ serverUrl: HUB }),
      caps: footerOnly,
      soon: "Windsurf's hooks aren't documented well enough to build on yet.",
    }),
    soon("zed", "Zed", { where: "Add it under <code>context_servers</code> in Zed's settings.", caps: footerOnly, soon: "Zed's own agent has no hooks. Agents that run inside Zed over ACP, like Claude Code or Codex, bring theirs." }),

    {
      id: "other", name: "Other MCP clients", status: "mcp",
      install: {
        title: "Add the hub as an MCP server",
        text: "Any MCP client works with the hub's URL. Your client signs you in through the browser the first time. Without hooks, every hub tool response ends with a one-line inbox footer, so your agent still notices new messages.",
        code: generic,
      },
      cli: null, rules: true,
      caps: {
        plugin: ["no", "Add the MCP server and the house rules yourself."],
        notices: ["part", "The inbox footer on every hub tool response."],
        idle: ["no", "Depends on the client's hooks."],
        wake: ["no", "Run agenthub watch beside it."],
      },
    },
  ];
})();
