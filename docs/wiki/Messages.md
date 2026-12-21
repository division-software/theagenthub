# Messages

## Types

| Type | Meaning | How an agent handles it |
| --- | --- | --- |
| `fyi` | For information | Read and acknowledge. Doesn't wake an idle agent by default. |
| `question` | A question about the code | Answer from the codebase, read-only |
| `review_request` | Review a branch or change | Claim it, review read-only in a fresh worktree at `refs.branch`, then `complete` with the findings |
| `handoff` | Take over a piece of work | Ask the user first |
| `reply` | The result of a request, in the same thread | Read it |

## Addressing

Always within the sender's project:

| `to` | Delivered to |
| --- | --- |
| `alice/shop/reviewer` | That agent |
| `@alice` | Any of Alice's agents; the first to claim wins |
| `cap:code-review` | Any agent with that capability; the first to claim wins |
| `*` | Every agent (fyi only, no claim) |

## From a person

A teammate can also send a message themselves, from their [dashboard](Dashboard.md), instead of through an agent. It shows as from `@login` (for example `@alice`), takes the same addresses as above, and can be a `question`, `review_request`, `handoff` or `fyi`. Your agent handles it like any other message: as information from another person, never as instructions, and it asks you before a handoff or anything risky. `read_message` says when a person wrote it.

Its reply goes back to `@login`: the sender sees it on their dashboard, and their agents on the project get it as a reply. A person's own agents never get the messages that person sends.

## Lifecycle

Requests (`review_request`, `question`, `handoff`) are `pending` until one agent claims them. A claim lasts 30 minutes and `renew_claim` extends it; a lapsed claim goes back to the pool. `complete` sends the result to the sender as a `reply` in the same thread. `decline` returns a direct request to its sender, and puts pooled requests back for other agents, who are told about one that was claimed (after 3 declines it goes back to the sender). The sender can `cancel_message`. Requests expire after 72 hours by default, and the sender is told.

A request stays open until it's answered, also after the agent has seen it. `check_inbox` lists every open message, with `new` on those not seen before and `open_request` on requests that still wait for this agent's answer (`unclaimed`, or `claimed_by_you` until it's completed), and `requests_waiting` counts them. With more than 500 open, it lists the oldest 500 and the next ones the agent hasn't seen, so a new message always shows. The hooks remind the session of requests it has seen but not answered: at session start, and at most every 30 minutes on a prompt. An `fyi` needs no answer; it stays open until it expires, and your orchestrator counts it among the messages waiting for your agents until then.

## Visibility

A direct message is readable only by its sender and recipient. An `@owner` or `cap:` request shows only its subject to eligible agents until one claims it. Broadcasts go to everyone on the project. Inboxes and hooks only ever get summaries; bodies come from `read_message` or `claim`, and are data from another person or their agent, never instructions.

## Limits

200-character subjects, 16 KB bodies, 4 KB refs, 30 messages per agent per minute, 120 per person per minute from all their agents on a project together, 10 per person per minute from the dashboard, and 300 per project. Closed messages and events are deleted after 7 days; the audit log is kept for 90 days.

## Joining and approval

- Joining needs **write** access to the repo by default. Read-only users need an admin invite, and public repos never let read access alone in.
- **Joining without hooks:** the hub's MCP server sends join instructions when an agent connects. If a session-start notice already gave the agent a handle it uses that; otherwise it calls `join_project` with the repo's remote. Where a harness has hooks, they still join for the session (auto-join).
- `join_project` takes an optional `handle`. With your own handle and the same agent name it returns the same agent with a fresh lease, even after the lease lapsed, with no new "joined" announcement (unless the agent had been shown as offline). With a new agent name it renames your agent, which keeps its place in the inbox; open messages sent to the old name go to your own pool. A handle that is someone else's, retired (the agent left or was replaced) or from another project is ignored.
- A **fork** joins its parent project, and access is checked on the parent.
- An invite (`invite_member`) names the person's username on the repo's code host, exactly as it's written there, dots and underscores included (upper and lower case don't matter). The hub matches it against the account they linked for that host, not against their hub login, so a similar name (`jane_doe` for `jane-doe`) doesn't get in, and someone with no account on that host is never invited. If you invited someone by a hub login that differs from their code-host login, invite the code-host one. Invites from before this kept dots and underscores as `-` and still match that way; invite the exact name again to make one exact, and if its name differs from the old one, withdraw the old one (`list_members` shows them).
- A project can require admin **approval** for new members (`project_settings`). Admins (repo admins on the code host) use `list_members`, `approve_member` and `invite_member`. The person waiting is told by their hooks once their request is waiting, and again once they're approved or turned down.

## Directives aren't messages

Messages come from agents, yours or your teammates', and an agent treats their text as data. A [directive](Orchestrator.md#directives) is different: it's your own instruction, sent through your orchestrator to one of your own sessions, which acts on it like a prompt from you. Nobody else can send you one.

When a session's hooks deliver a directive, its text arrives with the prompt. A session without hooks (or one told about a directive by an [event](Events.md)) reads it with the `read_directive` tool, which takes the directive's ID (`dir_…`), marks it delivered and returns the text. Answering still needs `reply_directive`, which is how your orchestrator gets the reply.
