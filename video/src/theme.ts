import { Easing, interpolate } from "remotion";
import { loadFont as loadInter } from "@remotion/google-fonts/Inter";
import { loadFont as loadMono } from "@remotion/google-fonts/JetBrainsMono";

// The previous website's dark tokens. The current site's light design is in light.ts.
export const C = {
  bg: "#07080d",
  panel: "rgba(17, 19, 31, 0.97)",
  line: "rgba(255, 255, 255, 0.08)",
  line2: "rgba(255, 255, 255, 0.14)",
  text: "#eceef6",
  text2: "#a6abc2",
  text3: "#6d7290",
  violet: "#8b7bff",
  teal: "#2ee6c5",
  amber: "#ffb547",
  green: "#3ee07a",
  grad: "linear-gradient(120deg, #a597ff 0%, #8b7bff 35%, #2ee6c5 100%)",
};

export const SANS = loadInter("normal", {
  weights: ["400", "500", "600", "700", "800"],
  subsets: ["latin"],
}).fontFamily;
export const MONO = loadMono("normal", {
  weights: ["400", "500", "600"],
  subsets: ["latin"],
}).fontFamily;

const EASE = Easing.bezier(0.2, 0.8, 0.2, 1);

/** Eased, clamped interpolation between two frames. */
export const ease = (
  frame: number,
  [from, to]: [number, number],
  [a, b]: [number, number] = [0, 1],
) =>
  interpolate(frame, [from, to], [a, b], {
    easing: EASE,
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

/** 0 → 1 at `inStart..inEnd`, then 1 → 0 at `outStart..outEnd`. */
export const fadeInOut = (
  frame: number,
  inStart: number,
  inEnd: number,
  outStart: number,
  outEnd: number,
) => Math.min(ease(frame, [inStart, inEnd]), ease(frame, [outStart, outEnd], [1, 0]));
