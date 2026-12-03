const reports = {
  day: {
    label: "24 hours",
    prs: 8,
    tokens: "1.4m",
    output: "210k",
    cost: "$11",
    repos: [5, 2, 1],
    agents: ["800k", "500k", "100k"],
  },
  week: {
    label: "7 days",
    prs: 42,
    tokens: "8.4m",
    output: "1.2m",
    cost: "$63",
    repos: [24, 13, 5],
    agents: ["4.6m", "3.1m", "700k"],
  },
  month: {
    label: "30 days",
    prs: 176,
    tokens: "34m",
    output: "4.8m",
    cost: "$254",
    repos: [96, 55, 25],
    agents: ["19m", "12m", "3m"],
  },
};

const periods = document.querySelectorAll("[data-window]");
function showReport(button) {
  const report = reports[button.dataset.window];
  periods.forEach((item) =>
    item.setAttribute("aria-pressed", String(item.dataset.window === button.dataset.window)),
  );
  document.getElementById("hero-merges").textContent = report.repos[0];
  document.getElementById("hero-window").textContent = report.label;
  for (const metric of ["prs", "tokens", "output", "cost"]) {
    document.getElementById(metric).textContent = report[metric];
  }
  document.querySelectorAll("#repos td").forEach((cell, index) => {
    cell.querySelector("span").textContent = report.repos[index];
    cell.querySelector("i").style.setProperty("--fill", (report.repos[index] / report.repos[0]) * 100 + "%");
  });
  document.querySelectorAll("#agents td").forEach((cell, index) => {
    cell.textContent = report.agents[index];
  });
  document.getElementById("demo-status").textContent =
    report.label + ", " + report.prs + " merged PRs, " + report.tokens + " total tokens.";
}
periods.forEach((button) => button.addEventListener("click", () => showReport(button)));

const copyButton = document.querySelector(".copy");
const command = document.getElementById("command");
const feedback = document.querySelector(".feedback");
let clearFeedback;
async function copyCommand() {
  clearTimeout(clearFeedback);
  try {
    await navigator.clipboard.writeText(command.textContent.trim());
    copyButton.setAttribute("data-copied", "");
    feedback.textContent = "Copied";
  } catch {
    copyButton.removeAttribute("data-copied");
    feedback.textContent = "Select the command to copy it.";
  }
  clearFeedback = setTimeout(() => {
    copyButton.removeAttribute("data-copied");
    feedback.textContent = "";
  }, 3000);
}
if ("CommandEvent" in window) {
  command.addEventListener("command", (event) => {
    if (event.command === "--copy") copyCommand();
  });
} else {
  copyButton.addEventListener("click", copyCommand);
}
