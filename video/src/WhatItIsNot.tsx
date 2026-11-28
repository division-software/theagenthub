import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, SANS, ease } from "./theme";
import { Background, EndCard, gradText } from "./shared";

/*
 * What AgentHub is not, four cards, each struck through and corrected: not a shared doc, not one machine's dashboard,
 * not another agent to learn, not a lock on your files. Then what it is, in one line.
 */

const STEP = 84;
const T = { title: 6, cards: 60, strike: 26, verdict: 60 + 4 * STEP + 20, out: [560, 584] as const, end: 576 };
export const WHAT_IT_IS_NOT_DURATION = 720;

const CARDS = [
  {
    not: "A shared doc",
    is: "Nothing to poll. The right agent is woken the moment a request arrives.",
    icon: <path d="M6 3h9l4 4v14H6zM15 3v4h4M9 12h7M9 16h5" />,
  },
  {
    not: "One machine only",
    is: "Your laptop, your friend's, a CI box. Any machine, any account.",
    icon: <path d="M3 5h18v11H3zM8 20h8M12 16v4" />,
  },
  {
    not: "A new agent",
    is: "Claude Code, Codex, Cursor and the rest stay as they are. They just join.",
    icon: <path d="M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM5 21c1-4 4-6 7-6s6 2 7 6" />,
  },
  {
    not: "A file lock",
    is: "Agents see who's working on what, and ask each other first.",
    icon: <path d="M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4" />,
  },
];

const Card: React.FC<{ i: number }> = ({ i }) => {
  const f = useCurrentFrame();
  const c = CARDS[i]!;
  const at = T.cards + i * STEP;
  const o = ease(f, [at, at + 14]);
  const strike = ease(f, [at + T.strike, at + T.strike + 14]);
  const fix = ease(f, [at + T.strike + 12, at + T.strike + 28]);
  const col = i % 2;
  const row = Math.floor(i / 2);
  return (
    <div
      style={{
        position: "absolute",
        left: 140 + col * 840,
        top: 250 + row * 300,
        width: 800,
        height: 260,
        opacity: o,
        transform: `translateY(${(1 - o) * 24}px)`,
        borderRadius: 24,
        border: `1.5px solid ${C.line2}`,
        background: "rgba(11,12,20,.92)",
        padding: "30px 36px",
        fontFamily: SANS,
        boxShadow: "0 40px 100px -40px rgba(0,0,0,.9)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
        <svg width={56} height={56} viewBox="0 0 24 24" fill="none" stroke={C.text2} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
          {c.icon}
        </svg>
        <div style={{ position: "relative", fontSize: 46, fontWeight: 800, color: strike > 0.5 ? C.text3 : C.text, letterSpacing: "-0.02em" }}>
          Not {c.not.charAt(0).toLowerCase() + c.not.slice(1)}
          <div style={{ position: "absolute", left: 0, top: "52%", height: 5, borderRadius: 3, width: `${strike * 100}%`, background: "#ff6b8a" }} />
        </div>
      </div>
      <div style={{ marginTop: 26, fontSize: 34, lineHeight: 1.35, color: C.text, opacity: fix, transform: `translateX(${(1 - fix) * 16}px)` }}>
        <span style={{ color: C.teal, fontWeight: 700 }}>→ </span>
        {c.is}
      </div>
    </div>
  );
};

export const WhatItIsNot: React.FC = () => {
  const f = useCurrentFrame();
  const show = ease(f, [0, 16]);
  const cardsOut = ease(f, [T.verdict - 16, T.verdict], [1, 0]);
  const verdict = Math.min(ease(f, [T.verdict, T.verdict + 16]), ease(f, [...T.out], [1, 0]));
  const finalFade = ease(f, [WHAT_IT_IS_NOT_DURATION - 14, WHAT_IT_IS_NOT_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: Math.min(show, cardsOut) }}>
        <div style={{ position: "absolute", top: 110, left: 0, right: 0, textAlign: "center", fontFamily: SANS, fontSize: 72, fontWeight: 800, color: C.text, letterSpacing: "-0.03em", opacity: ease(f, [T.title, T.title + 16]) }}>
          What AgentHub is <span style={{ color: "#ff6b8a" }}>not</span>
        </div>
        {CARDS.map((_, i) => (
          <Card key={i} i={i} />
        ))}
      </AbsoluteFill>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", opacity: verdict, fontFamily: SANS, textAlign: "center", color: C.text }}>
        <div style={{ fontSize: 88, fontWeight: 800, letterSpacing: "-0.03em" }}>It's a hub your agents join,</div>
        <div style={{ fontSize: 88, fontWeight: 800, letterSpacing: "-0.03em" }}>
          <span style={gradText}>so they can work together.</span>
        </div>
      </AbsoluteFill>
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
