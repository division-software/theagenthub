import React from "react";
import { useCurrentFrame } from "remotion";
import { C, MONO, SANS, ease } from "./theme";

/*
 * A stylised agent session window: a title bar, a transcript that grows from
 * the bottom like a terminal, and a status footer. Lines appear at their
 * `at` frame; user prompts are typed out.
 */

export type LineKind = "user" | "tool" | "text" | "dim" | "hook" | "inject" | "chat";
export type Line = {
  at: number;
  kind: LineKind;
  text: string;
  /** Who wrote a chat line, shown in bold before it. */
  who?: string;
  color?: string;
};

export type Flavor = "claude" | "codex" | "opencode" | "chat";

const PROMPT: Record<Flavor, string> = { claude: ">", codex: "›", opencode: ">", chat: "" };
export const ACCENT: Record<Flavor, string> = {
  claude: "#e5885f",
  codex: "#dfe3ee",
  opencode: "#f5c26b",
  chat: C.violet,
};

const Bullet: React.FC<{ color: string }> = ({ color }) => (
  <span
    style={{
      display: "inline-block",
      width: "0.5em",
      height: "0.5em",
      borderRadius: "50%",
      background: color,
      marginRight: "0.7em",
      transform: "translateY(-0.08em)",
      flexShrink: 0,
    }}
  />
);

const typed = (f: number, l: Line, frames = 26) =>
  l.kind === "user" ? l.text.slice(0, Math.floor(ease(f, [l.at, l.at + frames], [0, l.text.length]))) : l.text;

