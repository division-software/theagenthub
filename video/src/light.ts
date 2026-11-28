import { loadFont as loadInter } from "@remotion/google-fonts/Inter";
import { loadFont as loadTight } from "@remotion/google-fonts/InterTight";
import { loadFont as loadMono } from "@remotion/google-fonts/JetBrainsMono";

// The website's new design (website/site.css): light and editorial, one accent colour.
export const L = {
  bg: "#f7f6f2",
  bg2: "#efede6",
  surface: "#ffffff",
  ink: "#141413",
  ink2: "#4b4a45",
  ink3: "#8a877e",
  line: "#e4e1d8",
  line2: "#d6d2c6",
  accent: "#4f3df0",
  accentSoft: "#ecebff",
  ok: "#1f9d63",
  okSoft: "#e3f4ea",
  wait: "#c27c0e",
  waitSoft: "#fbefd9",
  shadow: "0 1px 2px rgba(20,20,19,.05), 0 24px 60px -24px rgba(20,20,19,.22)",
};

export const SANS = loadInter("normal", { weights: ["400", "500", "600", "700"], subsets: ["latin"] }).fontFamily;
export const DISPLAY = loadTight("normal", { weights: ["700", "800"], subsets: ["latin"] }).fontFamily;
export const MONO = loadMono("normal", { weights: ["400", "500"], subsets: ["latin"] }).fontFamily;
