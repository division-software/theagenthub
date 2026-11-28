import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, ease } from "./theme";
import { Background, Caption, EndCard, gradText } from "./shared";
import { Flyer, Line, Status, Window } from "./chat";
import { Phone, PhoneMsg } from "./phone";

/*
 * A worker on your own machine, started from your phone: agenthub launcher starts Claude Code in its own worktree
 * with a sign-in of its own; it fixes a test, asks before running a command, and reports back.
 */

const T = {
  ask: 24,
  start: [104, 146] as const,
  started: 150,
  worker: 168,
  ask2: 300,
  approvalFly: [306, 348] as const,
  approval: 352,
  allow: 392,
  allowFly: [428, 468] as const,
  run: 472,
  done: 520,
  backFly: [528, 566] as const,
  reported: 570,
  out: [690, 714] as const,
  end: 706,
};
export const WORKERS_DURATION = 850;

const PHONE = { x: 120, y: 120, w: 520, h: 900 };
const MAC = { x: 740, y: 120, w: 1060, h: 250 };
const WORKER = { x: 740, y: 400, w: 1060, h: 600 };
const P_OUT: [number, number] = [PHONE.x + PHONE.w - 40, PHONE.y + 600];

const PHONE_MSGS: PhoneMsg[] = [
  { at: T.ask, kind: "you", text: "Start a worker on my Mac to fix the flaky checkout test. It may edit." },
  { at: T.ask + 60, kind: "tool", text: "start_session" },
  { at: T.started, kind: "card", text: "w-7b91 · Claude Code · edit\non Mac.lan, branch agenthub/w-7b91" },
  { at: T.approval, kind: "card", color: C.amber, text: "w-7b91 wants to run:\n  npm test -- checkout\nAllow?" },
  { at: T.allow, kind: "you", text: "Allow" },
  { at: T.allow + 30, kind: "tool", text: "answer_approval" },
  { at: T.allow + 50, kind: "tool", text: "worker_status", until: T.reported },
  { at: T.reported, kind: "card", color: C.green, text: "Fixed: the total rounded before tax.\nCheckout test passes, 20 of 20 runs." },
];

const MAC_LINES: Line[] = [
  { at: 0, kind: "user", text: "agenthub launcher" },
  { at: 0, kind: "text", text: "Online. Your orchestrator sees this machine." },
  { at: T.started, kind: "tool", text: "Started worker w-7b91 (claude-code, edit) for acme/shop" },
  { at: T.started + 8, kind: "dim", text: "own git worktree · own sign-in, for this project only" },
];

const WORKER_LINES: Line[] = [
  { at: T.worker + 6, kind: "user", text: "Fix the flaky checkout test." },
  { at: T.worker + 34, kind: "tool", text: "agenthub · join_project" },
  { at: T.worker + 42, kind: "dim", text: "joined acme/shop as you/shop/w-7b91" },
  { at: T.worker + 70, kind: "tool", text: "Read(test/checkout.test.ts)" },
  { at: T.worker + 96, kind: "tool", text: "Update(src/cart/total.ts)" },
  { at: T.worker + 104, kind: "dim", text: "Round after tax, not before" },
  { at: T.ask2, kind: "hook", text: "Bash(npm test -- checkout) needs approval · asking your orchestrator" },
  { at: T.run, kind: "tool", text: "Bash(npm test -- checkout)" },
  { at: T.run + 20, kind: "dim", text: "12 passed · 20 of 20 runs" },
  { at: T.done, kind: "text", text: "Fixed: the total rounded before tax." },
];

const WORKER_STATUS: Status[] = [
  { at: 0, label: "starting", color: C.text3 },
  { at: T.worker + 20, label: "working", color: C.green },
  { at: T.ask2, label: "waiting_approval", color: C.amber, pulse: true },
  { at: T.run, label: "working", color: C.green },
  { at: T.done + 10, label: "idle · reported back", color: C.teal },
];

export const Workers: React.FC = () => {
  const f = useCurrentFrame();
  const show = Math.min(ease(f, [0, 20]), ease(f, [...T.out], [1, 0]));
  const workerIn = ease(f, [T.worker - 10, T.worker + 14]);
  const macGlow = Math.min(ease(f, [T.start[1] - 4, T.start[1] + 8]), ease(f, [T.started + 30, T.started + 70], [1, 0]));
  const phoneGlow = Math.min(ease(f, [T.approvalFly[1] - 4, T.approvalFly[1] + 8]), ease(f, [T.allow, T.allow + 30], [1, 0]));
  const finalFade = ease(f, [WORKERS_DURATION - 14, WORKERS_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: show }}>
        <Window {...MAC} title="Terminal" subtitle="Mac.lan" flavor="codex" lines={MAC_LINES} glow={macGlow} />
        <Window
          {...WORKER}
          title="Claude Code"
          subtitle="worker w-7b91 · agenthub/w-7b91"
          flavor="claude"
          lines={WORKER_LINES}
          status={WORKER_STATUS}
          style={{ opacity: workerIn, transform: `translateY(${(1 - workerIn) * 30}px)` }}
        />
        <Phone {...PHONE} msgs={PHONE_MSGS} glow={phoneGlow} />
      </AbsoluteFill>
      <Flyer start={T.start[0]} end={T.start[1]} from={P_OUT} to={[MAC.x + 300, MAC.y + 160]} color={C.teal} label="start" arc={-120} />
      <Flyer start={T.approvalFly[0]} end={T.approvalFly[1]} from={[WORKER.x + 260, WORKER.y + 300]} to={[PHONE.x + PHONE.w / 2, PHONE.y + PHONE.h - 260]} color={C.amber} label="approval?" arc={-160} />
      <Flyer start={T.allowFly[0]} end={T.allowFly[1]} from={P_OUT} to={[WORKER.x + 260, WORKER.y + 380]} color={C.green} label="allow" arc={-140} />
      <Flyer start={T.backFly[0]} end={T.backFly[1]} from={[WORKER.x + 300, WORKER.y + WORKER.h - 80]} to={[PHONE.x + PHONE.w / 2, PHONE.y + PHONE.h - 140]} color={C.violet} label="reply" arc={-160} />
      <Caption times={[8, 24, 150, 166]} top={34} size={50} text={<>Start a worker <span style={gradText}>on your own machine</span>, from your phone.</>} />
      <Caption times={[170, 186, 290, 306]} top={34} size={50} text="Its own git worktree. A sign-in for this one project." />
      <Caption times={[310, 326, 460, 476]} top={34} size={50} text={<>Risky steps <span style={gradText}>wait for your answer</span>.</>} />
      <Caption times={[490, 506, 680, 696]} top={34} size={50} text="It reports back when it's done." />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
