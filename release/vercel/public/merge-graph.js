// The three paths illustrate recent PRs in demo/atlas. The window total counts
// every sample merge in that repository, including older PRs outside this excerpt.
(() => {
  const canvas = document.getElementById("merge-graph");
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.replaceWith(Object.assign(new Image(), { src: "/assets/merge-history.png", alt: "" }));
    return;
  }
  const figure = canvas.closest("figure");
  const control = figure.querySelector(".playback");
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  const branches = [
    { label: "#128", name: "search", from: 0.05, to: 0.59, level: 0.2, color: "#c4fa73", phase: 0.09 },
    { label: "#131", name: "cache", from: 0.16, to: 0.75, level: 0.81, color: "#81d4bd", phase: 0.69 },
    { label: "#136", name: "cli", from: 0.48, to: 0.89, level: 0.34, color: "#d7b583", phase: 0.4 },
  ];
  const main = 0.56;
  let width, height, scale, backdrop;
  let visible = false;
  let paused = preference.matches;
  let frame = 0;
  let elapsed = 0;
  let previousTime = null;

  function xAt(fraction) {
    return 12 + fraction * (width - 24);
  }
  function point(branch, t) {
    // Smoothly fork from main, run parallel, then curve back into the merge.
    const travel = Math.min(1, t / 0.24, (1 - t) / 0.24);
    const blend = travel * travel * (3 - 2 * travel);
    return [
      xAt(branch.from + (branch.to - branch.from) * t),
      height * (main + (branch.level - main) * blend),
    ];
  }
  function dot(pen, x, y, radius, fill, stroke) {
    pen.beginPath();
    pen.arc(x, y, radius, 0, Math.PI * 2);
    if (fill) {
      pen.fillStyle = fill;
      pen.fill();
    }
    if (stroke) {
      pen.strokeStyle = stroke;
      pen.lineWidth = 1.5;
      pen.stroke();
    }
  }
  function branchPath(pen, branch, start, end) {
    pen.beginPath();
    pen.moveTo(...point(branch, start));
    const segments = Math.ceil(110 * (end - start));
    for (let i = 1; i <= segments; i++) pen.lineTo(...point(branch, start + ((end - start) * i) / segments));
    pen.stroke();
  }

  function buildBackdrop() {
    backdrop = document.createElement("canvas");
    backdrop.width = canvas.width;
    backdrop.height = canvas.height;
    const pen = backdrop.getContext("2d");
    pen.scale(scale, scale);
    pen.fillStyle = "#111814";
    pen.fillRect(0, 0, width, height);
    pen.fillStyle = "#334035";
    for (let x = 9; x < width; x += 14) {
      for (let y = 9; y < height; y += 14) pen.fillRect(x, y, 1.2, 1.2);
    }
    const rail = height * main;
    pen.lineWidth = 2;
    pen.strokeStyle = "#86a76c";
    pen.beginPath();
    pen.moveTo(0, rail);
    pen.lineTo(width, rail);
    pen.stroke();
    for (const branch of branches) {
      pen.strokeStyle = branch.color;
      pen.lineWidth = 2.2;
      branchPath(pen, branch, 0, 1);
      const labelX = xAt(branch.from + (branch.to - branch.from) * 0.44);
      const labelY = height * branch.level - 10;
      pen.textAlign = "center";
      pen.font = (width < 410 ? "11px" : "13px") + " Plex, monospace";
      pen.fillStyle = branch.color;
      pen.fillText(width < 460 ? branch.label : branch.label + " " + branch.name, labelX, labelY);
      for (const t of [0.31, 0.6]) dot(pen, ...point(branch, t), 3.2, "#111814", branch.color);
    }
    for (const branch of branches) {
      dot(pen, xAt(branch.from), rail, 3, "#111814", "#84967a");
      dot(pen, xAt(branch.to), rail, 6.3, "#111814", branch.color);
      dot(pen, xAt(branch.to), rail, 2.4, branch.color);
    }
    pen.fillStyle = "#e5f2dc";
    pen.font = "11px Plex, monospace";
    pen.textAlign = "right";
    pen.fillText("main", width - 8, rail - 10);
  }

  function paint() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(backdrop, 0, 0);
    ctx.scale(scale, scale);
    for (const branch of branches) {
      const t = (elapsed / 5300 + branch.phase) % 1;
      const travel = Math.min(1, t / 0.68);
      ctx.save();
      ctx.strokeStyle = branch.color;
      ctx.lineWidth = 3.2;
      ctx.shadowColor = branch.color;
      ctx.shadowBlur = 10;
      if (t < 0.68) {
        branchPath(ctx, branch, Math.max(0, travel - 0.105), travel);
        dot(ctx, ...point(branch, travel), 3.8, "#f1ffe2");
      } else {
        const arrival = (t - 0.68) / 0.32;
        const end = xAt(branch.to);
        const rail = main * height;
        ctx.globalAlpha = 1 - arrival;
        dot(ctx, end, rail, 7 + 19 * arrival, null, branch.color);
        dot(ctx, end + (width - end) * arrival, rail, 3, branch.color);
      }
      ctx.restore();
    }
  }
  function resize() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    buildBackdrop();
    paint();
  }
  function tick(time) {
    if (previousTime !== null) elapsed += time - previousTime;
    previousTime = time;
    paint();
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame);
    previousTime = null;
    const label = paused ? "Play animation" : "Pause animation";
    control.setAttribute("aria-label", label);
    control.title = label;
    control.toggleAttribute("data-paused", paused);
    if (!paused && visible && !document.hidden) frame = requestAnimationFrame(tick);
  }
  control.hidden = false;
  control.addEventListener("click", () => {
    paused = !paused;
    sync();
  });
  preference.addEventListener("change", () => {
    paused = preference.matches;
    sync();
  });
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  }).observe(figure);
  new ResizeObserver(resize).observe(canvas);
  document.fonts.ready.then(resize);
  resize();
  sync();
})();