const LineView: React.FC<{ l: Line; flavor: Flavor; f: number }> = ({ l, flavor, f }) => {
  const o = ease(f, [l.at, l.at + 8]);
  const base: React.CSSProperties = {
    opacity: o,
    transform: `translateY(${(1 - o) * 8}px)`,
    whiteSpace: "pre-wrap",
    marginTop: "0.45em",
  };
  const text = typed(f, l);
  switch (l.kind) {
    case "user":
      return (
        <div
          style={{
            ...base,
            background: "rgba(255,255,255,.06)",
            borderLeft: `3px solid ${ACCENT[flavor]}`,
            padding: "0.35em 0.7em",
            borderRadius: 6,
            color: C.text,
            marginTop: "0.7em",
          }}
        >
          <span style={{ color: ACCENT[flavor] }}>{PROMPT[flavor]} </span>
          {text}
        </div>
      );
    case "tool":
    case "text":
      return (
        <div style={{ ...base, display: "flex", color: C.text }}>
          <Bullet color={l.color ?? (l.kind === "tool" ? C.green : C.text)} />
          <span>{text}</span>
        </div>
      );
    case "dim":
      return <div style={{ ...base, color: C.text3, paddingLeft: "1.2em", marginTop: "0.15em" }}>└ {text}</div>;
    case "hook":
      return (
        <div
          style={{
            ...base,
            color: C.amber,
            border: "1px solid rgba(255,181,71,.45)",
            background: "rgba(255,181,71,.08)",
            borderRadius: 8,
            padding: "0.3em 0.7em",
          }}
        >
          {text}
        </div>
      );
    case "inject":
      return (
        <div
          style={{
            ...base,
            color: "#bff7ea",
            border: "1px solid rgba(46,230,197,.5)",
            background: "rgba(46,230,197,.08)",
            borderRadius: 8,
            padding: "0.4em 0.7em",
          }}
        >
          {text}
        </div>
      );
    case "chat":
      return (
        <div style={{ ...base, display: "flex", gap: "0.6em", fontFamily: SANS, marginTop: "0.8em" }}>
          <div
            style={{
              width: "1.9em",
              height: "1.9em",
              borderRadius: 8,
              background: l.color ?? C.violet,
              color: "#0a0a12",
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {(l.who ?? "?")[0]}
          </div>
          <div>
            <div style={{ fontWeight: 700, color: C.text }}>{l.who}</div>
            <div style={{ color: C.text2 }}>{text}</div>
          </div>
        </div>
      );
  }
};

export type Status = { at: number; label: string; color: string; pulse?: boolean };

export const Window: React.FC<{
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  subtitle?: string;
  flavor: Flavor;
  lines: Line[];
  status?: Status[];
  fontSize?: number;
  glow?: number;
  style?: React.CSSProperties;
}> = ({ x, y, w, h, title, subtitle, flavor, lines, status = [], fontSize = 22, glow = 0, style }) => {
  const f = useCurrentFrame();
  const shown = lines.filter((l) => f >= l.at);
  const st = [...status].reverse().find((s) => f >= s.at);
  const pulse = st?.pulse ? 0.55 + 0.45 * Math.sin(f / 6) : 1;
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
        border: `1.5px solid ${glow > 0 ? `rgba(46,230,197,${0.3 + glow * 0.7})` : C.line2}`,
        boxShadow: `0 40px 100px -30px rgba(0,0,0,.9), 0 0 ${70 * glow}px ${12 * glow}px rgba(46,230,197,.3)`,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        ...style,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 9,
          padding: "14px 18px",
          borderBottom: `1px solid ${C.line}`,
          flexShrink: 0,
        }}
      >
        {["#ff5f57", "#febc2e", "#28c840"].map((c) => (
          <div key={c} style={{ width: 13, height: 13, borderRadius: 7, background: c }} />
        ))}
        <div style={{ marginLeft: 14, font: `600 21px ${SANS}`, color: ACCENT[flavor] }}>{title}</div>
        {subtitle && <div style={{ marginLeft: 10, font: `400 18px ${MONO}`, color: C.text3 }}>{subtitle}</div>}
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
          padding: "10px 22px 16px",
          font: `400 ${fontSize}px/1.45 ${flavor === "chat" ? SANS : MONO}`,
          overflow: "hidden",
        }}
      >
        {shown.map((l, i) => (
          <LineView key={i} l={l} flavor={flavor} f={f} />
        ))}
      </div>
      {st && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "10px 20px",
            borderTop: `1px solid ${C.line}`,
            font: `500 18px ${MONO}`,
            color: st.color,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              width: 11,
              height: 11,
              borderRadius: 6,
              background: st.color,
              opacity: pulse,
              boxShadow: `0 0 10px ${st.color}`,
            }}
          />
          {st.label}
        </div>
      )}
    </div>
  );
};

/** A glowing dot with a label, flying from a to b on an arc between start and end. */
export const Flyer: React.FC<{
  start: number;
  end: number;
  from: [number, number];
  to: [number, number];
  color: string;
  label: string;
  arc?: number;
}> = ({ start, end, from, to, color, label, arc = -120 }) => {
  const f = useCurrentFrame();
  if (f < start - 2 || f > end + 8) return null;
  const t = ease(f, [start, end]);
  const x = from[0] + (to[0] - from[0]) * t;
  const y = from[1] + (to[1] - from[1]) * t + Math.sin(Math.PI * t) * arc;
  const o = Math.min(ease(f, [start - 2, start + 4]), ease(f, [end, end + 8], [1, 0]));
  return (
    <div style={{ position: "absolute", left: x, top: y, opacity: o, zIndex: 20 }}>
      <div
        style={{
          position: "absolute",
          width: 26,
          height: 26,
          left: -13,
          top: -13,
          borderRadius: 13,
          background: color,
          boxShadow: `0 0 30px 10px ${color}99, 0 0 80px 26px ${color}44`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 24,
          top: -46,
          whiteSpace: "nowrap",
          font: `600 22px ${MONO}`,
          color: "#0a0a12",
          background: color,
          padding: "3px 11px",
          borderRadius: 8,
        }}
      >
        {label}
      </div>
    </div>
  );
};
