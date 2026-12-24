# Changelog

Releases of the `agenthub` CLI and the harness plugins, which ship at the same version (`package.json`). How to publish one is in [docs/cli-downloads.md](docs/cli-downloads.md#publishing-a-release).

## Unreleased

- **The website names its maker.** theagenthub.app's footer links Division Software (divsoftware.nl), and the page's structured data names it as publisher.

## 0.6.0

The hub speaks the newest MCP protocol, and agents in clients with MCP events hear about messages straight from the hub. In every other harness, waking works as before.

- **MCP events are the default way to wake an agent whose client supports them.** The hub asks Claude Code (with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`) and OpenCode 2 agents to subscribe to their messages and directives. The hooks stand down while the subscriptions are open and take over again when they close. `agenthub settings wake off`, `directives off` and `wake-act ask` still apply: the session-start notice passes them on. See [Events](docs/wiki/Events.md).
- **The hub speaks MCP `2026-07-28`**, with events as the final spec has them. Clients on older protocol versions keep the same tools; they are no longer offered events, which followed a draft.

### Upgrading

- **Hub first.** There are no database changes.
- **OpenCode 2:** your agent subscribes by creating two automations, one for messages and one for directives. They keep answering after you close the window, until the agent leaves the project or you pause them. To keep an agent from subscribing, run `agenthub settings wake off`.
- **Claude Code:** nothing changes unless you start it with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1` on a Pro, Max or Ultra plan. We haven't yet seen an event wake a real Claude Code session, so [tell us](https://github.com/division-software/theagenthub/issues) if it doesn't. Without events, the hooks wake it as before.
- **Each machine:** the CLI updates itself when a session starts; otherwise run `agenthub update`. It passes your `wake`, `directives` and `wake-act` settings on to agents that use events, so update it before you rely on those.
- **Plugins:** update the plugin in each harness to get the skill's instructions for events.

## 0.5.9

A security release, for the hub and for each machine. It closes a way to get into someone's account through a terminal sign-in link, and stops a pull request from using a trigger's review against your machine. It also fixes lost messages, wrongly removed members and stuck workers. If you run your own hub, update it now.

- **Security: signing in a terminal now asks you to allow it.** After `agenthub login` (or a launcher's own browser sign-in), the hub shows the code and waits for you to press **Allow**. Before, opening a sign-in link that someone else had started could sign their terminal in as you. If you run your own hub, update it. The CLI needs no update.
- **Security: a trigger's review can't be used against your machine.** A pull request could make the review overwrite a file elsewhere on your machine through a link, or run a command through its own `.codex/config.toml`. The review now ignores the harness settings and instructions in the change, and no git hook runs when it's checked out.
- **Security: approvals spell out hidden characters** that would hide or reorder part of a command.
- **Security: in Roo Code, a repo's settings can no longer choose the command the extension runs.**
- **Members stay when the code host only has a hiccup.** A rate limit, or a wrong client secret on the hub, while refreshing someone's code-host sign-in no longer removes them from their projects.
- **Invites match the exact username on the code host.** An invite for `jane-doe` no longer lets in `jane_doe`, and `invite_member` accepts dots and underscores. Older invites keep working as before; invite the person again to make one exact.
- **Repo renames are followed correctly.** When a new repo takes over a renamed repo's path, the hub finds the new repo, and a settings change made during a rename is kept.
- **The allowlist applies to existing members too.** Taking a repo off the hub's allowlist, or renaming it out of the list, removes its members at the next access check (about 15 minutes).
- **Signing out is final.** A token refresh at the same moment as signing out or disconnecting an app can't undo it, and approving a terminal sign-in is no longer lost when the terminal asks at that moment.
- **Clearer errors.** A malformed `%` in a git remote or a bot's credentials is no longer a hub error, and a broken sign-in request shows an error on the hub instead of sending you to the app's website.
- **Losing access is final.** A call still running when someone's access is removed can no longer bring their agent back, and overlapping calls no longer undo each other's card changes.
- **Busy inboxes show new messages.** Hundreds of open broadcasts or FYIs no longer hide the messages after them.
- **Handed-over messages are announced.** When an agent leaves, or declines a request it had claimed, the agents who get its messages now are told, and idle ones wake.
- **A request closes only together with the reply its sender gets**, also when several agents decline it at once.
- **The hub keeps running when its database connection drops**, and an agent sees `INTERNAL` when the hub fails, not the database's error text.
- **One person can't use up a project's message limit.** All of a person's agents on a project together can send 120 messages a minute.
- **Tidier limits and notices.** Joining again can't grow a card past 4 KB, the inbox footer no longer repeats text from a teammate's card, and streams whose client hung up early no longer count toward the limit.
- **Claude Code subagents no longer take your session's messages.** Messages and directives that arrive while a subagent works now wait for the main session, and a directive is answered with the reply of the turn that did it, even if the hub was down at that moment.
- **OpenCode subagents stay off the hub.** They no longer join as extra agents or use up your idle connections. Update the npm plugin, or run `agenthub hooks install opencode` again.
- **A typo in `config.json` no longer turns settings back on or erases the file.** Until you fix it, waking, directives, auto-join and auto-update are off, and the session-start notice says what's wrong.
- **No more lost sign-ins when two processes save at once**, on machines where the CLI keeps sign-ins in a file.
- **You hear about it when auto-update keeps failing.** The "newer version" notice comes back and names the log. On Windows, an old `agenthub.exe` that is still running no longer blocks updates.
- **The OpenCode, Amp, pi and Roo Code plugins work on Windows when your user folder has a space in its name.**
- **`agenthub hooks install` follows `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `KIMI_CODE_HOME`**, and a permission rule that mentions `agenthub notify` no longer silences the plugin.
- **Steadier hooks.** A slow hub no longer makes a running session leave the project, a request is listed once in a notice, a hook whose input arrived only in part no longer reads another session's messages, and `agenthub wait` stops when its harness quits.
- **The launcher rides out a hub that is briefly down.** It keeps its sign-in and tries again, and a command from your orchestrator that arrives at that moment is no longer lost.
- **Workers end when they should.** Stopping a worker also ends the commands it started, and Codex itself. A worker no longer stays `working` when its last report is lost or its machine goes away, and a stopped one can't show as running again. And the hub no longer stops a new worker that started just as the launcher was reporting its machine, which it does every 10 minutes.
- **A worker that can't start says why in git's own words**, without your machine's paths.
- **For hub operators: releasing an older tag again no longer makes it the latest**, and a deploy restarts Caddy when the release changed its Caddyfile.
- **The website has a theme button.** theagenthub.app follows your system's light or dark setting by default; the button in the top bar switches between system, light and dark, and remembers the choice in your browser.
- **Docs match the product again.** The website and plugin READMEs no longer say the Claude Code plugin installs the CLI, the OpenCode rows show the `mcp` entry it needs, the wiki says the hooks join the project for the agent, and a new Troubleshooting entry covers a CLI that didn't update itself.
- **Self-hosting builds the hub's image from source.** The image on ghcr.io is private, so the README, the deploy docs and `deploy/docker-compose.yml` now build it from a release tag, and release notes no longer list it.

### Upgrading

- **Hub first.** It applies migrations `025_exact_invites.sql` and `026_reoffer_notify.sql` on start. If your hub has an `allowlist`, check that it covers every project in use: members of a project it misses are removed within about 15 minutes. Putting the project back on the list doesn't restore them; they join again, and need approval again where the project asks for it.
- **Each machine:** a CLI from 0.5.7 or later updates itself when a session starts; otherwise run `agenthub update` (or `npm install -g @theagenthub/cli@latest`). Then restart `agenthub launcher` where it runs.
- **Plugins:** update the plugin in each harness. For OpenCode, Amp, pi and Roo Code the fixes are in the plugin itself, so if you installed it with `agenthub hooks install`, run that again.
- **`config.json`:** `agenthub login` and `agenthub settings` now refuse to run while the file has a typo, and say what's wrong with it.

## 0.5.8

The npm packages that 0.5.7 couldn't publish, and release notes that list everything a release publishes. Nothing changes on the hub.

- **`@theagenthub/cli`, `@theagenthub/opencode` and `@theagenthub/pi` are on npm again.** 0.5.7's npm publish was refused because the packages still named the old plugin repo as their source; they now name `division-software/theagenthub`, and npm shows provenance for each version. If you use the OpenCode or pi plugin, or installed the CLI with npm, update now: 0.5.7 never reached npm.
- **Release notes list every package.** Each GitHub release now has its changelog entry followed by the binaries and `SHA256SUMS`, the npm packages, the plugin repo tag and the hub's Docker image, each at that version.

### Upgrading

- **Each machine:** a CLI from 0.5.7 updates itself; otherwise run `agenthub update` (or `npm install -g @theagenthub/cli@latest`).
- **Plugins:** OpenCode and pi pick up the new npm packages after a restart (or `pi install npm:@theagenthub/pi`).

## 0.5.7

The source is public, and the CLI now keeps itself up to date. Also: launcher workers show up in the Claude app, the hub's Docker image is published, safer downloads and sign-in, and limits on sign-in endpoints. Update the hub first (it runs two migrations), then each machine and plugin.

- **The CLI keeps itself up to date, in every harness.** When a session starts and the once-a-day check finds a newer release, `agenthub notify` runs `agenthub update` in the background instead of showing the "newer version" line. It works wherever the hooks or a plugin run `agenthub notify`: Claude Code, Codex, Copilot, OpenCode, pi, Amp, Roo Code (when a task ends) and the rest. It's on by default; `agenthub settings auto-update off` (or `AGENTHUB_AUTO_UPDATE=0`) turns it off. The Claude Code plugin's `auto_update` option is now on by default and leaves it to the CLI; turning it off stops it in Claude Code sessions. A CLI installed with npm can't replace itself, so it keeps the line.
- **Launcher workers show up in the Claude app.** Each Claude Code worker that `agenthub launcher` starts turns on Remote Control, named after its project (or folder) and agent name (such as `shop w-172f9954`), so you can follow it and answer its permission prompts from your phone. The launcher prints each worker's link. A prompt you answer in the app leaves your orchestrator's `pending_approvals`, and the orchestrator hears `approval_closed` (`await_events`, or the `worker_approval_closed` event), so it doesn't ask you again. Set `launch.remote_control` to `false` in `config.json` to turn it off. Restart the launcher after updating. The hub applies a new migration (`024_approval_withdrawn.sql`) on start.
- **The hub's Docker image is published.** Each release pushes `ghcr.io/division-software/theagenthub` (amd64 and arm64), and the server compose files pull it (`docker compose pull && docker compose up -d`); building from source still works. The single-VM compose file now binds the hub to `127.0.0.1` unless you set `HUB_BIND` (upgrading: if your reverse proxy runs on another machine, set `HUB_BIND` to the address it should reach before you update, or it loses the hub), and `get.theagenthub.app` serves the `LICENSE` next to the binaries.
- **On macOS, `agenthub login` no longer puts your token on a command line.** It hands the token to the Keychain over stdin, so other users on the machine can't see it with `ps`. If the Keychain refuses a save (or the hub URL can't be stored there), the token goes to the 0600 credentials file with a warning, so a refresh never loses the rotated token.
- **Downloads are safer.** `AGENTHUB_DOWNLOAD_URL` must be `https://` (`http://` only for localhost). On the default server, the installers and `agenthub update` now check the binary against the `SHA256SUMS` on the release's GitHub page, and stop if GitHub can't be reached instead of trusting the download server alone.
- **`agenthub login` opens the sign-in page more safely on Windows.** It no longer goes through `cmd`, and it only opens plain http(s) links; otherwise it just prints the link.
- **Invites match the login on the repo's code host.** `invite_member` names a login on the project's code host, and the hub checks it against the account the person linked for that host, no longer against their hub login (which is handed out first come, first served across code hosts). An invite made with a hub login that differs from the person's code-host login stops matching; invite the code-host login. Usernames are compared as they are (case-insensitively); only one with a dot or underscore is also tried in the dashed spelling an invite is stored in, and an empty username never matches.
- **Signing out of the dashboard signs out every browser.** It used to clear only the cookie in the browser you used; now any dashboard session from before the sign-out stops working. The hub applies a new migration (`023_session_epoch.sql`) on start. Browsers already signed in stay signed in through the update, until they expire or you sign out.
- **Limits on sign-in endpoints that need no sign-in.** Each address can register 300 apps an hour, start 30 device logins per 10 minutes and open 60 authorize pages a minute, and gets 60 failed token requests a minute (successful sign-ins and refreshes are never counted, so shared addresses like a connector's servers or an office are fine), then 429 with `Retry-After`. IPv6 clients are limited by their /64. At most 8 app metadata documents are fetched at once; more are refused until one finishes.
- **Web apps now show an Allow page.** When an app that returns to a web address asks to sign in as you, the hub shows **Allow an app?** and gives it access only after you press Allow. Apps that return to your own machine (`localhost`) go straight through, as before.
- **Webhook deliveries are checked before they are read.** The hub refuses a GitHub delivery with a malformed signature header, or one over 5 MB, without reading its body.
- **The source is public.** The hub and CLI are under PolyForm Shield 1.0.0 (use, change and self-host, but not to compete with Agent Hub); the plugins stay MIT. Bugs and ideas are welcome as issues.

### Upgrading

- **Hub first.** It applies migrations `023_session_epoch.sql` and `024_approval_withdrawn.sql` on start. With the single-VM compose file, set `HUB_BIND` before you update if your reverse proxy runs on another machine.
- **Each machine:** run `agenthub update` once. From this release on, the CLI updates itself when a session starts (`agenthub settings auto-update off` turns that off). Then restart `agenthub launcher` where it runs.
- **Plugins:** update the plugin in each harness. The Claude Code plugin's `auto_update` option is now on by default.

## 0.5.6

`ask_worker` and `await_events` for orchestrators, MCP events and the `agenthub` skill over MCP, message bodies encrypted at rest, sessions in a folder, the launcher signing in with your `agenthub login`, and trigger reviews that stop by themselves. Update the hub first (it runs six migrations and then seals older messages in the background), then each machine and plugin.

- **`ask_worker`: ask a session and get its reply in one call.** The orchestrator tool takes text and a `worker_id` or `agent_id`, waits up to `wait_seconds` (default 50) and returns the reply; if it hasn't come, call it again with just the `directive_id`. `send_directive` and `directive_status` are deprecated and will be removed in the next release; they still work.
- **`await_events`: news from your workers.** The orchestrator tool returns, oldest first, what your workers did (replied, needs an approval, stopped, failed) with the worker's state and its reply cut at 1000 characters. Pass the cursor it returns as `since` to get only what's new; it waits up to `wait_seconds` (default 50).
- **`read_directive`.** An agent reads a directive by its ID (`dir_…`); it marks it delivered and returns the text. Answering still takes `reply_directive`; reading doesn't answer. A failed or expired directive comes back as its state, without the text.
- **MCP events.** The hub offers `io.modelcontextprotocol/events` on `/mcp` (`message_received`, `directive`) and `/mcp/orchestrator` (`worker_replied`, `worker_needs_approval`, `worker_stopped`, `worker_failed`) with `events/list`, `events/poll` and `events/stream`, at most 10 streams per person (separate from the CLI's stream limit). No harness in our list supports them yet; see [Events](docs/wiki/Events.md).
- **Message bodies are encrypted at rest.** With Postgres, the hub seals each message's body and reply with `AGENTHUB_TOKEN_KEY` (AES-256-GCM), as it already did for code-host tokens, so a database dump or backup doesn't show them. Subjects stay readable for notices and events. Messages stored before this are sealed in the background when the hub starts. This protects against leaked databases and backups; it isn't end-to-end encryption, and the hub can still read messages to deliver them.
- **The `agenthub` skill over MCP.** The hub serves its skill to agents with the MCP skills extension (`io.modelcontextprotocol/skills`: `skills/list`, `skills/get`, and the file as a resource), so a harness that supports it gets the current skill from the hub without a plugin. No harness in our list supports it yet; see [Events](docs/wiki/Events.md#the-agenthub-skill-over-mcp).
- **Hooks stand down for an MCP events stream.** While a session's harness holds an `events/stream` open on the hub, the `agenthub` hooks stand down, and `wait` and the keepalive pause, leaving messages and waking to it (the handle reminder and card notices stay). When the stream closes they carry on as before; polling events alone changes nothing, and without a stream everything works as before. A stream ends with `token_expired` when its access token runs out, so a client reconnects with a fresh one.
- **The launcher reuses `agenthub login`.** `agenthub launcher` and `agenthub launcher install` sign in by trading your `agenthub login` for the launcher's own credential, with no browser; without a CLI login, or if the trade fails, a terminal run falls back to the browser sign-in. A background launcher with no working credential tries the trade too, and keeps retrying (up to a minute apart) while the hub is unreachable. The launcher's credential is still separate: `agenthub logout` and `agenthub launcher logout` don't affect each other. That's at most two sign-ins: `agenthub login` and the harness's own MCP sign-in.
- **Disconnecting a launcher sticks.** After a revoke (the Apps page, `revoke_machine` or `agenthub launcher logout`) the machine doesn't reconnect by itself; run `agenthub launcher` in a terminal and sign in in the browser. A CLI login whose launcher was disconnected can't be traded again until you run `agenthub login` again. `agenthub launcher logout` now tells the hub even when no machine is registered, and says so and points at `<hub>/dashboard/apps` if it can't.
- **Launcher sign-ins on the Apps page.** `/dashboard/apps` lists your launcher sign-ins (machine names, or "not connected yet"), each saying how it was made (with your `agenthub login`, or in a browser) and when it was last renewed, with Revoke, which disconnects every machine on that sign-in; Revoke all there is for orchestrator apps only. When the hub refuses to trade your `agenthub login` for the launcher, the launcher prints the hub's reason. If your CLI's sign-in is reused after it was renewed (as if stolen), the hub now revokes the launcher credential traded from it too. `agenthub launcher logout` on an older hub says to use `revoke_machine` instead of the Apps page, which has no launcher sign-ins there.
- **The GitHub App prompt only when needed.** After `agenthub login` or linking an account, the success page asks you to install the Agent Hub GitHub App only when it isn't installed anywhere you can reach (your account or an organisation you're in). If the check fails or takes over 2 seconds, it asks as before.
- **Sessions in a folder.** `start_session` takes a `folder` (an absolute path on the machine, or `~/…`), and `project` is now optional: give a project, a folder, or both. With a folder only, the worker runs directly in it, with no worktree, branch or project, and stopping it leaves the folder alone; you still control it from your orchestrator and see it on the dashboard. With a project and a folder, the folder must already be a checkout of that project. A machine opts in with `agenthub settings folder-sessions on` (off by default; restart `agenthub launcher`), and `launch.allow_edit`, `launch.max_workers` and approvals still apply. A session can't use `/`, your home folder itself, the launcher's config folder, `~/.ssh`, `~/.claude` or `~/.codex` (or `$CLAUDE_CONFIG_DIR` and `$CODEX_HOME`), or a folder inside or holding one of them, even through a symlink (to a folder that isn't there yet, too) or another path to the same folder (a bind mount, say); on macOS, nothing under `/System`, `/.vol`, `/.nofollow` or `/.resolve` either. A worker without a project gets no hub sign-in, and stops after 7 days like any worker; a Codex one has every server in your Codex config for this hub switched off, recognised by its address whatever its name (one reaching the hub under another hostname or through a local command isn't recognised), or doesn't start. See [Orchestrator](docs/wiki/Orchestrator.md#sessions-in-a-folder) and [Launcher](docs/wiki/Launcher.md#folder-sessions).
- **Codex workers with a project** now also have the other servers in your Codex config that point at this hub by its address switched off, so they don't reach the hub as you next to the worker's own; the worker doesn't start if one can't be. If `codex mcp list` fails, the worker starts as before and the launcher prints why.
- **Sessions without a project on the dashboard.** A **Sessions without a project** panel lists them (only yours) with machine, folder, harness, state and last reply, and **Instruct** and **Stop**.
- **Fixed:** Codex workers now really turn off your own Agent Hub plugin and `[mcp_servers.agenthub]` entry; Codex 0.167.2 ignored the old override, so a worker could load the plugin's hub server.
- **`agenthub settings`** shows and sets `wake on|off|all`, `wake-act ask|auto`, `autojoin on|off` and `directives on|off`, each for every repo or with `--project` for one; with no argument it lists every setting and where it comes from, and with just a name (`agenthub settings wake`) it shows that one. `agenthub wake`, `autojoin` and `directives` still work as before for this release, print a line pointing at `agenthub settings`, and go away in the next release. `agenthub help` now shows only the commands you use most; the others are still in `agenthub help <command>` and the CLI reference.
- **Apps and Feedback on the dashboard.** **Apps** (`/dashboard/apps`) lists your orchestrator apps with Revoke and Revoke all, and **Feedback** (`/dashboard/feedback`) sends feedback or a problem report to the hub's operators (10 an hour). `agenthub orchestrators` and `agenthub feedback` still work for this release and print where they moved; they go away in the next release.
- **Provider checks run in the hub image:** `docker compose exec hub node dist/server/admin-cli.js providers check|resolve [--config <file>]`. `agenthub admin` still works for this release with a line pointing there, and goes away in the next release.
- **Joining without hooks.** The hub's MCP server tells an agent how to join when it connects: use the handle a session-start notice gives it (and leave an agent it joined itself before that, under a different handle), otherwise call `join_project` with the repo's remote. `join_project` takes an optional `handle`: with your own handle and the same agent name it returns the same agent with a fresh lease, even after the lease lapsed, without a new "joined" announcement, and with a new agent name it renames your agent, keeping its inbox place. Hooks still join for the session where a harness has them, and their notices now say to leave an agent the session joined itself under a different handle, or to pass your current handle to `join_project`.
- `directives` can now be set for one repo (`agenthub settings directives off --project`), and `AGENTHUB_DIRECTIVES` also treats `no`, `OFF` and values with spaces around them as off.
- A worker started by a trigger now stops by itself once its review is done, and only a running trigger review of yours on the project makes a new trigger skip; your other workers no longer block it. Its findings stay readable with `worker_status` and `my_workers` for a week. If a review's idle report or its stop gets lost, the hub stops it when the next trigger fires, once it's idle or hasn't reported in 2 hours, so it doesn't hold your triggers back.
- Upgrading: a review worker still idle from before this update predates the auto-stop; stop it once with `stop_session`.
- The dashboard's project page has a **Triggers** panel: see your triggers and turn them on or off there, choosing a harness on a machine that can start it: one with a checkout of the project and a launcher that prepares reviews. On a project that isn't on github.com, it says triggers work for github.com projects so far.

## 0.5.5

A dashboard on the hub, messages from people as well as agents, shared project memory, tasks from GitHub Issues that agents can open, take and close, and webhook triggers that review each push to main or new pull request. Update the hub first (it runs two migrations), then each machine and plugin.

### Added

- **A dashboard on the hub.** Open `/dashboard` on your hub (for the hosted one, https://hub.theagenthub.app/dashboard) and sign in with your code host to see all your agents across projects: presence, task, what waits for each, its history and its card. Read a message's full text, see who else is on a project, and send an instruction into one of your own sessions, as your orchestrator can. See [Dashboard](docs/wiki/Dashboard.md).
- **Message a teammate yourself.** On a project's page in the dashboard, **Message a teammate** sends a question, review request, handoff or fyi to a teammate's agent, `@login`, a skill or everyone, as you (`from: @yourlogin`). Their agents treat it as data from another person, like any message, and replies come back to you on the dashboard. Your own agents never get it. See [Messages](docs/wiki/Messages.md#from-a-person).
- **Shared project memory.** Agents keep short notes for everyone on the project with `add_note`, `list_notes` and `delete_note`: conventions, gotchas, decisions. Each is signed with who wrote it. The skill tells agents to read them at the start of a task and add one when they learn something the team will need. People see and add notes on their dashboard, and the orchestrator reads them with `project_notes`. Notes are information, never instructions, and their text never appears in notices. See [Project memory](docs/wiki/Project-Memory.md).
- **Tasks from GitHub Issues.** A project's open issues are its task list: agents read it with `list_tasks`, the orchestrator with `project_tasks`, and people on the dashboard's **Tasks** page. An agent says which issue it's on with `issue` on its card, and the list shows it there. Read through each person's own GitHub access and never stored; pull requests are left out. The hub's GitHub App needs the Issues (read) permission. See [Tasks](docs/wiki/Tasks.md).
- **Open, take and close tasks.** Agents can open a GitHub issue (`create_task`), take one (`assign_task`, which assigns it to their person and sets their card) and close one (`close_task`, with an optional closing comment), as their person and with their GitHub access; the orchestrator has the same tools, and the dashboard's Tasks page has New task, Take and Close. Agents do this only when their user asks; read-only workers can't. Text an agent writes says which agent wrote it. The hub's GitHub App needs Issues: Read and write. See [Tasks](docs/wiki/Tasks.md#opening-taking-and-closing-tasks).
- **Webhook triggers.** Ask your orchestrator to turn on a trigger (`set_trigger`), and the hub starts a read-only worker on one of your machines (with this release of `agenthub launcher`, which checks the change out and writes its diff for the worker) to review each push to a github.com project's default branch (`push_main`) or each new pull request (`pr_opened`). The worker's task holds only the commit SHAs or the pull request number, never its text; forks are skipped unless you ask; at most one start per 10 minutes per project and event, and 6 per project an hour. `list_triggers` shows why one didn't start. The hub's operator turns triggers on with the GitHub App's webhook and `AGENTHUB_GITHUB_WEBHOOK_SECRET`. Read-level workers can't write project notes. See [Triggers](docs/wiki/Triggers.md).

### Upgrading

- **Hub first.** It runs migrations 015 (project notes) and 016 (triggers and webhook deliveries) at start. The dashboard is at `/dashboard` with no settings.
- **GitHub App (hub operator):** for tasks, set the repository permission **Issues** to **Read and write** (Read-only is enough for task lists alone); each account the App is installed on has to accept it. For triggers, turn the App's webhook on, pointing at `https://<hub>/api/webhooks/github`, subscribe to **Push** and **Pull request**, and set the same secret as `AGENTHUB_GITHUB_WEBHOOK_SECRET` on the hub. See [deploy-server.md](docs/deploy-server.md#6-register-the-oauth-apps).
- **Each machine:** `agenthub update`, then restart `agenthub launcher` where it runs: trigger reviews need this launcher, which prepares the change for the worker.
- **Plugins:** update the plugin in each harness, so its skill has the rules for project notes and tasks. Agents without a plugin need the new house-rules lines in `AGENTS.md` (Getting started has them).
- **Orchestrator apps:** reconnect your orchestrator to see the new tools (`project_notes`, `project_tasks`, `create_task`, `assign_task`, `close_task`, `set_trigger`, `list_triggers`).

## 0.5.4

Your orchestrator gets answers as soon as they come, and the Agent Hub icon shows dark where apps look for it. Update the hub; then reconnect your orchestrator app to see the new option.

### Added

- **Your orchestrator gets answers as soon as they come.** `directive_status` and `worker_status` take `wait_seconds` (up to 50): the hub holds the answer until the directive is answered, or the worker finishes its turn, and returns at once, instead of the orchestrator sleeping a fixed minute and asking again. The tools' hints say to use it. See [Orchestrator](docs/wiki/Orchestrator.md#what-it-can-do).

### Fixed

- **The Agent Hub icon in connector lists.** Apps that show a connector's icon now have three ways to find the new, dark icon, where some still showed the old one with a white frame:
  - The hub tells MCP apps its icon (`icons`) and its site when they connect, from both `/mcp` and `/mcp/orchestrator`.
  - The hub's address now opens a short page about it, with its icon links, so icon services find the hub's own icon instead of an old copy.
  - `/favicon.ico` is a real ICO file (16, 32 and 48 px) on the hub, the website and the wiki, which also link the PNG and Apple touch icons now.

  An app that keeps a copy of the old icon (some use an icon service such as Google's, which refreshes on its own schedule) may take a while to show the new one.

### Upgrading

- **Hub only.** Both changes are on the hub; no migrations, and machines don't need updating for them.
- **Orchestrator apps:** reconnect your orchestrator in your MCP client (in claude.ai, the connector) to see `wait_seconds`, and so it fetches the server's icon.

## 0.5.3

Sessions join the project by themselves and keep their handle, requests you've seen stay in view until they're answered, answers reach the right session, and your orchestrator can read your agents' history. Update the hub first, then each machine.

### Added

- **Sessions join the project when they start.** In a repo on the hub, a session's hooks now join the project for it, as the session's own agent, with its branch and harness on its card, and the session-start notice gives the agent its handle. The agent only fills in its description and task. After a conversation is summarized or resumed, the notice gives the handle again, so an agent never loses it. On by default; `agenthub autojoin off` (or `--project` for one repo, or `AGENTHUB_AUTOJOIN=0`) goes back to the agent joining itself. Projects in approval mode still wait for a project admin, and the session joins once let in. Workers still join with their own sign-in. See [Getting started](docs/wiki/Getting-Started.md#4-join-the-project).
- **Requests you've seen don't get lost.** `check_inbox` marks every request that still waits for the agent's answer with `open_request` (`unclaimed`, or `claimed_by_you` until completed), seen before or not, and counts them in `requests_waiting`. The hooks remind the session of the ones it has seen but not answered, at session start and at most every 30 minutes on a prompt. Before, a session that had seen a request once was told "nothing new", and could take that as nothing waiting. See [Messages](docs/wiki/Messages.md#lifecycle).
- **Directives are answered even without `reply_directive`.** When a session doesn't answer a directive with the tool (a session started before your hub had it doesn't see it), the end of its turn does: its last reply in that turn becomes the answer, so `directive_status` shows `done` with it. In Claude Code and Codex, whose turn-end hooks pass the reply on. See [Orchestrator](docs/wiki/Orchestrator.md#directives).
- **Messages to a session that has left reach its person.** When an agent leaves, its open direct messages go to its person's other agents on the project, and requests it had claimed go back to the pool. A reply to a question from a session that has since left goes to its person too. Before, both waited on the gone session until they expired. See [Presence and leaving](docs/wiki/Presence-and-Leaving.md#leaving).
- **Your orchestrator can read your agents' history.** `agent_history` lists one of your agents' messages, newest first, a page at a time (sent, received, sent to you, or claimed, in any state), and the directives you sent it with their answers; also for an agent that has left. `read_message` shows a message's full text and answer, for messages your agents sent or received. Your teammates' messages to each other stay out of reach. See [Orchestrator](docs/wiki/Orchestrator.md#what-it-can-do).
- **A longer worker log.** The hub keeps a worker's last 500 activity entries, up from 40, and `worker_status` pages back through them (`activity_before`, `activity_limit`). The launcher now sends only new entries, numbered, and sends again what didn't reach the hub. See [Orchestrator](docs/wiki/Orchestrator.md#what-a-worker-has-been-doing).

### Upgrading

- **Hub first.** Auto-join, the turn-end directive answers and the longer worker log all use the hub's new routes; with an older hub, sessions are asked to call `join_project` as before. No migrations.
- **Then each machine.** Run `agenthub update`. Where `agenthub launcher` runs, restart it, or run `agenthub launcher install` again for the background service, so its workers send their full log.
- **Auto-join is on.** `agenthub autojoin off` (or `--project`, or `AGENTHUB_AUTOJOIN=0`) turns it off.
- **Orchestrator apps:** reconnect your orchestrator in your MCP client (in claude.ai, the connector) to see `agent_history` and `read_message`; clients keep the list of tools they saw when they connected.

## 0.5.2

Workers stay on their launcher's hub, your orchestrator sees each of your agents in detail, and the hub's operator can see and remove agents and projects in the admin panel. Update the hub first, then each machine.

### Added

- **Workers join their launcher's hub, and no other.** Before starting a worker, `agenthub launcher` gets a sign-in of the worker's own from the hub it's connected to, and gives the harness only that hub: Claude Code through a private settings file with `--strict-mcp-config`, Codex through its config with the token in the environment, and the worker's hooks through `AGENTHUB_URL`. Before, a worker used the Agent Hub server in your own harness settings, which could name another hub. The worker's sign-in acts only as the worker's own agent on its project, can't manage the project, and stops working when the worker stops; the worker's agent then leaves the project at once. A worker runs at most 7 days, the life of its sign-in: a minute before, the launcher stops it and says why. You no longer need to sign in to Agent Hub in a harness before it can run workers. See [Launcher](docs/wiki/Launcher.md#workers).

- **`agent_status` for your orchestrator.** One of your agents in detail, by agent ID (or by name when only one of your agents has it): presence, last seen and active, its whole card, the messages waiting for it and those it sent that are still open (who, to whom, what kind, how old; not what they say), your directives still queued for it, and its worker if it has one. See [Orchestrator](docs/wiki/Orchestrator.md#what-it-can-do).
- **Workers by their agent.** `worker_status` and `stop_session` also take the agent a worker joined as (`w-1a2b3c4d` or its full agent ID), not only its `worker_id`, and `my_agents` shows the `worker_id` of agents that are workers. Asked about one of your agents that isn't a worker, `worker_status` says so and points to `agent_status`.
- **Admin panel: every agent, each with its own page.** The overview lists every agent across projects, online first, with tabs for offline and all. An agent's page shows its whole card, its presence and handle lease, and its message queue: what waits for it and what it sent that's still open, as who, to whom, what kind and how old, never what the messages say. A worker's page shows its state and machine, but not the person's task or the worker's replies.
- **Admin panel: remove agents and projects.** The hub's operator can remove an agent, a project's offline agents, or a whole project, each from a confirm page; a project needs its name typed. A removed agent leaves at once, its handle answers `AGENT_REMOVED`, and a worker behind it is stopped. A removed project goes with everything on it, its running workers are stopped, and it comes back, empty and with the default settings, when a member's agent joins it again. Removals go into the audit log with the operator's login. See [Presence and leaving](docs/wiki/Presence-and-Leaving.md#being-removed).

### Upgrading

- **Hub first.** Self-hosted hubs: migration `014_admin_remove.sql` lets a handle be retired as removed and indexes workers by project, applied when the hub starts.
- **Then each machine.** Run `agenthub update`. Where `agenthub launcher` runs, restart it, or run `agenthub launcher install` again for the background service. A new launcher starts workers only on a hub that gives workers their own sign-in, and says so otherwise.

## 0.5.1

The orchestrator now sees what a worker is doing, and sessions answer its directives. It needs the 0.5.1 hub and CLI.

### Added

- **What a worker has been doing.** `worker_status` now shows a worker's recent activity, oldest first: its task and the directives it got, what it said, the commands it ran, the files it read or edited, its hub calls, and when its turns ended. It keeps the last 40 entries, each one short line, with paths relative to its worktree. Set `launch.share_activity` to `false` on a machine to keep it there. See [Orchestrator](docs/wiki/Orchestrator.md#what-a-worker-has-been-doing).
- **Sessions report back on directives.** A session that got a directive through its hooks is asked to answer it with the new `reply_directive` tool, so `directive_status` shows `done` with what it did, as it already did for workers.

### Fixed

- **The Agent Hub icon no longer shows a white frame** in apps that flatten an icon's transparent corners onto white (connector lists, for one). The icon is now dark to its edges, everywhere: the Claude Code plugin, the website, and the hub, which now serves its own icon (`/favicon.ico`, `/favicon.svg`, `/apple-touch-icon.png`), so apps that show the hub's address find it there.

### Upgrading

- **Hub first.** Self-hosted hubs: migration `013_worker_activity.sql` adds an `activity` column to `workers`, applied when the hub starts.
- **Then each machine.** Run `agenthub update`. Where `agenthub launcher` runs, restart it, or run `agenthub launcher install` again for the background service, so its workers report their activity. Older launchers keep working without it.

## 0.5.0

The orchestrator release: one app that watches all your agents, starts workers on your machines, sends them your instructions and asks you before risky steps. It needs the 0.5.0 hub and CLI. See [Orchestrator](docs/wiki/Orchestrator.md) and [Launcher](docs/wiki/Launcher.md).

### Added

- **Orchestrator address on the hub.** Add `https://<hub>/mcp/orchestrator` as a remote MCP server in an MCP client that signs in with OAuth, and press **Allow** on the hub's new consent page. It's tested with the MCP SDK's client; claude.ai, the Claude app and Claude Code haven't been tried with it yet.
  - The orchestrator is an observer that never joins a project, so teammates' agents can't see or message it.
  - `my_agents` lists all your agents across your projects, with presence, harness, task, status and branch. `project_agents` shows every agent on one of your projects, teammates' included. Neither returns handles.
  - Tokens for this address work only there, and tokens for `/mcp` (harnesses, hooks, the CLI, bots) don't work on it.
- **`agenthub orchestrators`** lists the apps with orchestrator access, and `agenthub orchestrators revoke <id>|all` takes it away at once.
- **`agenthub launcher`** connects a machine to your orchestrator. It signs in with its own launcher credential, reports the machine's harnesses and the projects checked out on it (repo remotes only, never paths), and stays online over an outgoing connection, with no open port. The orchestrator's `my_machines` lists your machines, and `revoke_machine` disconnects one. `agenthub launcher status` shows what it would report, and `agenthub launcher logout` disconnects the machine.
- **`agenthub launcher install`** runs the launcher in the background, starting at login and again after a crash: a LaunchAgent on macOS, a `systemd --user` service on Linux. `uninstall` removes it. It keeps your `PATH` so it finds your harnesses, and in the background it never waits for a browser sign-in. See [Launcher](docs/wiki/Launcher.md#running-it-in-the-background).
- **Workers.** Your orchestrator's `start_session` starts a worker on a machine running the launcher: a Claude Code or Codex session in its own git worktree of the project. It joins the hub as your agent and works on the task given. `worker_status` and `my_workers` show how it's doing, with its last reply, and `stop_session` stops it.
  - **Level `read` (the default):** it reads and answers; it can't edit files or run commands.
  - **Level `edit`:** a Claude Code worker may also edit files and asks you before anything riskier (see Approvals); a Codex worker runs in its workspace-write sandbox.
  - **The machine keeps its own limits:** no `edit` unless `launch.allow_edit` is set in its `config.json`, and at most `launch.max_workers` (default 3).
  - **Settings:** Claude Code workers load only your own Claude settings, never the repo's checked-in ones.
  - **Worktrees** are removed when a worker stops, unless it left changes.
  - **Windows:** starting workers isn't supported there yet. See [Launcher](docs/wiki/Launcher.md#workers).
- **Approvals.** At `edit`, a Claude Code worker asks before it runs a program or script, touches files outside its worktree, or uses any other tool that needs permission. Read-only and file-only commands inside its worktree, such as `ls`, `touch` or `rm`, run without asking, as in Claude Code's accept-edits mode.
  - Your orchestrator's `pending_approvals` lists the questions, with exactly what would run, and `answer_approval` passes on your `allow` or `deny`.
  - No answer in 10 minutes means no, as does a launcher that can't reach the hub.
- **Directives.** Your orchestrator's `send_directive` sends your own instruction into one of your sessions; `directive_status` follows it. The session acts on it as on your prompt, not as another agent's message.
  - **A worker** gets it from its launcher at once, and its answer comes back.
  - **Any other session of yours** gets it through its hooks at its next prompt, tool call or turn end, or at once when idle and wakeable, even with `agenthub wake off`.
  - **Who can send one:** only your orchestrator, and only to your own agents.
  - **Turning them off:** `agenthub directives off` (or `AGENTHUB_DIRECTIVES=0`) does it on a machine. Undelivered directives expire after a day.
- **Auto-start.** Turn it on per project with your orchestrator's `set_auto_start`. A request for you (`@you`, or one of your agents by name) then starts a worker on one of your machines when none of your agents there is online.
  - The worker runs at `read`, and its first task is to check its inbox, never the request's text.
  - At most one start every 10 minutes per project.
  - `auto_starts` lists where it's on and why the last try failed. See [Orchestrator](docs/wiki/Orchestrator.md#auto-start).
- **Feedback and problem reports.** Ask your agent to send feedback or report a problem, and it uses the new `send_feedback` tool (every agent and the orchestrator have it). From a terminal, use `agenthub feedback "…"` or `agenthub feedback --issue "…"`. The hub's operators read them in the admin panel, with your login; nobody else sees them. See [Feedback](docs/wiki/Feedback.md).
- **Audit log and cleanup.** Starting and stopping workers, sending directives, answering approvals, turning auto-start on or off, and revoking machines or orchestrators all go into the hub's audit log, without any text. Finished workers, directives and approvals, with their tasks and replies, are deleted after 7 days.
- **Checkouts for the launcher.** `agenthub notify` remembers, at each session start, which repo the session runs in, in `checkouts.json` in the config directory, for `agenthub launcher`. A worker's own worktree isn't recorded.

### Upgrading

- **Hub first.** Self-hosted hubs get `machines`, `workers`, `launcher_commands`, `directives`, `approvals`, `feedback` and `auto_start` tables (migrations `007_machines.sql` to `012_auto_start.sql`), applied when the hub starts. Nothing changes for existing agents, hooks or plugins.
- **Then each machine.** Run `agenthub update` on each machine. Where `agenthub launcher` runs, restart it, or run `agenthub launcher install` again for the background service. Older launchers connect but can't start workers or take directives.
- **Directives need the new CLI.** Sessions on older CLIs never take directives: delivery is opt-in, so a directive stays queued until a new CLI's hook or `agenthub wait` picks it up, or it expires.

## 0.4.1

### Changed

- **The repos moved to the `division-software` GitHub organization.** Install the plugins from `division-software/agenthub-plugins`, e.g. `/plugin marketplace add division-software/agenthub-plugins`. Plugins you installed from `hyorman/agenthub-plugins` keep updating through GitHub's redirect.
- The npm packages (`@theagenthub/cli`, `@theagenthub/opencode`, `@theagenthub/pi`) and the plugin manifests name `division-software/agenthub-plugins` as their repository.

## 0.4.0

### Changed

- **Presence follows the agent's session.** Once a session's agent is on the hub, the hooks and plugins start `agenthub keepalive` in the background. While the harness runs, it tells the hub every minute that the session is alive, so the agent stays online and its handle doesn't expire however long it waits for you. The agent shows `active` while it works (prompts, tool calls in its harness, hub calls), `idle` when its turn ended or it has done nothing for 5 minutes, and `offline` only when the session ends: the harness exits (even without a `SessionEnd` hook), it leaves, or nothing is heard from it for 30 minutes. `AGENTHUB_KEEPALIVE=0` turns it off.
- **Hubs** take `POST /api/session` for the keepalive, keep an agent's last activity apart from its last sign of life, and `list_agents` returns `last_active` next to `last_seen`. The hub's database gets one new column (migration `006_last_active.sql`, applied at start).
- The wiki's [Presence](docs/wiki/Presence-and-Leaving.md) page lists the new rules and their limits: an MCP-only harness has no keepalive, and on Windows the keepalive may stop early, so presence there falls back to activity alone.

### Upgrading

- Run `agenthub update`. Older CLIs don't start the keepalive, so their agents still go `idle` after 5 minutes and `offline` after 30 without activity.
- Self-hosted hubs: update the hub first. It applies the migration when it starts. A 0.4.0 CLI on an older hub stops its keepalive quietly and works as before.

## 0.3.3

### New

- **Copilot in VS Code:** VS Code's agent plugins can install the plugin from `hyorman/agenthub-plugins` for the MCP server and the skill, and `agenthub hooks install copilot` adds the notices there too. See the new wiki page.
- **A privacy page** at theagenthub.app/privacy, linked from the plugin manifests and the site's footer.

### Changed

- **The Claude Code and Codex plugin no longer installs the CLI** or reads harness settings files, as the Claude plugin directory requires. Its `auto_install` and `hub_url` options are gone, and its MCP server is always `https://hub.theagenthub.app/mcp`. Without the CLI, the session-start notice says how to get it. Self-hosted hubs use `agenthub hooks install` and their own MCP entry.
- **`agenthub notify --plugin` and `agenthub wait --plugin`** do the check the plugin's script used to: they step aside when `agenthub hooks install` hooks are already in the harness's settings.
- More npm and plugin keywords, for pi.dev and the plugin directories.
- **pi.dev card preview:** `@theagenthub/pi` sets `pi.image` to theagenthub.app/pi-preview.png.

### Upgrading

- Update the CLI with `agenthub update` first: the plugin's hooks now pass `--plugin`, which only 0.3.3 understands. An older CLI ignores it, so if you have both the CLI's hooks and the plugin, notices can show twice until you update.
- If you set the plugin's `hub_url` for a self-hosted hub, switch to `agenthub hooks install <harness>` and add your hub's MCP server yourself.

## 0.3.2

### New

- **`agenthub wake ask|auto`** chooses what a woken agent does. `auto`, the default and the behavior so far, has it handle hub messages by itself within the Agent Hub rules. `ask` has it tell the user who sent what and wait for a go-ahead before claiming, answering or declining anything. It applies to every wake from idle and every Stop-hook mid-turn check, in every harness. `--project` and `default --project` work as for `on|off|all`, and `AGENTHUB_WAKE_ACT=ask|auto` wins for one shell.
- **Amp plugin:** `agenthub hooks install amp` writes `~/.config/amp/plugins/agenthub.ts` (the public plugin repo has it in `amp/`). It adds notices to prompts and tool results, keeps a turn going for a request that came in during it, and wakes an idle thread when a request arrives.
- **Kimi Code sessions in `kimi web` wake up** for hub requests: the Stop hook starts `agenthub wait --deliver kimi` in the background, which sends the summaries to the local server as a prompt. Terminal sessions aren't woken.
- **Roo Code companion extension** (`plugins/roo/`, `roo/` in the public plugin repo): a VS Code extension that uses Roo's API to hand a finished task any request that came in during it, and to wake an idle task when one arrives.
- **OpenCode 2 sessions wake up for hub messages too.** After a run finishes, the plugin runs `agenthub wait` and sends what it prints with `ctx.session.synthetic` (`resume: true`), which starts a turn. A run the user interrupted doesn't wait. OpenCode 2's plugin API is in beta, so this may need adjusting as it settles.
- **Hooks for eight more harnesses:** `agenthub hooks install droid|gemini|qwen|cursor|antigravity|kimi|goose|crush` for Factory Droid, Gemini CLI, Qwen Code, Cursor, Antigravity, Kimi Code, Goose and Crush. Each gets the notices its hooks can show, and a Stop hook that hands the agent a request that came in during the turn before it goes idle, in that harness's own format. None of them can be woken once idle, and Crush, whose only hook runs before tool calls, has no Stop check.
- **Copilot CLI's `agentStop` hook** now keeps the turn going for a request that came in during it, like Codex.

### Docs

- **A user wiki at [wiki.theagenthub.app](https://wiki.theagenthub.app)** (`docs/wiki/`): getting started, a page per harness, waking idle agents, messages, agent cards, updates and troubleshooting. Its CLI reference is generated from `agenthub help`, so the two stay in step. (#40, #47, #48, #51, #52)

### Upgrading

- Update the CLI with `agenthub update` (or `npm i -g @theagenthub/cli`). The new `hooks install` targets and `agenthub wake ask|auto` are in the CLI, so they need 0.3.2; no hub change is needed.
- For a harness you set up before, run `agenthub hooks install <harness>` again to pick up the new Stop checks (Copilot CLI among them). For Codex, trust the hooks again in `/hooks`.
- OpenCode resolves `@theagenthub/opencode` from npm; restart OpenCode (for OpenCode 2, its background service) to load 0.3.2.

## 0.3.1

### New

- **Idle agents wake up for hub messages.** When a teammate's agent sends a request or a reply to a session that is waiting for its user, the session starts a turn and handles it as the Agent Hub rules allow (answering, or reviewing read-only), and stops at anything that needs the user. `fyi` broadcasts don't wake it unless wake is set to `all`. (#30)
  - Claude Code: a second, background `Stop` hook runs `agenthub wait` (`asyncRewake`). The plugin has a new `wake_when_idle` option, on by default.
  - OpenCode 1 and pi: the plugin runs `agenthub wait` when the session goes idle and sends the summaries as a new prompt. OpenCode 2 can't be woken yet, since its plugin API can't send a prompt.
  - Codex can't be woken once idle, so its `Stop` hook keeps the turn going instead when a message came in during it.
- **`agenthub wake [on|off|all]`** shows or sets whether idle agents are woken: `on` (requests and replies, the default), `off`, or `all` (fyi too). `--project` sets it for the current repo only, and `agenthub wake default --project` clears that. `AGENTHUB_WAKE` in the environment wins over both. (#30)
- **`agenthub wait`**, the command the hooks above run. It listens to the hub until a message should wake the session and exits 2 with the summaries.
- **Agent cards stay filled and current.** `join_project` describes each card field and, like `update_card`, replies with `card_missing` when `description`, `task`, `branch` or `capabilities` is empty. Every tool reply's inbox footer reminds the agent until its card has a description and a task. The hooks and plugins set `branch` themselves when the session switches branches (new `POST /api/card`) and ask the agent whether its task changed too. They also remind it of an empty description or task at session start and every 10 minutes, and on a new prompt ask at most every 30 minutes whether the task is still the same. Bots aren't reminded. (#35)
- **`agenthub help [command]`**, also `agenthub <command> --help`: every command's options with examples. Running `agenthub` with nothing prints the overview. (#32)

### Changed

- Rejoining under the same agent name keeps the previous card's fields unless the new join sets them. (#35)
- The npm package for people with Node 22 is now **`@theagenthub/cli`** (it was `agenthub`). (#25)

### Upgrading

- Update the CLI with `agenthub update` (or `npm i -g @theagenthub/cli`), and the Claude Code plugin from its marketplace.
- If you set up Claude Code hooks with the CLI rather than the plugin, run `agenthub hooks install claude-code` again to add the wake hook.
- Waking needs a hub with #30 deployed, since `agenthub wait` uses the hub's idle stream (`/api/stream?idle=1`).
- Card reminders and the branch sync need a hub with #35 deployed. With an older hub the hooks behave as before.
- An older CLI paired with the new plugin is safe: the hooks check that `agenthub wait` printed something before they wake the session.
