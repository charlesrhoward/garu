// A frame is the released CLI's ANSI output, captured in a real tmux pane.
// xterm interprets its colors, box drawing and character positions.
const demo = document.getElementById("terminal-demo");
const observer = new IntersectionObserver(
  ([entry]) => {
    if (entry.isIntersecting) {
      observer.disconnect();
      loadDemo().catch(() => {
        // The native terminal still is also the no-JavaScript preview.
      });
    }
  },
  { rootMargin: "300px" },
);
observer.observe(demo);

async function loadDemo() {
  const [{ Terminal }, data] = await Promise.all([
    import("/vendor/xterm/xterm.mjs"),
    fetch("/assets/demo.json").then((response) => {
      if (!response.ok) throw new Error("Sample session unavailable");
      return response.json();
    }),
  ]);
  const pane = demo.querySelector(".demo-pane");
  const screen = demo.querySelector(".demo-screen");
  const still = demo.querySelector(".demo-still");
  const buttons = [...demo.querySelectorAll("[data-window]")];
  const restart = demo.querySelector(".run-demo");
  const status = demo.querySelector("#demo-status");
  const layouts = Object.values(data.layouts).sort((a, b) => a.cols - b.cols);
  const term = new Terminal({
    cols: 112,
    rows: 27,
    fontSize: 15,
    fontFamily: "Menlo, Consolas, monospace",
    disableStdin: true,
    scrollback: 0,
    theme: { background: "#09090b", foreground: "#f4f4f5" },
    allowProposedApi: false,
  });
  term.open(screen);
  const tty = screen.querySelector(".xterm-screen");
  let period = 0;
  let compact = false;
  let closed = false;
  let refreshTimer;
  let layout;
  let pending = Promise.resolve();
  const labels = ["24 hours", "7 days", "30 days"];
  function fit() {
    const scale = pane.clientWidth / tty.offsetWidth;
    if (!Number.isFinite(scale) || !scale) return;
    screen.style.transform = "scale(" + scale + ")";
    pane.style.height = Math.ceil(tty.offsetHeight * scale) + "px";
  }
  function render() {
    const { cols, rows } = layout;
    const mode = compact || !layout.full ? "compact" : "full";
    const frame = layout[mode][period].slice();
    if (refreshTimer !== undefined) Object.assign(frame, layout[mode + "Refresh"][period]);
    const text = frame.join("\r\n");
    // Finish the previous terminal write before advancing or resizing again.
    pending = pending.then(
      () =>
        new Promise((resolve) => {
          term.resize(cols, rows);
          term.write("\x1b[0m\x1b[2J\x1b[H\x1b[?25l" + text, resolve);
        }),
    );
    pending.then(() => {
      fit();
      still.hidden = true;
    });
    buttons.forEach((button, index) =>
      button.setAttribute("aria-pressed", String(index === period && !closed)),
    );
    const plain = frame.map((row) => row.replace(/\x1b\[[\d;:]*m/g, "").trimEnd());
    const tableStart = plain.findIndex((row) => row.includes("┌ Shipping"));
    document.getElementById("demo-details").textContent =
      tableStart < 0
        ? ""
        : plain.slice(tableStart, plain.findIndex((row) => row.includes("└")) + 1).join("\n");
    const report = data.periods[period];
    status.textContent =
      labels[period] +
      ", " +
      report.prs +
      " merged PRs, " +
      report.tokens.toLocaleString("en-US") +
      " total tokens, " +
      report.output.toLocaleString("en-US") +
      " output tokens, estimated cost $" +
      report.cost.toFixed(2) +
      ".";
  }
  function resize() {
    const next = layouts.filter((item) => item.cols * 7.8 <= pane.clientWidth).pop() || layouts[0];
    if (layout !== next) {
      layout = next;
      if (!closed) render();
    } else {
      fit();
    }
  }
  function select(index) {
    period = (index + labels.length) % labels.length;
    closed = false;
    restart.hidden = true;
    screen.hidden = false;
    render();
  }
  function quit() {
    closed = true;
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    screen.hidden = true;
    restart.hidden = false;
    buttons.forEach((button) => button.setAttribute("aria-pressed", "false"));
    status.textContent = "Sample session closed.";
    document.getElementById("demo-details").textContent = "";
    restart.focus();
  }
  buttons.forEach((button, index) => button.addEventListener("click", () => select(index)));
  restart.addEventListener("click", () => {
    compact = false;
    select(0);
    pane.focus();
  });
  pane.addEventListener("keydown", (event) => {
    if (event.target !== pane || closed || event.metaKey || event.altKey) return;
    if (event.key === "q" || (event.ctrlKey && event.key === "c")) quit();
    else if (event.ctrlKey) return;
    else if (/^[123]$/.test(event.key)) select(Number(event.key) - 1);
    else if (event.key === "ArrowRight" || (event.key === "Tab" && !event.shiftKey)) select(period + 1);
    else if (event.key === "ArrowLeft") select(period - 1);
    else if (event.key === "c" && layout.full) {
      compact = !compact;
      render();
    } else if (event.key === "r" && refreshTimer === undefined) {
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        render();
      }, 500);
      render();
      status.textContent = "Refreshing sample.";
    } else if (event.key === "Escape") buttons[period].focus();
    else return;
    event.preventDefault();
  });
  // The TUI's period strip is also a touch target in the web preview.
  pane.addEventListener("click", (event) => {
    if (closed || event.target === restart) return;
    pane.focus({ preventScroll: true });
    if (compact || !layout.full) return;
    const rect = pane.getBoundingClientRect();
    const row = Math.floor(((event.clientY - rect.top) / rect.height) * layout.rows);
    const col = Math.floor(((event.clientX - rect.left) / rect.width) * layout.cols);
    const line = layout.full[period][row]?.replace(/\x1b\[[\d;:]*m/g, "");
    if (!line?.includes("showing ")) return;
    labels.forEach((label, index) => {
      const start = line.indexOf(label);
      if (start >= 0 && col >= start - 2 && col < start + label.length) select(index);
    });
  });
  resize();
  new ResizeObserver(resize).observe(pane);
  pane.tabIndex = 0;
  pane.setAttribute(
    "aria-label",
    "Garu sample terminal. Use 1, 2, 3 or arrow keys for periods, C for compact, R to refresh, Q to quit. Shift Tab or Escape leaves the terminal.",
  );
  demo.querySelector(".periods").hidden = false;
  demo.querySelector(".window-hint").hidden = false;
}
