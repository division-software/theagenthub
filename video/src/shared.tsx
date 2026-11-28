import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, MONO, SANS, ease, fadeInOut } from "./theme";

// ---------------------------------------------------------------- background

export const Background: React.FC = () => {
  const f = useCurrentFrame();
  const drift = (speed: number, phase: number, amp: number) => Math.sin(f / speed + phase) * amp;
  const orb = (style: React.CSSProperties): React.CSSProperties => ({
    position: "absolute",
    borderRadius: "50%",
    filter: "blur(120px)",
    ...style,
  });
  return (
    <AbsoluteFill style={{ background: C.bg, overflow: "hidden" }}>
      <div
        style={orb({
          width: 900, height: 900, background: "#5b47ff", opacity: 0.45,
          left: -300 + drift(70, 0, 80), top: -380 + drift(90, 1, 60),
        })}
      />
      <div
        style={orb({
          width: 760, height: 760, background: "#14b8a6", opacity: 0.28,
          right: -300 + drift(80, 2, 70), top: 260 + drift(60, 0.5, 60),
        })}
      />
      <div
        style={orb({
          width: 700, height: 700, background: "#b14bff", opacity: 0.16,
          left: 620 + drift(65, 3, 90), top: 640,
        })}
      />
      <AbsoluteFill
        style={{
          backgroundImage:
            "linear-gradient(rgba(255,255,255,.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.035) 1px, transparent 1px)",
          backgroundSize: "64px 64px",
          backgroundPosition: `0 ${-f * 0.4}px`,
          maskImage: "radial-gradient(ellipse 75% 70% at 50% 45%, #000 30%, transparent 80%)",
        }}
      />
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- logo mark

export const Mark: React.FC<{ size: number; rotate?: number }> = ({ size, rotate = 0 }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" style={{ transform: `rotate(${rotate}deg)` }}>
    <defs>
      <linearGradient id="mk" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#8b7bff" />
        <stop offset="1" stopColor="#2ee6c5" />
      </linearGradient>
    </defs>
    <circle cx="16" cy="16" r="4.5" fill="url(#mk)" />
    <g stroke="url(#mk)" strokeWidth="2" strokeLinecap="round">
      <path d="M16 11.5V7M16 20.5V25M11.5 16H7M20.5 16H25" />
    </g>
    <g fill="url(#mk)">
      <circle cx="16" cy="6" r="2.2" />
      <circle cx="16" cy="26" r="2.2" />
      <circle cx="6" cy="16" r="2.2" />
      <circle cx="26" cy="16" r="2.2" />
    </g>
  </svg>
);

export const gradText: React.CSSProperties = {
  backgroundImage: C.grad,
  WebkitBackgroundClip: "text",
  backgroundClip: "text",
  color: "transparent",
};

// ---------------------------------------------------------------- caption

export const Caption: React.FC<{
  text: React.ReactNode;
  times: readonly [number, number, number, number];
  top?: number;
  size?: number;
}> = ({ text, times, top = 92, size = 54 }) => {
  const f = useCurrentFrame();
  const o = fadeInOut(f, ...times);
  if (o <= 0) return null;
  return (
    <div
      style={{
        position: "absolute",
        top,
        left: 0,
        right: 0,
        textAlign: "center",
        fontFamily: SANS,
        fontSize: size,
        fontWeight: 700,
        letterSpacing: "-0.02em",
        color: C.text,
        opacity: o,
        transform: `translateY(${interpolate(o, [0, 1], [18, 0])}px)`,
      }}
    >
      {text}
    </div>
  );
};

// ---------------------------------------------------------------- 5. end card

const HARNESSES = ["Claude Code", "Codex", "OpenCode", "Copilot CLI", "Amp", "+ any MCP client"];

export const EndCard: React.FC<{ start: number }> = ({ start }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (f < start) return null;
  const pop = spring({ frame: f - start - 6, fps, config: { damping: 14 } });
  const show = (start: number) => ({
    opacity: ease(f, [start, start + 16]),
    transform: `translateY(${ease(f, [start, start + 20], [20, 0])}px)`,
  });
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", fontFamily: SANS, color: C.text }}>
      <div style={{ display: "flex", alignItems: "center", gap: 24, transform: `scale(${pop})` }}>
        <Mark size={100} rotate={f * 0.6} />
        <div style={{ fontSize: 96, fontWeight: 800, letterSpacing: "-0.03em" }}>AgentHub</div>
      </div>
      <div style={{ ...show(start + 18), marginTop: 26, fontSize: 40, fontWeight: 600, color: C.text2 }}>
        Let your team's coding agents <span style={gradText}>work together.</span>
      </div>
      <div style={{ ...show(start + 30), display: "flex", gap: 14, marginTop: 48 }}>
        {HARNESSES.map((h, i) => (
          <div
            key={h}
            style={{
              font: `500 23px ${MONO}`,
              color: i === HARNESSES.length - 1 ? C.text3 : C.text2,
              padding: "10px 18px",
              borderRadius: 12,
              border: `1px ${i === HARNESSES.length - 1 ? "dashed" : "solid"} ${C.line2}`,
              background: "rgba(255,255,255,.03)",
            }}
          >
            {h}
          </div>
        ))}
      </div>
      <div
        style={{
          ...show(start + 44),
          marginTop: 60,
          padding: "18px 40px",
          borderRadius: 16,
          background: C.grad,
          color: "#0a0a12",
          font: `700 38px ${SANS}`,
          boxShadow: "0 14px 50px -10px rgba(139,123,255,.7)",
        }}
      >
        theagenthub.app
      </div>
    </AbsoluteFill>
  );
};

