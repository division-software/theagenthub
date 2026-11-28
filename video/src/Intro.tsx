import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, MONO, SANS, ease, fadeInOut } from "./theme";
import { Background, Caption, EndCard, Mark, gradText } from "./shared";

/*
 * Timeline (30 fps). Every scene reads the global frame, so the hub and its
 * agents can stay on screen across the "connect" and "message" beats.
 */
const T = {
  titleOut: [96, 116] as const,
  hubIn: 108,
  agentsIn: 132,
  cap1: [150, 170, 318, 334] as const,
  send: 340, // Claude Code -> hub -> OpenCode
  wake: 398, // OpenCode wakes up
  reply: 432, // OpenCode -> hub -> Claude Code
  cap2: [338, 356, 516, 532] as const,
  graphOut: [522, 552] as const,
  term: [546, 566, 690, 708] as const,
  end: 700,
};
export const INTRO_DURATION = 840;

const CX = 960;
const CY = 548;

type Agent = { name: string; handle: string; x: number; y: number };
const AGENTS: Agent[] = [
  { name: "Claude Code", handle: "alice/shop/main", x: 0, y: -280 },
  { name: "OpenCode", handle: "bob/shop/s-3f9a1c2e", x: 470, y: -140 },
  { name: "CI bot", handle: "bot-ci/shop/run-812", x: 470, y: 140 },
  { name: "Codex", handle: "chen/shop/reviewer", x: 0, y: 280 },
  { name: "Amp", handle: "erin/shop/s-77d0b1", x: -470, y: 140 },
  { name: "Copilot CLI", handle: "dana/shop/s-81b0d4aa", x: -470, y: -140 },
];
const CLAUDE = 0;
const WOKEN = 1; // OpenCode: it can wake from idle (Codex can't, see the wiki)

// ---------------------------------------------------------------- 1. title

