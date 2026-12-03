const copyButton = document.querySelector(".copy");
const command = document.getElementById("command");
const feedback = document.querySelector(".feedback");
let clearFeedback;
async function copyCommand() {
  clearTimeout(clearFeedback);
  try {
    await navigator.clipboard.writeText(command.textContent.trim());
    feedback.textContent = "Copied";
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
  }, 3000);
}
copyButton.addEventListener("click", copyCommand);
copyButton.hidden = false;
