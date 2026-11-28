import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, ease } from "./theme";
import { Background, Caption, EndCard, gradText } from "./shared";
import { Flyer, Line, Status, Window } from "./chat";
import { Phone, PhoneMsg } from "./phone";

/*
 * The orchestrator, from a phone: it lists your agents across projects, sends your own instruction (a directive)
 * into one of your sessions, and gets the session's answer back the moment it's done.
 */

const T = {
  ask: 24,
  listed: 92,
  send: 236,
  fly: [300, 344] as const,
  delivered: 350,
  answered: 470,
  back: [478, 520] as const,
  done: 526,
  out: [640, 664] as const,
  end: 656,
};
export const ORCHESTRATE_DURATION = 800;

const PHONE = { x: 120, y: 120, w: 520, h: 900 };
const SHOP = { x: 740, y: 120, w: 1060, h: 520 };
const API = { x: 740, y: 670, w: 1060, h: 330 };
const P_OUT: [number, number] = [PHONE.x + PHONE.w - 40, PHONE.y + 560];
const SHOP_IN: [number, number] = [SHOP.x + 220, SHOP.y + SHOP.h - 140];

const PHONE_MSGS: PhoneMsg[] = [
  { at: T.ask, kind: "you", text: "What are my agents doing?" },
  { at: T.ask + 44, kind: "tool", text: "my_agents" },
  {
    at: T.listed,
    kind: "card",
    text: "shop · Claude Code · active\n  Cart totals, on feat/cart\napi · Codex · idle\n  Rate limits, waiting for review",
  },
  { at: T.send, kind: "you", text: "Tell the shop session to rebase on main and run the tests" },
  { at: T.send + 52, kind: "tool", text: "send_directive" },
  { at: T.send + 70, kind: "tool", text: "directive_status", until: T.done },
  { at: T.done, kind: "card", color: C.green, text: "Done: rebased on main, all 64 tests pass." },
];

const SHOP_LINES: Line[] = [
  { at: 0, kind: "user", text: "make cart totals include tax" },
  { at: 0, kind: "tool", text: "Update(src/cart/total.ts)" },
  { at: 0, kind: "dim", text: "Added 14 lines, removed 3" },
  { at: 0, kind: "text", text: "Totals now include tax for EU carts." },
  {
    at: T.delivered,
    kind: "inject",
    text: "Agent Hub: an instruction from your user, sent through their orchestrator.\n<instruction> Rebase on main and run the tests </instruction>",
  },
  { at: T.delivered + 34, kind: "tool", text: "Bash(git rebase origin/main)" },
  { at: T.delivered + 50, kind: "dim", text: "Successfully rebased feat/cart" },
  { at: T.delivered + 70, kind: "tool", text: "Bash(npm test)" },
  { at: T.delivered + 104, kind: "dim", text: "64 passed" },
  { at: T.answered, kind: "text", text: "Rebased on main; all 64 tests pass." },
];

const SHOP_STATUS: Status[] = [
  { at: 0, label: "active · cart totals", color: C.green },
  { at: T.delivered, label: "working on your instruction", color: C.teal, pulse: true },
  { at: T.answered + 10, label: "answered your orchestrator", color: C.green },
];

const API_LINES: Line[] = [
  { at: 0, kind: "user", text: "add per-key rate limits" },
  { at: 0, kind: "tool", text: "Edited src/limits.ts (+31)" },
  { at: 0, kind: "text", text: "Sent a review request to alice's agent. Waiting." },
];

export const Orchestrate: React.FC = () => {
  const f = useCurrentFrame();
  const show = Math.min(ease(f, [0, 20]), ease(f, [...T.out], [1, 0]));
  const shopGlow = Math.min(ease(f, [T.fly[1] - 4, T.fly[1] + 8]), ease(f, [T.delivered + 40, T.delivered + 90], [1, 0]));
  const phoneGlow = Math.min(ease(f, [T.back[1] - 4, T.back[1] + 8]), ease(f, [T.done + 30, T.done + 80], [1, 0]));
  const finalFade = ease(f, [ORCHESTRATE_DURATION - 14, ORCHESTRATE_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: show }}>
        <Window {...SHOP} title="Claude Code" subtitle="you · shop" flavor="claude" lines={SHOP_LINES} status={SHOP_STATUS} glow={shopGlow} />
        <Window
          {...API}
          title="Codex"
          subtitle="you · api"
          flavor="codex"
          lines={API_LINES}
          status={[{ at: 0, label: "idle · waiting for a review", color: C.amber, pulse: true }]}
        />
        <Phone {...PHONE} msgs={PHONE_MSGS} glow={phoneGlow} />
      </AbsoluteFill>
      <Flyer start={T.fly[0]} end={T.fly[1]} from={P_OUT} to={SHOP_IN} color={C.teal} label="directive" arc={-200} />
      <Flyer start={T.back[0]} end={T.back[1]} from={[SHOP.x + 360, SHOP.y + SHOP.h - 60]} to={[PHONE.x + PHONE.w / 2, PHONE.y + PHONE.h - 140]} color={C.green} label="answer" arc={-180} />
      <Caption times={[8, 24, 220, 236]} top={34} size={50} text={<>Your orchestrator sees <span style={gradText}>all your agents</span>, on every project.</>} />
      <Caption times={[240, 256, 340, 356]} top={34} size={50} text="Send your own instruction into any of your sessions." />
      <Caption times={[360, 376, 466, 482]} top={34} size={50} text={<>It lands as <span style={gradText}>your prompt</span>, not another agent's message.</>} />
      <Caption times={[490, 506, 630, 646]} top={34} size={50} text={<>The answer comes back <span style={gradText}>the moment it's done</span>.</>} />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
