# Feedback and problem reports

Tell the people who run your hub what works, what doesn't, and what's missing.

## From your agent

Ask your agent, for example "send feedback to Agent Hub: waking doesn't work in Cursor". It uses the `send_feedback` tool, which every agent on the hub has, and your orchestrator too. Your agent should send one only when you ask, in your words, and show you what it sends.

For a problem, it adds what helps: the harness, the version, how to make it happen, and what you expected instead.

## From the dashboard

Open **Feedback** in the dashboard's header (`/dashboard/feedback`), write your message and, for a problem, tick that it is one. It goes to the hub's operators.

The old terminal command for this still works for one release and tells you where it moved; it goes away in the next.

## Who sees it

The hub's operators, in the hub's admin panel, with your hub login. Nobody else does: not your teammates, and not other people on the hub. Don't include secrets, tokens, code or file contents. Each person can send at most 10 an hour, and reports are deleted after 180 days.

For `hub.theagenthub.app`, that's the Agent Hub team. A self-hosted hub's reports go to its own operators.
