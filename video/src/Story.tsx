import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, MONO, SANS, ease, fadeInOut } from "./theme";
import { Background, Caption, EndCard, Mark, gradText } from "./shared";
import { Flyer, Line, Status, Window } from "./chat";

/*
 * The story: Alice's agent needs Bob's review. The old way, Alice and Bob
 * carry it back and forth by hand (the "meat proxy"). With AgentHub, Alice's
 * agent asks Bob's agent directly, which wakes, reviews and replies. Then:
 * you keep orchestrating while long-lived agents wake when needed.
 */

export const STORY_DURATION = 1410;
const S = {
  oldOut: [574, 600] as const,
  newIn: 604,
  newOut: [1016, 1040] as const,
  orchIn: 1036,
  orchOut: [1244, 1266] as const,
  end: 1258,
};

// layout
const ALICE = { x: 60, y: 380, w: 560, h: 560 };
const BOB = { x: 1300, y: 380, w: 560, h: 560 };
const MID = { x: 690, y: 380, w: 540, h: 560 };
const A_AV: [number, number] = [150, 300];
const B_AV: [number, number] = [1390, 300];
const center = (r: typeof ALICE): [number, number] => [r.x + r.w / 2, r.y + r.h / 2];
const HUB: [number, number] = [960, 640];

// ---------------------------------------------------------------- people

type Mood = { at: number; text: string; color: string };