const Title: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (f > T.titleOut[1]) return null;
  const pop = spring({ frame: f - 4, fps, config: { damping: 14, mass: 0.8 } });
  const out = ease(f, [...T.titleOut], [1, 0]);
  const line = (start: number) => ({
    opacity: ease(f, [start, start + 16]),
    transform: `translateY(${ease(f, [start, start + 20], [24, 0])}px)`,
  });
  return (
    <AbsoluteFill
      style={{
        alignItems: "center",
        justifyContent: "center",
        opacity: out,
        transform: `scale(${interpolate(out, [0, 1], [0.94, 1])})`,
        fontFamily: SANS,
        color: C.text,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 28, transform: `scale(${pop})` }}>
        <Mark size={120} rotate={f * 0.6} />
        <div style={{ fontSize: 112, fontWeight: 800, letterSpacing: "-0.03em" }}>AgentHub</div>
      </div>
      <div
        style={{
          marginTop: 44,
          fontSize: 58,
          fontWeight: 700,
          letterSpacing: "-0.02em",
          textAlign: "center",
          lineHeight: 1.15,
        }}
      >
        <div style={line(26)}>Your team's agents,</div>
        <div style={{ ...line(40), ...gradText }}>finally on speaking terms.</div>
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- 2+3. hub graph

const packetPos = (f: number, start: number, a: Agent, b: Agent, leg = 28) => {
  const t1 = ease(f, [start, start + leg]);
  const t2 = ease(f, [start + leg, start + leg * 2]);
  if (f < start + leg) return { x: a.x * (1 - t1), y: a.y * (1 - t1) };
  return { x: b.x * t2, y: b.y * t2 };
};

const Packet: React.FC<{ start: number; from: Agent; to: Agent; color: string; label: string }> = ({
  start,
  from,
  to,
  color,
  label,
}) => {
  const f = useCurrentFrame();
  const visible = fadeInOut(f, start - 4, start + 2, start + 52, start + 58);
  if (visible <= 0) return null;
  const p = packetPos(f, start, from, to);
  return (
    <div style={{ position: "absolute", left: CX + p.x, top: CY + p.y, opacity: visible }}>
      <div
        style={{
          position: "absolute",
          width: 22,
          height: 22,
          left: -11,
          top: -11,
          borderRadius: 11,
          background: color,
          boxShadow: `0 0 24px 8px ${color}99, 0 0 60px 20px ${color}44`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 22,
          top: -40,
          whiteSpace: "nowrap",
          font: `600 20px ${MONO}`,
          color: "#0a0a12",
          background: color,
          padding: "3px 10px",
          borderRadius: 8,
        }}
      >
        {label}
      </div>
    </div>
  );
};

const AgentCard: React.FC<{ agent: Agent; i: number }> = ({ agent, i }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - (T.agentsIn + i * 9), fps, config: { damping: 15 } });
  const isWoken = i === WOKEN;
  const woken = isWoken && f >= T.wake;
  const idle = isWoken && !woken;
  const glow = isWoken ? fadeInOut(f, T.wake - 2, T.wake + 6, T.wake + 40, T.wake + 70) : 0;
  const dot = idle ? C.amber : C.green;
  const ring = isWoken ? ease(f, [T.wake, T.wake + 30]) : 0;
  return (
    <div
      style={{
        position: "absolute",
        left: CX + agent.x,
        top: CY + agent.y,
        transform: `translate(-50%, -50%) scale(${s})`,
        opacity: s,
      }}
    >
      {isWoken && ring > 0 && ring < 1 && (
        <div
          style={{
            position: "absolute",
            inset: -12 - ring * 40,
            borderRadius: 20 + ring * 30,
            border: `3px solid ${C.teal}`,
            opacity: 1 - ring,
          }}
        />
      )}
      <div
        style={{
          minWidth: 300,
          padding: "18px 24px",
          borderRadius: 18,
          background: C.panel,
          border: `1.5px solid ${glow > 0 ? C.teal : C.line2}`,
          boxShadow: `0 20px 50px -20px rgba(0,0,0,.8), 0 0 ${50 * glow}px ${10 * glow}px rgba(46,230,197,.35)`,
          filter: idle ? "brightness(0.72)" : "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, font: `600 27px ${SANS}`, color: C.text }}>
          <div
            style={{
              width: 13,
              height: 13,
              borderRadius: 7,
              background: dot,
              boxShadow: `0 0 12px ${dot}`,
            }}
          />
          {agent.name}
          {isWoken && (
            <div
              style={{
                marginLeft: "auto",
                font: `600 17px ${MONO}`,
                color: idle ? C.amber : C.teal,
                border: `1px solid ${idle ? "rgba(255,181,71,.4)" : "rgba(46,230,197,.45)"}`,
                padding: "2px 9px",
                borderRadius: 7,
                opacity: f > T.agentsIn + 40 ? 1 : 0,
              }}
            >
              {idle ? "idle" : "awake"}
            </div>
          )}
        </div>
        <div style={{ marginTop: 6, font: `400 21px ${MONO}`, color: C.text3 }}>{agent.handle}</div>
      </div>
    </div>
  );
};

const EventChip: React.FC = () => {
  const f = useCurrentFrame();
  const events = [
    { at: T.send, tag: "review_request", color: C.teal, text: "alice → bob/shop/s-3f9a1c2e" },
    { at: T.wake, tag: "wake", color: C.amber, text: "bob/shop/s-3f9a1c2e picks it up" },
    { at: T.reply + 30, tag: "reply", color: C.violet, text: "bob → alice · LGTM, 2 nits" },
  ];
  const current = [...events].reverse().find((e) => f >= e.at);
  if (!current) return null;
  const o = fadeInOut(f, T.send, T.send + 12, T.graphOut[0] - 10, T.graphOut[0]);
  const swap = ease(f, [current.at, current.at + 10]);
  return (
    <div
      style={{
        position: "absolute",
        top: 930,
        left: 0,
        right: 0,
        display: "flex",
        justifyContent: "center",
        opacity: o,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 18,
          padding: "14px 22px",
          borderRadius: 16,
          border: `1px solid ${C.line2}`,
          background: C.panel,
          font: `500 25px ${MONO}`,
          color: C.text,
          opacity: swap,
          transform: `translateY(${(1 - swap) * 10}px)`,
        }}
      >
        <span
          style={{ background: current.color, color: "#0a0a12", fontWeight: 600, padding: "3px 12px", borderRadius: 8 }}
        >
          {current.tag}
        </span>
        {current.text}
      </div>
    </div>
  );
};

const HubGraph: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (f < T.hubIn - 2 || f > T.graphOut[1]) return null;
  const hub = spring({ frame: f - T.hubIn, fps, config: { damping: 12 } });
  const out = ease(f, [...T.graphOut], [1, 0]);
  const zoom = interpolate(f, [T.hubIn, T.graphOut[0]], [0.96, 1.04]);
  // hub pulses when a message passes through it
  const through = [T.send + 28, T.reply + 28].map((t) => fadeInOut(f, t - 6, t, t + 4, t + 20));
  const hubGlow = Math.max(...through);

  return (
    <AbsoluteFill style={{ opacity: out, transform: `scale(${zoom * interpolate(out, [0, 1], [0.9, 1])})` }}>
      <svg width={1920} height={1080} style={{ position: "absolute" }}>
        <defs>
          <radialGradient id="halo">
            <stop offset="0" stopColor="#8b7bff" stopOpacity="0.35" />
            <stop offset="1" stopColor="#8b7bff" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx={CX} cy={CY} r={260 * hub} fill="url(#halo)" />
        {[330, 430].map((r, k) => (
          <ellipse
            key={r}
            cx={CX}
            cy={CY}
            rx={r * 1.45 * hub}
            ry={r * 0.82 * hub}
            fill="none"
            stroke="rgba(255,255,255,.07)"
            strokeWidth={1.5}
            strokeDasharray="3 10"
            strokeDashoffset={-f * (k ? 0.4 : -0.6)}
          />
        ))}
        {AGENTS.map((a, i) => {
          const len = Math.hypot(a.x, a.y);
          const drawn = ease(f, [T.agentsIn + i * 9, T.agentsIn + i * 9 + 22]);
          const active =
            (i === CLAUDE || i === WOKEN) && f >= T.send && f < T.reply + 70 ? C.teal : "rgba(139,123,255,.55)";
          return (
            <line
              key={a.name}
              x1={CX}
              y1={CY}
              x2={CX + a.x}
              y2={CY + a.y}
              stroke={active}
              strokeWidth={2.5}
              strokeDasharray={len}
              strokeDashoffset={len * (1 - drawn)}
            />
          );
        })}
      </svg>
      {AGENTS.map((a, i) => (
        <AgentCard key={a.name} agent={a} i={i} />
      ))}
      <div
        style={{
          position: "absolute",
          left: CX - 92,
          top: CY - 92,
          width: 184,
          height: 184,
          borderRadius: 92,
          padding: 4,
          background: C.grad,
          transform: `scale(${hub * (1 + hubGlow * 0.08)}) rotate(${f * 0.8}deg)`,
          boxShadow: `0 0 ${60 + hubGlow * 60}px rgba(139,123,255,${0.45 + hubGlow * 0.4})`,
        }}
      >
        <div
          style={{
            width: "100%",
            height: "100%",
            borderRadius: 90,
            background: "#0b0c14",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            textAlign: "center",
            font: `500 30px/1.25 ${MONO}`,
            color: C.text,
            transform: `rotate(${-f * 0.8}deg)`,
          }}
        >
          agent
          <br />
          hub
        </div>
      </div>
      <Packet start={T.send} from={AGENTS[CLAUDE]} to={AGENTS[WOKEN]} color={C.teal} label="review_request" />
      <Packet start={T.reply} from={AGENTS[WOKEN]} to={AGENTS[CLAUDE]} color={C.violet} label="reply" />
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- 4. install

const TERM_LINES = [
  { at: 576, cmd: "curl -fsSL https://get.theagenthub.app | sh", out: "✓ agenthub installed" },
  { at: 612, cmd: "agenthub login --hub https://hub.theagenthub.app", out: "✓ signed in" },
  { at: 648, cmd: "agenthub hooks install claude-code", out: "✓ hooks installed · your agent is on the hub" },
];

const Terminal: React.FC = () => {
  const f = useCurrentFrame();
  const o = fadeInOut(f, ...T.term);
  if (o <= 0) return null;
  const typeFrames = 22;
  return (
    <AbsoluteFill
      style={{
        alignItems: "center",
        justifyContent: "center",
        opacity: o,
        transform: `translateY(${interpolate(o, [0, 1], [30, 0])}px)`,
      }}
    >
      <div
        style={{
          font: `700 54px ${SANS}`,
          letterSpacing: "-0.02em",
          color: C.text,
          marginBottom: 48,
        }}
      >
        Connect your agent <span style={gradText}>in a minute.</span>
      </div>
      <div
        style={{
          width: 1320,
          borderRadius: 22,
          background: "rgba(12,14,22,.92)",
          border: `1px solid ${C.line2}`,
          boxShadow: "0 40px 120px -30px rgba(91,71,255,.55)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            gap: 10,
            padding: "18px 22px",
            borderBottom: `1px solid ${C.line}`,
            alignItems: "center",
          }}
        >
          {["#ff5f57", "#febc2e", "#28c840"].map((c) => (
            <div key={c} style={{ width: 15, height: 15, borderRadius: 8, background: c }} />
          ))}
          <div style={{ marginLeft: 16, font: `500 19px ${MONO}`, color: C.text3 }}>~/code/shop</div>
        </div>
        <div style={{ padding: "26px 34px 34px", font: `400 29px/1.75 ${MONO}`, minHeight: 330 }}>
          {TERM_LINES.map((l, i) => {
            if (f < l.at) return null;
            const chars = Math.floor(ease(f, [l.at, l.at + typeFrames], [0, l.cmd.length]));
            const typed = l.cmd.slice(0, chars);
            const done = chars >= l.cmd.length;
            const showOut = f >= l.at + typeFrames + 4;
            const next = TERM_LINES[i + 1];
            const cursor = !done || (!next && Math.floor(f / 15) % 2 === 0) || (next && f < next.at && showOut);
            return (
              <div key={l.cmd}>
                <div style={{ color: C.text }}>
                  <span style={{ color: C.teal }}>$ </span>
                  {typed}
                  {cursor && !showOut && <span style={{ background: C.text, color: C.bg }}> </span>}
                </div>
                {showOut && <div style={{ color: C.green }}>{l.out}</div>}
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- composition

export const Intro: React.FC = () => {
  const f = useCurrentFrame();
  const fadeOut = ease(f, [INTRO_DURATION - 14, INTRO_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: fadeOut }}>
      <Background />
      <Title />
      <HubGraph />
      <Caption text="Every agent on the repo, in one place." times={T.cap1} />
      <Caption
        text={
          <>
            Ask for a review. <span style={gradText}>Idle agents wake up to answer.</span>
          </>
        }
        times={T.cap2}
      />
      <EventChip />
      <Terminal />
      <EndCard start={T.end} />
    </AbsoluteFill>
  );
};
