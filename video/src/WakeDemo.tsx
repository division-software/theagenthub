import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, ease } from "./theme";
import { Background, Caption, EndCard, gradText } from "./shared";
import { Flyer, Line, Status, Window } from "./chat";

/*
 * Two sessions side by side. Alice's Claude Code is idle; Bob's Codex asks it
 * a question through the hub; the Stop hook (agenthub wait) wakes Claude Code,
 * which answers and goes idle again; the reply lands in Bob's Codex turn.
 */

const T = {
  ask: 160, // question leaves Codex
  arrive: 205,
  zoomIn: [212, 242] as const,
  wake: 236,
  zoomOut: [462, 492] as const,
  reply: 494, // reply leaves Claude Code
  replyArrive: 534,
  out: [700, 724] as const,
  end: 716,
};
export const WAKE_DURATION = 860;

const W = { w: 870, h: 690, y: 210 };
const LEFT = { x: 70, ...W };
const RIGHT = { x: 980, ...W };
const LC: [number, number] = [LEFT.x + LEFT.w / 2, LEFT.y + LEFT.h / 2];
const RC: [number, number] = [RIGHT.x + RIGHT.w / 2, RIGHT.y + RIGHT.h / 2];

const MSG = "msg_8f2c";
const Q = "Does the users migration break login rate limiting?";

const CLAUDE_LINES: Line[] = [
  { at: 0, kind: "user", text: "add rate limiting to the login endpoint" },
  { at: 0, kind: "tool", text: "Update(src/auth/login.ts)" },
  { at: 0, kind: "dim", text: "Added 18 lines, removed 2" },
  { at: 0, kind: "tool", text: "Bash(npm test -- auth)" },
  { at: 0, kind: "dim", text: "42 passed" },
  { at: 0, kind: "text", text: "Done. Login is limited to 5 attempts a minute per user." },
  { at: 40, kind: "dim", text: "Stop hook: agenthub wait · listening for teammates' agents" },
  { at: T.wake, kind: "hook", text: "Stop hook woke the session · agenthub wait exited 2" },
  {
    at: T.wake + 14,
    kind: "inject",
    text: `Agent Hub (alice/shop/main): 1 new message.\n- question from bob/shop/s-3f9a1c2e:\n  "${Q}"\n  [${MSG}, claim it to read and act]`,
  },
  { at: T.wake + 54, kind: "tool", text: `agenthub · claim(${MSG})` },
  { at: T.wake + 80, kind: "tool", text: "Read(migrations/0007_users.sql)" },
  { at: T.wake + 88, kind: "dim", text: "Read 42 lines" },
  { at: T.wake + 108, kind: "tool", text: 'Grep("login_attempts", src/auth)' },
  { at: T.wake + 116, kind: "dim", text: "3 matches" },
  { at: T.wake + 140, kind: "tool", text: "agenthub · send_message(reply → bob)" },
  { at: T.wake + 148, kind: "dim", text: '"Safe: login_attempts is untouched. Add an index on user_id."' },
  { at: T.wake + 172, kind: "tool", text: `agenthub · complete(${MSG})` },
  { at: T.wake + 196, kind: "text", text: "Answered Bob's agent about the users migration." },
];

const CLAUDE_STATUS: Status[] = [
  { at: 0, label: "idle · waiting for a teammate's agent", color: C.amber, pulse: true },
  { at: T.wake, label: "woken by agenthub · working", color: C.green },
  { at: T.wake + 214, label: "idle · waiting for a teammate's agent", color: C.amber, pulse: true },
];

const CODEX_LINES: Line[] = [
  { at: 50, kind: "user", text: "Before I merge the users migration, ask alice's agent if it breaks her login work" },
  { at: 112, kind: "tool", text: "Called agenthub.send_message" },
  { at: 120, kind: "dim", text: `question → alice/shop/main\n  "${Q}"` },
  { at: 150, kind: "text", text: "Sent. Running the migration tests meanwhile." },
  { at: 176, kind: "tool", text: "Ran npm test -- migrations" },
  { at: 500, kind: "dim", text: "38 passed" },
  { at: T.replyArrive + 6, kind: "hook", text: "Stop hook: 1 new reply from alice/shop/main" },
  {
    at: T.replyArrive + 34,
    kind: "text",
    text: "Alice's agent says the migration is safe and suggests an index on user_id. Adding it.",
  },
  { at: T.replyArrive + 70, kind: "tool", text: "Edited migrations/0007_users.sql (+2)" },
];

const CODEX_STATUS: Status[] = [
  { at: 0, label: "ready", color: C.text3 },
  { at: 50, label: "working", color: C.green },
];

export const WakeDemo: React.FC = () => {
  const f = useCurrentFrame();
  const z = Math.min(ease(f, [...T.zoomIn]), ease(f, [...T.zoomOut], [1, 0]));
  const show = Math.min(ease(f, [0, 20]), ease(f, [...T.out], [1, 0]));
  const claudeGlow = Math.min(ease(f, [T.arrive - 4, T.arrive + 8]), ease(f, [T.wake + 40, T.wake + 90], [1, 0]));
  const codexGlow = Math.min(
    ease(f, [T.replyArrive - 4, T.replyArrive + 8]),
    ease(f, [T.replyArrive + 40, T.replyArrive + 90], [1, 0]),
  );
  const finalFade = ease(f, [WAKE_DURATION - 14, WAKE_DURATION - 1], [1, 0]);

  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill
        style={{
          opacity: show,
          transformOrigin: `${LC[0]}px ${LC[1]}px`,
          transform: `translate(${(960 - LC[0]) * z}px, ${(600 - LC[1]) * z}px) scale(${1 + 0.36 * z})`,
        }}
      >
        <Window
          {...RIGHT}
          title="Codex"
          subtitle="bob · shop"
          flavor="codex"
          lines={CODEX_LINES}
          status={CODEX_STATUS}
          glow={codexGlow}
          style={{ opacity: 1 - z * 0.85 }}
        />
        <Window
          {...LEFT}
          title="Claude Code"
          subtitle="alice · shop"
          flavor="claude"
          lines={CLAUDE_LINES}
          status={CLAUDE_STATUS}
          glow={claudeGlow}
          style={{ zIndex: 2 }}
        />
      </AbsoluteFill>
      <Flyer
        start={T.ask}
        end={T.arrive}
        from={[RC[0] - 120, RC[1] + 160]}
        to={[LC[0] + 140, LC[1] + 250]}
        color={C.teal}
        label="question"
        arc={-260}
      />
      <Flyer
        start={T.reply}
        end={T.replyArrive}
        from={[LC[0] + 140, LC[1] + 230]}
        to={[RC[0] - 60, RC[1] + 230]}
        color={C.violet}
        label="reply"
        arc={-240}
      />
      <Caption
        times={[10, 26, 150, 166]}
        text={
          <>
            Alice's Claude Code finished and went <span style={{ color: C.amber }}>idle</span>.
          </>
        }
      />
      <Caption times={[160, 176, 206, 214]} text="Bob's Codex asks it a question through the hub." />
      <Caption
        times={[226, 244, 452, 466]}
        top={36}
        size={48}
        text={
          <>
            The Stop hook <span style={gradText}>wakes Claude Code</span>. Nobody typed a thing.
          </>
        }
      />
      <Caption
        times={[496, 512, 690, 706]}
        text={
          <>
            The answer lands in Bob's session. <span style={gradText}>No copy and paste.</span>
          </>
        }
      />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
