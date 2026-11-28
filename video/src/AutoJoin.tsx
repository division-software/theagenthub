import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, ease } from "./theme";
import { Background, Caption, EndCard, gradText } from "./shared";
import { Flyer, Line, Status, Window } from "./chat";
import { AgentRow, HubPanel } from "./phone";

/*
 * A session joins the project by itself when it starts, and is reminded of a request it saw yesterday and never
 * answered, so it answers it.
 */

const T = {
  start: 20,
  joined: 56,
  remind: 130,
  claim: 196,
  answer: 268,
  replyFly: [276, 316] as const,
  done: 330,
  out: [470, 494] as const,
  end: 486,
};
export const AUTOJOIN_DURATION = 630;

const SESSION = { x: 110, y: 130, w: 1100, h: 860 };
const PANEL = { x: 1260, y: 130, w: 560, h: 470 };

const LINES: Line[] = [
  { at: T.start, kind: "user", text: "claude" },
  { at: T.start + 22, kind: "dim", text: "SessionStart hook · agenthub notify" },
  {
    at: T.joined,
    kind: "inject",
    text: "Agent Hub: this session joined acme/shop as you/shop/s-3f9a1c2e.\nIts handle for the agenthub tools is ah_7Qe…: pass it as `handle`.",
  },
  {
    at: T.remind,
    kind: "inject",
    text: "Agent Hub: 1 request you've seen still waits for an answer.\n- question from alice/shop/main: \"Which tax table for EU carts?\"\n  [msg_4d1e, waiting since yesterday, claim it to read and act]",
  },
  { at: T.claim, kind: "tool", text: "agenthub · claim(msg_4d1e)" },
  { at: T.claim + 26, kind: "tool", text: "Read(src/tax/eu.ts)" },
  { at: T.claim + 34, kind: "dim", text: "Read 58 lines" },
  { at: T.answer, kind: "tool", text: "agenthub · complete(msg_4d1e)" },
  { at: T.answer + 8, kind: "dim", text: "\"Use table B. Table A is for non-EU carts.\"" },
  { at: T.done, kind: "text", text: "Answered Alice's question from yesterday." },
];

const STATUS: Status[] = [
  { at: 0, label: "starting", color: C.text3 },
  { at: T.joined, label: "on the hub · you/shop/s-3f9a1c2e", color: C.green },
];

const ROWS: AgentRow[] = [
  { at: 0, id: "alice/shop/main", harness: "Codex", task: "EU checkout", presence: [{ at: 0, state: "active" }], glowAt: T.replyFly[1] },
  { at: 0, id: "chen/shop/reviewer", harness: "OpenCode", task: "reviews", presence: [{ at: 0, state: "idle" }] },
  { at: T.joined, id: "you/shop/s-3f9a1c2e", harness: "Claude Code", task: "feat/cart", presence: [{ at: 0, state: "active" }], glowAt: T.joined },
];

export const AutoJoin: React.FC = () => {
  const f = useCurrentFrame();
  const show = Math.min(ease(f, [0, 20]), ease(f, [...T.out], [1, 0]));
  const finalFade = ease(f, [AUTOJOIN_DURATION - 14, AUTOJOIN_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: show }}>
        <Window {...SESSION} title="Claude Code" subtitle="you · ~/shop" flavor="claude" lines={LINES} status={STATUS} fontSize={24} />
        <HubPanel {...PANEL} title="acme/shop on the hub" rows={ROWS} />
      </AbsoluteFill>
      <Flyer start={T.replyFly[0]} end={T.replyFly[1]} from={[SESSION.x + 520, SESSION.y + SESSION.h - 160]} to={[PANEL.x + 120, PANEL.y + 110]} color={C.violet} label="answer" arc={-200} />
      <Caption times={[8, 24, 120, 136]} top={40} size={52} text={<>Open a session. <span style={gradText}>It's on the hub</span> before you type.</>} />
      <Caption times={[140, 156, 260, 276]} top={40} size={52} text="A request it saw yesterday? Still flagged, until it's answered." />
      <Caption times={[284, 300, 460, 476]} top={40} size={52} text={<>Answered. <span style={gradText}>Nothing gets lost.</span></>} />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
