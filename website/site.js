/* The new site's script: the theme button, the agent picker in "Get started" (from agents.js) and the copy buttons. */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  /* ---------- Theme: system, light or dark, kept in localStorage ---------- */
  // The <head> script applies a saved choice before the page paints; this is only the button.
  (function theme() {
    const button = $(".theme-toggle");
    if (!button) return;
    const root = document.documentElement;
    const metas = $$('meta[name="theme-color"]').map((m) => [m, m.content]);
    const COLORS = { light: "#f7f6f2", dark: "#111110" };
    const NEXT = { system: "light", light: "dark", dark: "system" };
    const apply = (mode) => {
      if (mode === "system") root.removeAttribute("data-theme");
      else root.dataset.theme = mode;
      for (const [m, original] of metas) m.content = mode === "system" ? original : COLORS[mode];
      button.dataset.mode = mode;
      button.setAttribute("aria-label", `Theme: ${mode}`);
      button.title = `Theme: ${mode} (click for ${NEXT[mode]})`;
    };
    apply(root.dataset.theme || "system");
    button.addEventListener("click", () => {
      const mode = NEXT[button.dataset.mode] || "system";
      try {
        if (mode === "system") localStorage.removeItem("theme");
        else localStorage.setItem("theme", mode);
      } catch {}
      apply(mode);
    });
  })();

  /* ---------- Get started: agent picker and OS switch ---------- */
  // The agents come from agents.js. Without it the page keeps its static Claude Code steps.
  (function setup() {
    const section = $("#start");
    const agents = window.AGENTHUB_AGENTS;
    const select = section && $("#agent-select", section);
    if (!select || !Array.isArray(agents) || !agents.length) return;
    const byId = new Map(agents.map((a) => [a.id, a]));
    const osButtons = $$(".os", section);
    const platform = navigator.userAgentData?.platform || navigator.platform || "";
    const state = { id: byId.has("claude") ? "claude" : agents[0].id, os: /win/i.test(platform) ? "win" : "unix" };
    const fromUrl = new URLSearchParams(location.search).get("agent");
    if (fromUrl && byId.has(fromUrl)) state.id = fromUrl;

    // Dropdown: supported agents first, then the coming-soon ones, then the generic entry.
    select.textContent = "";
    const groups = [
      ["Supported", (a) => a.status === "supported"],
      ["Coming soon (works today over MCP)", (a) => a.status === "soon"],
      ["Anything else", (a) => a.status !== "supported" && a.status !== "soon"],
    ];
    for (const [label, test] of groups) {
      const list = agents.filter(test);
      if (!list.length) continue;
      const g = document.createElement("optgroup");
      g.label = label;
      for (const a of list) g.append(new Option(a.name, a.id));
      select.append(g);
    }

    const CAPS = [
      ["plugin", "One-step install"],
      ["notices", "Notices during a turn"],
      ["idle", "Catches messages before going idle"],
      ["wake", "Wakes up when idle"],
    ];
    const LEVEL = { yes: "Yes", part: "Partly", no: "No", soon: "Coming soon", later: "Later" };
    const BADGE = { supported: ["Plugin available", "is-supported"], soon: ["Coming soon", "is-soon"], mcp: ["Plain MCP", "is-mcp"] };
    const capsEl = $("#agent-caps", section);
    const badge = $("#agent-badge", section);
    const soonEl = $("#agent-soon", section);
    const code = $("#install-code", section);
    const note = $("#install-note", section);
    const pulse = (el) => { el.classList.toggle("swap-in", false); void el.offsetWidth; el.classList.add("swap-in"); };

    const renderAgent = (a, animate) => {
      const [label, cls] = a.status === "supported" && a.caps?.plugin?.[0] !== "yes" ? ["Hooks available", "is-supported"] : BADGE[a.status] || BADGE.mcp;
      badge.textContent = label;
      badge.className = `picker-badge ${cls}`;
      soonEl.hidden = !a.soon;
      $("#agent-soon-text", section).textContent = a.soon || "";

      capsEl.textContent = "";
      for (const [key, title] of CAPS) {
        const [level, text] = a.caps?.[key] || ["no", ""];
        const li = document.createElement("li");
        li.className = `cap cap-${level}`;
        li.innerHTML = '<span class="cap-head"><span class="cap-title"></span><span class="cap-level"></span></span><span class="cap-note"></span>';
        $(".cap-title", li).textContent = title;
        $(".cap-level", li).textContent = LEVEL[level] || level;
        $(".cap-note", li).textContent = text;
        capsEl.append(li);
      }

      // Install text and notes are trusted HTML from agents.js; the code is shown as plain text.
      $("#install-title", section).textContent = a.install.title;
      $("#install-text", section).innerHTML = a.install.text;
      $("code", code).textContent = a.install.code;
      note.hidden = !a.install.note;
      note.innerHTML = a.install.note || "";
      if (animate) { pulse(code); pulse(capsEl); }
      // The house-rules step is step 3 when a CLI step comes before it, else step 2.
      $$("[data-n-after-cli]", section).forEach((n) => (n.textContent = a.cli ? "3" : "2"));
    };

    // Elements carry data-when="<flag> ..." and, for code blocks, data-os; show those matching both.
    const render = (animate) => {
      const a = byId.get(state.id);
      const flags = new Set([a.cli && `cli-${a.cli}`, a.rules && "rules"].filter(Boolean));
      select.value = a.id;
      renderAgent(a, animate);
      osButtons.forEach((b) => { const on = b.dataset.os === state.os; b.classList.toggle("is-active", on); b.setAttribute("aria-selected", String(on)); });
      $$("[data-when], .code[data-os]", section).forEach((el) => {
        const whenOk = !el.dataset.when || el.dataset.when.split(" ").some((f) => flags.has(f));
        const osOk = !el.classList.contains("code") || !el.dataset.os || el.dataset.os === state.os;
        const on = whenOk && osOk;
        const was = !el.hidden;
        el.hidden = !on;
        if (on) el.classList.add("in");
        if (animate && on && !was && el.classList.contains("code")) pulse(el);
      });
    };
    select.addEventListener("change", () => {
      state.id = select.value;
      render(true);
      try { history.replaceState(null, "", `?agent=${encodeURIComponent(state.id)}#start`); } catch {}
    });
    osButtons.forEach((b) => b.addEventListener("click", () => { state.os = b.dataset.os; render(true); }));
    render(false);
  })();

  /* ---------- Copy buttons ---------- */
  $$(".copy").forEach((btn) => {
    const label = btn.textContent;
    btn.addEventListener("click", async () => {
      let text = btn.dataset.copy;
      if (text == null) {
        // Copy the code without file-name comments, which would break JSON or TOML.
        const pre = $("pre", btn.closest(".code")).cloneNode(true);
        $$(".fn", pre).forEach((n) => n.remove());
        text = pre.textContent;
      }
      try {
        await navigator.clipboard.writeText(text.trim());
        btn.textContent = "Copied";
        btn.classList.add("done");
      } catch {
        btn.textContent = "Press ⌘C";
      }
      setTimeout(() => { btn.textContent = label; btn.classList.remove("done"); }, 1600);
    });
  });
})();
