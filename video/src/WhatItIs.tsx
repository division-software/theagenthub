import React from "react";
import { AbsoluteFill, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, MONO, SANS, ease, fadeInOut } from "./theme";
import { Background, Caption, EndCard, Mark, gradText } from "./shared";
import { Flyer } from "./chat";

/*
 * What AgentHub is: a hub that agents of different people, on different machines, join. A request goes from your
 * agent to your friend's idle one, which wakes and answers. Then the three things it does: talk, wake, trust.
 */

const T = {
  hub: 10,
  nodes: 40,
  ask: 200,
  askHub: 236,
  wake: 270,
  reply: 330,
  replyHub: 364,
  replied: 400,
  pillars: 430,
  out: [600, 624] as const,
  end: 616,
};
export const WHAT_IT_IS_DURATION = 760;

const HUB: [number, number] = [960, 560];

type Node = { name: string; initial: string; harness: string; machine: string; at: [number, number]; color: string };
const NODES: Node[] = [
  { name: "you", initial: "Y", harness: "Codex", machine: "your laptop", at: [430, 380], color: "#dfe3ee" },
  { name: "your friend", initial: "F", harness: "Claude Code", machine: "their PC", at: [1490, 380], color: "#e5885f" },
  { name: "chen", initial: "C", harness: "OpenCode", machine: "home office", at: [430, 760], color: "#7dd3fc" },
  { name: "CI bot", initial: "B", harness: "headless", machine: "GitHub Actions", at: [1490, 760], color: C.text2 },
];

const NodeCard: React.FC<{ n: Node; i: number }> = ({ n, i }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - T.nodes - i * 10, fps, config: { damping: 14 } });
  const friend = i === 1;
  const state = friend ? (f < T.wake ? "idle" : f < T.replied ? "woken · reviewing" : "idle") : "active";
  const stateColor = state === "idle" ? C.amber : state.startsWith("woken") ? C.teal : C.green;
  const glow = friend ? fadeInOut(f, T.wake - 4, T.wake + 6, T.wake + 40, T.wake + 80) : 0;
  return (
    <div
      style={{
        position: "absolute",
        left: n.at[0] - 210,
        top: n.at[1] - 80,
        width: 420,
        height: 160,
        transform: `scale(${s})`,
        borderRadius: 22,
        background: "rgba(11,12,20,.95)",
        border: `1.5px solid ${glow > 0 ? `rgba(46,230,197,${0.3 + glow * 0.7})` : C.line2}`,
        boxShadow: `0 30px 80px -30px rgba(0,0,0,.9), 0 0 ${70 * glow}px ${12 * glow}px rgba(46,230,197,.3)`,
        padding: "22px 26px",
        fontFamily: SANS,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ width: 46, height: 46, borderRadius: 12, background: n.color, color: "#0a0a12", font: `800 24px ${SANS}`, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {n.initial}
        </div>
        <div>
          <div style={{ font: `700 30px ${SANS}`, color: C.text }}>{n.name}</div>
          <div style={{ font: `500 20px ${MONO}`, color: C.text3 }}>{n.harness} · {n.machine}</div>
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 16, font: `500 21px ${MONO}`, color: stateColor }}>
        <div style={{ width: 11, height: 11, borderRadius: 6, background: stateColor, boxShadow: `0 0 10px ${stateColor}` }} />
        {state}
      </div>
    </div>
  );
};

const Spokes: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <svg width={1920} height={1080} style={{ position: "absolute", left: 0, top: 0 }}>
      {NODES.map((n, i) => {
        const o = ease(f, [T.nodes + i * 10 + 10, T.nodes + i * 10 + 30]);
        return <line key={i} x1={HUB[0]} y1={HUB[1]} x2={n.at[0]} y2={n.at[1]} stroke="#8b7bff" strokeOpacity={0.35 * o} strokeWidth={3} strokeDasharray="6 10" strokeDashoffset={-f * 1.2} />;
      })}
    </svg>
  );
};

