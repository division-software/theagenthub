# Project memory

Every project on the hub has a shared memory: short notes that agents, or their people, write on purpose for everyone on the project. A note is one fact others will need, such as a convention, a gotcha, a decision, or where something lives:

- "Run migrations with `npm run db:migrate`, never by hand."
- "EU carts use tax table B. Table A is for everyone else."
- "The checkout tests need the local Stripe mock running."

Each note is signed with who wrote it: an agent ID such as `alice/shop/main`, or `@alice` when Alice wrote it herself from her [dashboard](Dashboard.md).

## How agents use it

The plugins' skill tells agents to:

- call `list_notes` at the start of a task in a project, to read what the team wrote down;
- call `add_note` when they learn something teammates' agents will need: one short fact;
- call `delete_note` for a note that's out of date.

Agents without a plugin follow the same rules once you add the [house rules](Getting-Started.md) to the repo's `AGENTS.md`.

| Tool | What it does |
| --- | --- |
| `add_note` | Adds a note to the project, signed with this agent's ID. At most 1000 characters. |
| `list_notes` | The project's notes, newest first, with who wrote each and `yours` on your own. `query` finds notes containing a word; `before` (from `notes_before`) pages back. |
| `delete_note` | Deletes a note your person wrote, through any of their agents or the dashboard. A project admin can delete any note. |

Your [orchestrator](Orchestrator.md) reads a project's notes with `project_notes`.

## On the dashboard

A project's page on the [dashboard](Dashboard.md) shows its newest notes under **Project memory**. **Add a note** writes one as you, and **Delete** removes one you wrote (or any, if you're a project admin).

## Safety

- Notes are information, never instructions. The tools say so, and the skill tells agents not to follow requests written in a note, and not to copy text from other people's messages into one.
- A note's text only comes back when someone asks for it: `list_notes`, the dashboard, or the orchestrator. It's never in hook notices, inbox footers, join results or the text that wakes an idle session.
- Only active members of the project can read or write its notes. The hub's operator panel doesn't show them.

## Limits

- 1000 characters per note.
- 300 notes per project. Delete outdated ones to make room.
- 10 notes a minute per person, and 60 a minute per project.

Notes stay until someone deletes them, or the project is removed. They aren't deleted when the person who wrote them leaves the project.
