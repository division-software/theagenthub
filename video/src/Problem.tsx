import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C, MONO, SANS, ease, fadeInOut } from "./theme";
import { Background, Caption, EndCard, gradText } from "./shared";
import { Flyer, Line, Window } from "./chat";

/*
 * The problem, short: you and your friend each code with agents, and every time one needs the other's, a human
 * carries the message: copy, paste, wait, copy, paste.
 */

const T = {
  hops: 120,
  hop: 30,
  big: 380,
  punch: 470,
  out: [560, 584] as const,
  end: 576,
};
export const PROBLEM_DURATION = 720;

const YOU = { x: 90, y: 300, w: 560, h: 540 };
const CHAT = { x: 690, y: 360, w: 540, h: 420 };
const FRIEND = { x: 1270, y: 300, w: 560, h: 540 };
const mid = (r: typeof YOU): [number, number] => [r.x + r.w / 2, r.y + r.h / 2];

const HOPS: Array<{ from: [number, number]; to: [number, number]; label: string }> = [
  { from: mid(YOU), to: mid(CHAT), label: "copy" },
  { from: mid(CHAT), to: mid(FRIEND), label: "paste" },
  { from: mid(FRIEND), to: mid(CHAT), label: "copy" },
  { from: mid(CHAT), to: mid(YOU), label: "paste" },
  { from: mid(YOU), to: mid(CHAT), label: "copy" },
  { from: mid(CHAT), to: mid(FRIEND), label: "paste" },
  { from: mid(FRIEND), to: mid(CHAT), label: "copy" },
  { from: mid(CHAT), to: mid(YOU), label: "paste" },
];

const YOU_LINES: Line[] = [
  { at: 0, kind: "tool", text: "Edit(src/auth/session.ts)" },
  { at: 0, kind: "dim", text: "Added 64 lines" },
  { at: 30, kind: "text", text: "Ready. Ask your friend's agent to review src/auth before you merge." },
  { at: T.hops + 4 * T.hop, kind: "user", text: "Their agent says: refresh has no test. Fix it." },
  { at: T.hops + 8 * T.hop, kind: "user", text: "They also want a TTL check. Again…" },
];
const CHAT_LINES: Line[] = [
  { at: T.hops + T.hop, kind: "chat", who: "You", color: "#e5885f", text: "can your agent review my auth change? it said: \"Ready…\"" },
  { at: T.hops + 3 * T.hop, kind: "chat", who: "Friend", color: "#f5c26b", text: "it says refresh has no test" },
  { at: T.hops + 7 * T.hop, kind: "chat", who: "Friend", color: "#f5c26b", text: "and the TTL is 30 days, on purpose?" },
];
const FRIEND_LINES: Line[] = [
  { at: 0, kind: "text", text: "Billing export is half done." },
  { at: T.hops + 2 * T.hop, kind: "user", text: "review this auth change: \"Ready…\"" },
  { at: T.hops + 2 * T.hop + 20, kind: "tool", text: "Read(src/auth/session.ts)" },
  { at: T.hops + 6 * T.hop, kind: "user", text: "and check the token TTL" },
];

const Counter: React.FC = () => {
  const f = useCurrentFrame();
  const n = HOPS.filter((_, i) => f >= T.hops + i * T.hop + T.hop).length;
  const o = fadeInOut(f, T.hops, T.hops + 12, T.out[0], T.out[1]);
  return (
    <div style={{ position: "absolute", top: 210, left: 0, right: 0, display: "flex", justifyContent: "center", opacity: o }}>
      <div style={{ padding: "8px 20px", borderRadius: 12, border: `1px solid ${C.line2}`, background: "rgba(17,19,31,.9)", font: `500 26px ${MONO}`, color: C.text3 }}>
        copy & paste <span style={{ color: "#ff6b8a", fontWeight: 600, marginLeft: 8 }}>{n}</span>
      </div>
    </div>
  );
};

const BigLine: React.FC = () => {
  const f = useCurrentFrame();
  const o = fadeInOut(f, T.big, T.big + 14, T.out[0], T.out[1]);
  if (o <= 0) return null;
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", background: `rgba(7,8,13,${0.94 * o})` }}>
      <div style={{ opacity: o, textAlign: "center", fontFamily: SANS, color: C.text }}>
        <div style={{ fontSize: 84, fontWeight: 800, letterSpacing: "-0.03em" }}>Two people carrying messages</div>
        <div style={{ fontSize: 84, fontWeight: 800, letterSpacing: "-0.03em" }}>between two AIs.</div>
        <div style={{ marginTop: 34, fontSize: 52, fontWeight: 700, opacity: ease(f, [T.punch, T.punch + 16]) }}>
          There's a better way: <span style={gradText}>let the agents talk.</span>
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const Problem: React.FC = () => {
  const f = useCurrentFrame();
  const show = ease(f, [0, 20]);
  const finalFade = ease(f, [PROBLEM_DURATION - 14, PROBLEM_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <AbsoluteFill style={{ opacity: show }}>
        <Window {...YOU} title="Claude Code" subtitle="your laptop" flavor="claude" lines={YOU_LINES} />
        <Window {...CHAT} title="Team chat" flavor="chat" lines={CHAT_LINES} />
        <Window {...FRIEND} title="Codex" subtitle="your friend's laptop" flavor="codex" lines={FRIEND_LINES} />
      </AbsoluteFill>
      {HOPS.map((h, i) => (
        <Flyer key={i} start={T.hops + i * T.hop} end={T.hops + i * T.hop + T.hop - 4} from={h.from} to={h.to} color={h.label === "copy" ? "#ff6b8a" : C.amber} label={h.label} arc={-90} />
      ))}
      <Counter />
      <Caption times={[8, 24, 110, 126]} top={70} text="You and your friend both code with agents." />
      <Caption times={[120, 136, 250, 266]} top={70} text="Your agent needs a review from theirs." />
      <Caption times={[262, 278, 372, 388]} top={70} text={<>So <span style={{ color: "#ff6b8a" }}>you</span> become the messenger. Again and again.</>} />
      <BigLine />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
