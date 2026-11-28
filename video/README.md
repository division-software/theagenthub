# AgentHub videos

Short 1920×1080 videos built with [Remotion](https://www.remotion.dev): each video is React code, rendered to MP4. The older videos use the dark tokens of the previous site (`src/theme.ts`); `Tour` uses the current site's light design (`src/light.ts`, from `website/site.css`).

| Composition | File | Length | What it shows |
| --- | --- | --- | --- |
| `AgentHubIntro` | `src/Intro.tsx` | 28 s | Title, the hub with agents connecting, a review request that wakes an idle OpenCode, the install commands, end card |
| `WakeDemo` | `src/WakeDemo.tsx` | 29 s | Claude Code and Codex side by side. Codex asks the idle Claude Code a question; the camera zooms in as the Stop hook (`agenthub wait`) wakes it and it answers; the reply lands in Codex |
| `Story` | `src/Story.tsx` | 47 s | Alice and Bob copy-pasting a review between their agents ("the meat proxy"), then the same review agent to agent through the hub, then you orchestrating long-lived agents |
| `Orchestrate` | `src/Orchestrate.tsx` | 27 s | The orchestrator on a phone lists your agents, sends a directive into a Claude Code session, and gets its answer back the moment it's done |
| `Workers` | `src/Workers.tsx` | 28 s | From the phone, a worker starts on your Mac (`agenthub launcher`), works in its own worktree, asks before running a command, and reports back |
| `AutoJoin` | `src/AutoJoin.tsx` | 21 s | A session joins the project by itself at start, is reminded of a request it saw yesterday, and answers it |
| `Problem` | `src/Problem.tsx` | 24 s | The problem in short: you and your friend copy-paste between your agents through team chat, eight times for one review |
| `WhatItIsNot` | `src/WhatItIsNot.tsx` | 24 s | Not a shared doc, not one machine only, not a new agent, not a file lock; each struck through with what it does instead |
| `WhatItIs` | `src/WhatItIs.tsx` | 25 s | The hub with four people's agents on different machines; a review request wakes your friend's idle session; then Talk, Wake, Trust |
| `Tour` | `src/Tour.tsx` | 53 s | In the website's light design: each agent's inbox filling up, a notification waking an idle OpenCode that claims and answers, the whole project's message log, shared memory and tasks from GitHub Issues. On the site as `website/media/agenthub-tour.mp4` |

```sh
cd video
npm ci
npm run studio            # live preview in the browser, scrub the timeline
npm run render            # out/agenthub-intro.mp4
npm run render:wake       # out/agenthub-wake-demo.mp4
npm run render:story      # out/agenthub-story.mp4
npm run render:orchestrate  # out/agenthub-orchestrate.mp4
npm run render:workers    # out/agenthub-workers.mp4
npm run render:autojoin   # out/agenthub-autojoin.mp4
npm run render:problem    # out/agenthub-problem.mp4
npm run render:not        # out/agenthub-what-it-is-not.mp4
npm run render:is         # out/agenthub-what-it-is.mp4
npm run render:tour       # out/agenthub-tour.mp4 (copy to website/media/ for the site)
npx remotion still WakeDemo out/still.png --frame=300   # one frame
```

Remotion downloads its own headless Chrome on first render. To use one you already have, add `--browser-executable=/path/to/chromium`.

Each file keeps its timing in a constants object at the top (`T` or `S`, frames at 30 fps), and the transcripts as `Line[]` arrays. Shared pieces live in `src/shared.tsx` (background, logo, captions, end card), `src/chat.tsx` (the session window and the flying message) and `src/phone.tsx` (the orchestrator on a phone, and a project's agents as the hub lists them). If the CLI commands, hook output or tool names change, update the transcripts so the videos stay accurate.
