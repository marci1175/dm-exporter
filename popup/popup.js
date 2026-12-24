const $ = (id) => document.getElementById(id);
let tab = null;
let threadId = null;

async function sendToPage(msg) {
  try {
    return await browser.tabs.sendMessage(tab.id, msg);
  } catch (_) {
    // Tab was opened before the extension was installed: inject the script now.
    await browser.tabs.executeScript(tab.id, { file: "/content.js" });
    return await browser.tabs.sendMessage(tab.id, msg);
  }
}

function setContext(html, isError) {
  const el = $("context");
  el.textContent = "";
  if (typeof html === "string") el.textContent = html;
  else el.append(...html);
}

function render(state) {
  const running = state.status === "running";
  const panel = $("progress");
  panel.hidden = state.status === "idle";
  panel.className = "progress " + (state.status === "done" ? "done" : state.status === "error" ? "error" : "");

  $("statusText").textContent = state.message || "";
  $("detailText").textContent = state.detail || "";

  const bar = $("bar");
  const indeterminate = running && state.percent === null;
  bar.classList.toggle("indeterminate", indeterminate);
  $("fill").style.width = indeterminate ? "" : `${Math.round((state.percent || 0) * 100)}%`;

  $("cancelBtn").hidden = !running;
  $("exportBtn").disabled = running || !threadId;
  $("exportBtn").textContent = running ? "Exporting…" : "Export";
  $("range").disabled = $("format").disabled = running;
}

async function init() {
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https:\/\/www\.instagram\.com\//.test(tab.url || "")) {
    setContext("Open instagram.com in this tab, then open a conversation.");
    return;
  }

  let ctx;
  try {
    ctx = await sendToPage({ type: "getContext" });
  } catch (_) {
    setContext("Couldn't reach the page. Reload Instagram and try again.");
    return;
  }

  threadId = ctx.threadId;
  if (!threadId) {
    setContext("Open a conversation in Instagram Direct, then click the extension again.");
    render(ctx.state);
    return;
  }

  setContext("Conversation detected. Loading name…");
  render(ctx.state);

  sendToPage({ type: "getInfo" }).then((info) => {
    const strong = document.createElement("strong");
    strong.textContent = (info && info.title) || `#${threadId.slice(0, 10)}…`;
    setContext(["Exporting: ", strong]);
  });
}

$("exportBtn").addEventListener("click", async () => {
  render({ status: "running", message: "Starting…", detail: "", percent: 0 });
  await sendToPage({ type: "startExport", range: $("range").value, format: $("format").value });
});

$("cancelBtn").addEventListener("click", () => {
  $("cancelBtn").hidden = true;
  $("statusText").textContent = "Cancelling…";
  sendToPage({ type: "cancel" });
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "progress") render(msg.state);
});

init();
