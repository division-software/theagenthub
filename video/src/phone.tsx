import React from "react";
import { useCurrentFrame } from "remotion";
import { C, MONO, SANS, ease } from "./theme";
import { Mark } from "./shared";

/*
 * The orchestrator on a phone: an MCP app (such as Claude) with the hub's orchestrator connected. Your messages are
 * bubbles on the right, the app's tool calls are chips with the AgentHub mark, its answers are plain text, and a
 * result can stand out as a card.
 */

export type PhoneMsg = {
  at: number;
  kind: "you" | "tool" | "text" | "card";
  text: string;
  /** For a card: its accent (default teal). For a tool: shown pulsing until this frame, as if waiting. */
  color?: string;
  until?: number;
};

const typed = (f: number, m: PhoneMsg) =>
  m.kind === "you" ? m.text.slice(0, Math.floor(ease(f, [m.at, m.at + 22], [0, m.text.length]))) : m.text;

const MsgView: React.FC<{ m: PhoneMsg; f: number }> = ({ m, f }) => {
  const o = ease(f, [m.at, m.at + 8]);
  const base: React.CSSProperties = { opacity: o, transform: `translateY(${(1 - o) * 10}px)`, marginTop: 16 };
  if (m.kind === "you") {
    return (
      <div style={{ ...base, display: "flex", justifyContent: "flex-end" }}>
        <div
          style={{
            maxWidth: "84%",
            background: "rgba(139,123,255,.22)",
            border: "1px solid rgba(139,123,255,.45)",
            borderRadius: "20px 20px 6px 20px",
            padding: "12px 16px",
            color: C.text,
            fontSize: 24,
            lineHeight: 1.35,
          }}
        >
          {typed(f, m)}
        </div>
      </div>
    );
  }
  if (m.kind === "tool") {
    const waiting = m.until !== undefined && f < m.until;
    const pulse = waiting ? 0.55 + 0.45 * Math.sin(f / 5) : 1;
    return (
      <div style={{ ...base, display: "flex" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "8px 14px",
            borderRadius: 12,
            border: `1px solid ${C.line2}`,
            background: "rgba(255,255,255,.04)",
            font: `500 19px ${MONO}`,
            color: C.text2,
          }}
        >
          <div style={{ opacity: pulse, display: "flex" }}>
            <Mark size={22} />
          </div>
          {m.text}
          {waiting && <span style={{ color: C.amber }}>· waiting</span>}
        </div>
      </div>
    );
  }
  if (m.kind === "card") {
    const color = m.color ?? C.teal;
    return (
      <div
        style={{
          ...base,
          whiteSpace: "pre-wrap",
          border: `1.5px solid ${color}88`,
          background: `${color}14`,
          borderRadius: 16,
          padding: "12px 16px",
          color: C.text,
          fontSize: 22,
          lineHeight: 1.4,
        }}
      >
        {m.text}
      </div>
    );
  }
  return <div style={{ ...base, color: C.text, fontSize: 24, lineHeight: 1.4, whiteSpace: "pre-wrap" }}>{m.text}</div>;
};

export const Phone: React.FC<{ x: number; y: number; w: number; h: number; msgs: PhoneMsg[]; glow?: number }> = ({
  x,
  y,
  w,
  h,
  msgs,
  glow = 0,
}) => {
  const f = useCurrentFrame();
  const shown = msgs.filter((m) => f >= m.at);
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: w,
        height: h,
        borderRadius: 64,
        padding: 14,
        background: "#05060b",
        border: `2px solid ${glow > 0 ? `rgba(139,123,255,${0.35 + glow * 0.65})` : C.line2}`,
        boxShadow: `0 50px 120px -30px rgba(0,0,0,.95), 0 0 ${80 * glow}px ${14 * glow}px rgba(139,123,255,.3)`,
        fontFamily: SANS,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: 52,
          background: "rgba(14,15,24,.98)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div style={{ height: 40, display: "flex", justifyContent: "center", alignItems: "center", flexShrink: 0 }}>
          <div style={{ width: 120, height: 30, borderRadius: 15, background: "#000" }} />
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "10px 24px 16px",
            borderBottom: `1px solid ${C.line}`,
            flexShrink: 0,
          }}
        >
          <Mark size={34} />
          <div>
            <div style={{ font: `700 24px ${SANS}`, color: C.text }}>Orchestrator</div>
            <div style={{ font: `400 17px ${MONO}`, color: C.text3 }}>hub.theagenthub.app</div>
          </div>
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end", padding: "8px 22px 26px", overflow: "hidden" }}>
          {shown.map((m, i) => (
            <MsgView key={i} m={m} f={f} />
          ))}
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- the project's agents, as the hub sees them

export type AgentRow = {
  at: number;
  id: string;
  harness: string;
  task: string;
  presence: { at: number; state: "active" | "idle" | "offline" }[];
  glowAt?: number;
};

const DOT = { active: C.green, idle: C.amber, offline: C.text3 };

export const HubPanel: React.FC<{ x: number; y: number; w: number; h: number; title: string; rows: AgentRow[] }> = ({
  x,
  y,
  w,
  h,
  title,
  rows,
}) => {
  const f = useCurrentFrame();
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: w,
        height: h,
        borderRadius: 20,
        background: "rgba(11,12,20,.96)",
        border: `1.5px solid ${C.line2}`,
        boxShadow: "0 40px 100px -30px rgba(0,0,0,.9)",
        fontFamily: SANS,
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "16px 22px", borderBottom: `1px solid ${C.line}` }}>
        <Mark size={30} rotate={f * 0.6} />
        <div style={{ font: `700 24px ${SANS}`, color: C.text }}>{title}</div>
      </div>
      <div style={{ padding: "6px 22px" }}>
        {rows
          .filter((r) => f >= r.at)
          .map((r) => {
            const o = ease(f, [r.at, r.at + 12]);
            const state = [...r.presence].reverse().find((p) => f >= p.at)?.state ?? "active";
            const glow = r.glowAt !== undefined ? Math.min(ease(f, [r.glowAt, r.glowAt + 8]), ease(f, [r.glowAt + 30, r.glowAt + 70], [1, 0])) : 0;
            return (
              <div
                key={r.id}
                style={{
                  opacity: o,
                  transform: `translateX(${(1 - o) * 30}px)`,
                  marginTop: 14,
                  padding: "14px 16px",
                  borderRadius: 14,
                  border: `1px solid ${glow > 0 ? `rgba(46,230,197,${0.3 + glow * 0.7})` : C.line}`,
                  background: glow > 0 ? `rgba(46,230,197,${0.06 * glow})` : "rgba(255,255,255,.02)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ width: 12, height: 12, borderRadius: 6, background: DOT[state], boxShadow: `0 0 10px ${DOT[state]}` }} />
                  <div style={{ font: `600 21px ${MONO}`, color: C.text }}>{r.id}</div>
                </div>
                <div style={{ marginTop: 6, marginLeft: 22, font: `400 19px ${SANS}`, color: C.text2 }}>
                  {r.harness} · {state} · {r.task}
                </div>
              </div>
            );
          })}
      </div>
    </div>
  );
};