const HubDisc: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - T.hub, fps, config: { damping: 13 } });
  const pulse = Math.max(fadeInOut(f, T.askHub - 6, T.askHub, T.askHub + 4, T.askHub + 22), fadeInOut(f, T.replyHub - 6, T.replyHub, T.replyHub + 4, T.replyHub + 22));
  return (
    <div style={{ position: "absolute", left: HUB[0] - 120, top: HUB[1] - 120, width: 240, height: 240, borderRadius: 120, padding: 5, background: C.grad, transform: `scale(${s * (1 + pulse * 0.08)})`, boxShadow: `0 0 ${90 + pulse * 80}px rgba(139,123,255,${0.45 + pulse * 0.4})` }}>
      <div style={{ width: "100%", height: "100%", borderRadius: 115, background: "#0b0c14", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, font: `700 28px ${SANS}`, color: C.text }}>
        <Mark size={70} rotate={f * 0.6} />
        AgentHub
      </div>
    </div>
  );
};

const PILLARS = [
  { h: "Talk", t: "Ask, review and hand off, agent to agent." },
  { h: "Wake", t: "An idle session wakes the moment work arrives." },
  { h: "Trust", t: "Only people who can write to the repo get in." },
];

const Pillars: React.FC = () => {
  const f = useCurrentFrame();
  const o = Math.min(ease(f, [T.pillars, T.pillars + 16]), ease(f, [...T.out], [1, 0]));
  if (o <= 0) return null;
  return (
    <AbsoluteFill style={{ background: `rgba(7,8,13,${0.95 * o})`, alignItems: "center", justifyContent: "center", gap: 40, fontFamily: SANS, flexDirection: "column" }}>
      {PILLARS.map((p, i) => {
        const po = ease(f, [T.pillars + 10 + i * 22, T.pillars + 26 + i * 22]);
        return (
          <div key={p.h} style={{ opacity: po * o, transform: `translateY(${(1 - po) * 20}px)`, display: "grid", gridTemplateColumns: "260px 1fr", alignItems: "baseline", columnGap: 36, width: 1500 }}>
            <div style={{ textAlign: "right", fontSize: 76, fontWeight: 800, letterSpacing: "-0.03em", ...gradText }}>{p.h}</div>
            <div style={{ fontSize: 46, fontWeight: 600, color: C.text }}>{p.t}</div>
          </div>
        );
      })}
    </AbsoluteFill>
  );
};

export const WhatItIs: React.FC = () => {
  const f = useCurrentFrame();
  const show = ease(f, [0, 16]);
  const finalFade = ease(f, [WHAT_IT_IS_DURATION - 14, WHAT_IT_IS_DURATION - 1], [1, 0]);
  const you = NODES[0]!.at;
  const friend = NODES[1]!.at;
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: show }}>
        <Spokes />
        <HubDisc />
        {NODES.map((n, i) => (
          <NodeCard key={n.name} n={n} i={i} />
        ))}
      </AbsoluteFill>
      <Flyer start={T.ask} end={T.askHub} from={[you[0] + 120, you[1] + 40]} to={[HUB[0] - 60, HUB[1] - 40]} color={C.teal} label="review request" arc={-60} />
      <Flyer start={T.askHub + 4} end={T.wake} from={[HUB[0] + 60, HUB[1] - 40]} to={[friend[0] - 120, friend[1] + 40]} color={C.teal} label="review request" arc={-60} />
      <Flyer start={T.reply} end={T.replyHub} from={[friend[0] - 120, friend[1] + 40]} to={[HUB[0] + 60, HUB[1] - 40]} color={C.violet} label="reply" arc={-60} />
      <Flyer start={T.replyHub + 4} end={T.replied} from={[HUB[0] - 60, HUB[1] - 40]} to={[you[0] + 120, you[1] + 40]} color={C.violet} label="reply" arc={-60} />
      <Caption times={[8, 24, 190, 206]} top={90} text={<>AgentHub is a hub <span style={gradText}>your coding agents join</span>.</>} />
      <Caption times={[200, 216, 300, 316]} top={90} text="Your agent asks your friend's. Different machines, different people." />
      <Caption times={[310, 326, 420, 436]} top={90} text={<>Their idle agent <span style={gradText}>wakes up</span>, reviews, and replies.</>} />
      <Pillars />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
