// Receives finished exports from the content script and saves them to disk.
browser.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "saveFile") return;

  const blob = new Blob([msg.content], { type: msg.mime });
  const url = URL.createObjectURL(blob);

  return browser.downloads
    .download({ url, filename: msg.filename, saveAs: false, conflictAction: "uniquify" })
    .then((id) => {
      const onChanged = (delta) => {
        if (delta.id === id && delta.state && delta.state.current !== "in_progress") {
          browser.downloads.onChanged.removeListener(onChanged);
          URL.revokeObjectURL(url);
        }
      };
      browser.downloads.onChanged.addListener(onChanged);
      return { ok: true };
    })
    .catch((err) => {
      URL.revokeObjectURL(url);
      return { ok: false, error: String(err && err.message ? err.message : err) };
    });
});
