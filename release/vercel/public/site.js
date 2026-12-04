const copyButton = document.querySelector(".copy");
const command = document.getElementById("command");
const feedback = document.querySelector(".feedback");
let clearFeedback;
async function copyCommand() {
  clearTimeout(clearFeedback);
  try {
    await navigator.clipboard.writeText(command.textContent.trim());
    feedback.textContent = "Copied";
    copyButton.classList.add("done");
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    feedback.textContent = "Command selected. Copy it from your browser.";
  }
  clearFeedback = setTimeout(() => {
    feedback.textContent = "";
    copyButton.classList.remove("done");
  }, 3000);
}
copyButton.addEventListener("click", copyCommand);
copyButton.hidden = false;

const integrations = document.querySelector(".integrations");
const track = integrations.querySelector(".harness-track");
const repeatedList = track.firstElementChild.cloneNode(true);
repeatedList.removeAttribute("aria-labelledby");
repeatedList.setAttribute("aria-hidden", "true");
track.append(repeatedList);
integrations.toggleAttribute("data-loop", true);