const Person: React.FC<{ at: [number, number]; name: string; color: string; moods: Mood[] }> = ({
  at,
  name,
  color,
  moods,
}) => {
  const f = useCurrentFrame();
  const mood = [...moods].reverse().find((m) => f >= m.at);
  const swap = mood ? ease(f, [mood.at, mood.at + 10]) : 0;
  return (
    <div style={{ position: "absolute", left: at[0], top: at[1], display: "flex", alignItems: "center", gap: 18 }}>
      <div
        style={{
          position: "absolute",
          left: -50,
          top: -50,
          width: 100,
          height: 100,
          borderRadius: 50,
          background: color,
          color: "#0a0a12",
          font: `800 46px ${SANS}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          boxShadow: `0 0 40px -6px ${color}`,
        }}
      >
        {name[0]}
      </div>
      <div style={{ marginLeft: 70 }}>
        <div style={{ font: `700 32px ${SANS}`, color: C.text }}>{name}</div>
        {mood && (
          <div style={{ font: `500 21px ${MONO}`, color: mood.color, opacity: swap, marginTop: 2 }}>{mood.text}</div>
        )}
      </div>
    </div>
  );
};

const Counter: React.FC<{ pastes: number; minutes: number; good?: boolean }> = ({ pastes, minutes, good }) => {
  const m = Math.round(minutes);
  const time = m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
  const color = good ? C.teal : pastes > 0 ? "#ff6b8a" : C.text2;
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 195,
        display: "flex",
        justifyContent: "center",
        gap: 18,
        font: `500 24px ${MONO}`,
      }}
    >
      {[
        ["copy & paste", String(pastes)],
        ["review took", time],
      ].map(([k, v]) => (
        <div
          key={k}
          style={{
            padding: "8px 18px",
            borderRadius: 12,
            border: `1px solid ${C.line2}`,
            background: "rgba(17,19,31,.9)",
            color: C.text3,
          }}
        >
          {k} <span style={{ color, fontWeight: 600, marginLeft: 8 }}>{v}</span>
        </div>
      ))}
    </div>
  );
};

// ---------------------------------------------------------------- 1. the old way

const OLD_HOPS: Array<{ s: number; from: [number, number]; to: [number, number]; label: string }> = [
  { s: 40, from: center(ALICE), to: A_AV, label: "copy" },
  { s: 80, from: A_AV, to: center(MID), label: "paste" },
  { s: 130, from: center(MID), to: B_AV, label: "copy" },
  { s: 170, from: B_AV, to: center(BOB), label: "paste" },
  { s: 305, from: center(BOB), to: B_AV, label: "copy" },
  { s: 345, from: B_AV, to: center(MID), label: "paste" },
  { s: 395, from: center(MID), to: A_AV, label: "copy" },
  { s: 435, from: A_AV, to: center(ALICE), label: "paste" },
];
const HOP = 34;

const OLD_ALICE: Line[] = [
  { at: 0, kind: "user", text: "refactor session tokens in src/auth" },
  { at: 0, kind: "tool", text: "Edit(src/auth/session.ts)" },
  { at: 0, kind: "dim", text: "Added 64 lines, removed 31" },
  { at: 18, kind: "text", text: "Auth refactor is ready. Ask Bob to review src/auth before you merge." },
  { at: 470, kind: "user", text: "Bob says: token TTL is 30 days and refresh has no test. Fix both." },
];
const OLD_CHAT: Line[] = [
  { at: 0, kind: "chat", who: "Chen", color: "#7dd3fc", text: "standup moved to 10:30" },
  {
    at: 116,
    kind: "chat",
    who: "Alice",
    color: "#e5885f",
    text: "Bob, can your agent review my auth change? Mine said: \"Auth refactor is ready, review src/auth…\"",
  },
  {
    at: 382,
    kind: "chat",
    who: "Bob",
    color: "#f5c26b",
    text: "My agent found 2 issues: token TTL is 30 days, refresh has no test.",
  },
];
const OLD_BOB: Line[] = [
  { at: 0, kind: "text", text: "Billing export is half done. Next: CSV totals." },
  { at: 206, kind: "user", text: "Review alice's auth change: \"Auth refactor is ready, review src/auth…\"" },
  { at: 240, kind: "tool", text: "Read(src/auth/session.ts)" },
  { at: 252, kind: "dim", text: "Read 212 lines" },
  { at: 280, kind: "text", text: "2 issues: token TTL is 30 days; refresh has no test." },
];

const OldWay: React.FC = () => {
  const f = useCurrentFrame();
  if (f > S.oldOut[1]) return null;
  const o = Math.min(ease(f, [0, 18]), ease(f, [...S.oldOut], [1, 0]));
  const pastes = OLD_HOPS.filter((h) => f >= h.s + HOP).length;
  const minutes = interpolate(f, [40, 470], [0, 72], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const meat = fadeInOut(f, 478, 494, S.oldOut[0], S.oldOut[1]);
  return (
    <AbsoluteFill style={{ opacity: o }}>
      <Person
        at={A_AV}
        name="Alice"
        color="#e5885f"
        moods={[
          { at: 0, text: "working on auth", color: C.text2 },
          { at: 120, text: "waiting on Bob…", color: C.amber },
          { at: 470, text: "back to it, an hour later", color: C.text2 },
        ]}
      />
      <Person
        at={B_AV}
        name="Bob"
        color="#f5c26b"
        moods={[
          { at: 0, text: "deep in billing", color: C.text2 },
          { at: 126, text: "interrupted", color: "#ff6b8a" },
          { at: 390, text: "where was I?", color: C.amber },
        ]}
      />
      <Window {...ALICE} title="Claude Code" subtitle="alice" flavor="claude" lines={OLD_ALICE} fontSize={20} />
      <Window {...MID} title="# shop-dev" flavor="chat" lines={OLD_CHAT} fontSize={23} />
      <Window {...BOB} title="OpenCode" subtitle="bob" flavor="opencode" lines={OLD_BOB} fontSize={20} />
      {OLD_HOPS.map((h) => (
        <Flyer key={h.s} start={h.s} end={h.s + HOP} from={h.from} to={h.to} color="#ff6b8a" label={h.label} arc={-60} />
      ))}
      <Counter pastes={pastes} minutes={minutes} />
      {meat > 0 && (
        <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", background: `rgba(7,8,13,${0.7 * meat})` }}>
          <div
            style={{
              opacity: meat,
              transform: `scale(${interpolate(meat, [0, 1], [0.9, 1])}) rotate(-3deg)`,
              font: `800 120px ${SANS}`,
              letterSpacing: "-0.03em",
              color: "#ff6b8a",
              border: "8px solid #ff6b8a",
              borderRadius: 28,
              padding: "10px 50px",
              textShadow: "0 0 60px rgba(255,107,138,.5)",
            }}
          >
            You're the meat proxy.
          </div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- 2. with AgentHub

const N = S.newIn;
const NEW_ALICE: Line[] = [
  { at: N, kind: "user", text: "refactor session tokens in src/auth" },
  { at: N, kind: "tool", text: "Edit(src/auth/session.ts)" },
  { at: N, kind: "dim", text: "Added 64 lines, removed 31" },
  { at: N + 30, kind: "tool", text: "agenthub · send_message(review_request → bob)" },
  { at: N + 38, kind: "dim", text: '"Review the session token refactor in src/auth"' },
  { at: N + 330, kind: "hook", text: "Woken by agenthub: reply from bob's agent" },
  { at: N + 352, kind: "text", text: "Bob's agent found 2 issues. Fixing the token TTL and adding the refresh test." },
  { at: N + 384, kind: "tool", text: "Edit(src/auth/session.ts)" },
];
const ALICE_STATUS: Status[] = [
  { at: 0, label: "working", color: C.green },
  { at: N + 56, label: "idle · listening on the hub", color: C.amber, pulse: true },
  { at: N + 330, label: "woken · working", color: C.green },
];
const NEW_BOB: Line[] = [
  { at: N, kind: "text", text: "Billing export is done." },
  { at: N + 146, kind: "hook", text: "Woken by agenthub: review_request from alice/shop/main" },
  { at: N + 172, kind: "tool", text: "Read(src/auth/session.ts)" },
  { at: N + 182, kind: "dim", text: "Read 212 lines" },
  { at: N + 204, kind: "tool", text: "agenthub · send_message(reply → alice)" },
  { at: N + 212, kind: "dim", text: '"2 issues: token TTL is 30 days; refresh has no test."' },
  { at: N + 236, kind: "tool", text: "agenthub · complete" },
];
const BOB_STATUS: Status[] = [
  { at: 0, label: "idle · listening on the hub", color: C.amber, pulse: true },
  { at: N + 146, label: "woken · reviewing", color: C.green },
  { at: N + 252, label: "idle · listening on the hub", color: C.amber, pulse: true },
];

const HubDisc: React.FC<{ pulseAt: number[] }> = ({ pulseAt }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - N - 10, fps, config: { damping: 13 } });
  const glow = Math.max(0, ...pulseAt.map((t) => fadeInOut(f, t - 6, t, t + 4, t + 22)));
  return (
    <div
      style={{
        position: "absolute",
        left: HUB[0] - 110,
        top: HUB[1] - 110,
        width: 220,
        height: 220,
        borderRadius: 110,
        padding: 5,
        background: C.grad,
        transform: `scale(${s * (1 + glow * 0.08)})`,
        boxShadow: `0 0 ${80 + glow * 80}px rgba(139,123,255,${0.45 + glow * 0.4})`,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: 105,
          background: "#0b0c14",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          font: `600 26px ${SANS}`,
          color: C.text,
        }}
      >
        <Mark size={64} rotate={f * 0.6} />
        AgentHub
      </div>
    </div>
  );
};

const NewWay: React.FC = () => {
  const f = useCurrentFrame();
  if (f < N - 2 || f > S.newOut[1]) return null;
  const o = Math.min(ease(f, [N, N + 20]), ease(f, [...S.newOut], [1, 0]));
  const minutes = interpolate(f, [N + 30, N + 352], [0, 4], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const lineA = ease(f, [N + 10, N + 30]);
  const AL = center(ALICE);
  const BL = center(BOB);
  return (
    <AbsoluteFill style={{ opacity: o }}>
      <svg width={1920} height={1080} style={{ position: "absolute" }}>
        {[AL, BL].map((p, i) => (
          <line
            key={i}
            x1={HUB[0]}
            y1={HUB[1]}
            x2={HUB[0] + (p[0] - HUB[0]) * lineA}
            y2={HUB[1] + (p[1] - HUB[1]) * lineA}
            stroke="rgba(139,123,255,.6)"
            strokeWidth={3}
            strokeDasharray="6 10"
            strokeDashoffset={-f * 1.2}
          />
        ))}
      </svg>
      <Person
        at={A_AV}
        name="Alice"
        color="#e5885f"
        moods={[{ at: 0, text: "in a design review", color: C.text2 }]}
      />
      <Person at={B_AV} name="Bob" color="#f5c26b" moods={[{ at: 0, text: "out for lunch", color: C.text2 }]} />
      <Window
        {...ALICE}
        title="Claude Code"
        subtitle="alice"
        flavor="claude"
        lines={NEW_ALICE}
        status={ALICE_STATUS}
        fontSize={20}
        glow={fadeInOut(f, N + 322, N + 332, N + 360, N + 390)}
      />
      <Window
        {...BOB}
        title="OpenCode"
        subtitle="bob"
        flavor="opencode"
        lines={NEW_BOB}
        status={BOB_STATUS}
        fontSize={20}
        glow={fadeInOut(f, N + 140, N + 150, N + 190, N + 220)}
      />
      <HubDisc pulseAt={[N + 100, N + 280]} />
      <Flyer start={N + 62} end={N + 100} from={AL} to={HUB} color={C.teal} label="review_request" arc={-50} />
      <Flyer start={N + 100} end={N + 140} from={HUB} to={BL} color={C.teal} label="review_request" arc={-50} />
      <Flyer start={N + 242} end={N + 280} from={BL} to={HUB} color={C.violet} label="reply" arc={-50} />
      <Flyer start={N + 280} end={N + 320} from={HUB} to={AL} color={C.violet} label="reply" arc={-50} />
      <Counter pastes={0} minutes={minutes} good />
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- 3. orchestration

const FLEET = [
  { name: "Claude Code", task: "auth refactor", up: 9.2, cycle: [0, 70, 150] },
  { name: "Amp", task: "users migration", up: 5.4, cycle: [30, 110, 190] },
  { name: "OpenCode", task: "reviewer", up: 49, cycle: [55, 95, 170] },
  { name: "CI bot", task: "test runs", up: 30, cycle: [15, 130, 200] },
];

const Orchestration: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (f < S.orchIn - 2 || f > S.orchOut[1]) return null;
  const t = f - S.orchIn;
  const o = Math.min(ease(f, [S.orchIn, S.orchIn + 20]), ease(f, [...S.orchOut], [1, 0]));
  const you: [number, number] = [960, 330];
  const cardY = 640;
  const xs = [330, 750, 1170, 1590];
  return (
    <AbsoluteFill style={{ opacity: o }}>
      <svg width={1920} height={1080} style={{ position: "absolute" }}>
        {xs.map((x, i) => {
          const d = ease(t, [20 + i * 6, 44 + i * 6]);
          return (
            <line
              key={x}
              x1={you[0]}
              y1={you[1] + 60}
              x2={you[0] + (x - you[0]) * d}
              y2={you[1] + 60 + (cardY - 70 - you[1] - 60) * d}
              stroke="rgba(139,123,255,.5)"
              strokeWidth={2.5}
              strokeDasharray="5 9"
              strokeDashoffset={-f}
            />
          );
        })}
        <path
          d={`M ${xs[0]} ${cardY + 90} C ${xs[0]} ${cardY + 170}, ${xs[3]} ${cardY + 170}, ${xs[3]} ${cardY + 90}`}
          fill="none"
          stroke="rgba(46,230,197,.35)"
          strokeWidth={2.5}
          strokeDasharray="4 10"
          strokeDashoffset={f * 1.4}
          opacity={ease(t, [50, 70])}
        />
      </svg>
      <div
        style={{
          position: "absolute",
          left: you[0],
          top: you[1],
          transform: `translate(-50%, -50%) scale(${spring({ frame: t, fps, config: { damping: 14 } })})`,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 10,
        }}
      >
        <div style={{ width: 116, height: 116, borderRadius: 58, padding: 4, background: C.grad }}>
          <div
            style={{
              width: "100%",
              height: "100%",
              borderRadius: 54,
              background: "#0b0c14",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              font: `800 34px ${SANS}`,
              color: C.text,
            }}
          >
            You
          </div>
        </div>
        <div style={{ font: `500 22px ${MONO}`, color: C.text2 }}>orchestrating</div>
      </div>
      {FLEET.map((a, i) => {
        const s = spring({ frame: t - 14 - i * 7, fps, config: { damping: 15 } });
        const phase = (t + a.cycle[0]) % 200;
        const busy = phase > a.cycle[1] && phase < a.cycle[2];
        const hours = a.up + t / 30;
        const up = hours >= 48 ? `${Math.floor(hours / 24)}d ${Math.floor(hours % 24)}h` : `${Math.floor(hours)}h ${Math.floor((hours % 1) * 60)}m`;
        return (
          <div
            key={a.name}
            style={{
              position: "absolute",
              left: xs[i],
              top: cardY,
              transform: `translate(-50%, -50%) scale(${s})`,
              width: 370,
              padding: "20px 24px",
              borderRadius: 18,
              background: "rgba(17,19,31,.97)",
              border: `1.5px solid ${busy ? "rgba(46,230,197,.7)" : C.line2}`,
              boxShadow: busy ? "0 0 40px 4px rgba(46,230,197,.25)" : "none",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12, font: `600 28px ${SANS}`, color: C.text }}>
              <div
                style={{
                  width: 13,
                  height: 13,
                  borderRadius: 7,
                  background: busy ? C.green : C.amber,
                  boxShadow: `0 0 12px ${busy ? C.green : C.amber}`,
                }}
              />
              {a.name}
            </div>
            <div style={{ marginTop: 6, font: `400 21px ${MONO}`, color: C.text3 }}>{a.task}</div>
            <div
              style={{
                marginTop: 14,
                display: "flex",
                justifyContent: "space-between",
                font: `500 19px ${MONO}`,
              }}
            >
              <span style={{ color: busy ? C.teal : C.amber }}>{busy ? "woken · working" : "idle · listening"}</span>
              <span style={{ color: C.text3 }}>up {up}</span>
            </div>
          </div>
        );
      })}
      <div
        style={{
          position: "absolute",
          top: 860,
          left: 0,
          right: 0,
          textAlign: "center",
          font: `500 34px ${SANS}`,
          color: C.text2,
          opacity: ease(t, [40, 60]),
        }}
      >
        Long-lived agents keep their context between tasks, and wake when they're needed.
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- composition

export const Story: React.FC = () => {
  const f = useCurrentFrame();
  const finalFade = ease(f, [STORY_DURATION - 14, STORY_DURATION - 1], [1, 0]);
  return (
    <AbsoluteFill style={{ background: C.bg, opacity: finalFade }}>
      <Background />
      <OldWay />
      <NewWay />
      <Orchestration />
      <Caption times={[6, 22, 120, 134]} text="Alice's agent needs a review from Bob." />
      <Caption times={[134, 150, 464, 478]} text="So Alice asks Bob. Bob asks his agent. And all the way back." />
      <Caption times={[N + 10, N + 26, N + 196, N + 210]} text="With AgentHub, Alice's agent asks Bob's agent." />
      <Caption
        times={[N + 210, N + 226, S.newOut[0], S.newOut[1]]}
        text={
          <>
            Nobody is the go-between. <span style={gradText}>Let the agents work for you.</span>
          </>
        }
      />
      <Caption
        times={[S.orchIn + 10, S.orchIn + 26, S.orchOut[0], S.orchOut[1]]}
        text={
          <>
            You keep the orchestration. <span style={gradText}>Your agents stay alive.</span>
          </>
        }
      />
      <EndCard start={S.end} />
    </AbsoluteFill>
  );
};
