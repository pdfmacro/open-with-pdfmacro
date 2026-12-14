/**
 * The permission step, in the one place a real user gesture exists.
 *
 * A service worker cannot call `chrome.permissions.request()` — it throws
 * "This function must be called during a user gesture", and a gesture does
 * not carry into the worker from a context-menu or action click (measured).
 * A click on THIS page does count, so the request lives here.
 *
 * TWO MODES, because Chrome treats the two cases completely differently:
 *
 *   site  — a cross-origin PDF. Requestable at runtime, for ONE origin, which
 *           is why the extension can ask at the moment of use instead of
 *           demanding every site at install.
 *   file  — a PDF on the user's own computer. NOT requestable at all:
 *           `permissions.request({origins:["file:///*"]})` is refused, and
 *           declaring it as optional leaves it permanently ungranted. Only the
 *           user's own "Allow access to file URLs" switch grants it. So this
 *           mode explains the switch rather than pretending to ask.
 *
 * The file mode exists because without it that case fell through to the site
 * flow and produced Chrome's raw "Only permissions specified in the manifest
 * may be requested" — a known limitation showing up as a platform error.
 */
const params = new URLSearchParams(location.search);
const target = params.get("url") || "";
const mode = params.get("mode") === "file" ? "file" : "site";

const note = document.getElementById("note");

function show(id) {
  document.getElementById(id).hidden = false;
}

function retry() {
  return chrome.runtime.sendMessage({
    channel: "pdfmacro-handoff",
    cmd: "retry",
    url: target,
  });
}

if (mode === "file") {
  show("file-mode");
  // The direct address for this specific extension, so the user lands on the
  // right row rather than hunting through a list.
  document.getElementById("ext-url").textContent =
    `chrome://extensions/?id=${chrome.runtime.id}`;

  document.getElementById("cancel-file").addEventListener("click", () => window.close());

  document.getElementById("retry").addEventListener("click", async () => {
    const allowed = await chrome.extension.isAllowedFileSchemeAccess();
    if (!allowed) {
      note.className = "note err";
      note.textContent =
        "Still off — check that “Allow access to file URLs” is switched on for this extension, then press Try again.";
      return;
    }
    note.className = "note";
    note.textContent = "Opening…";
    await retry();
    window.close();
  });
} else {
  show("site-mode");

  let origin = "";
  try {
    origin = new URL(target).origin;
  } catch {
    origin = "";
  }
  document.getElementById("origin").textContent = origin || "(unknown site)";

  document.getElementById("cancel").addEventListener("click", () => window.close());

  document.getElementById("allow").addEventListener("click", async () => {
    if (!origin) return;
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    } catch (err) {
      note.className = "note err";
      note.textContent = `Could not ask for permission: ${err.message}`;
      return;
    }
    if (!granted) {
      note.className = "note";
      note.textContent = "Permission was not granted, so the file was not opened.";
      return;
    }
    note.className = "note";
    note.textContent = "Opening…";
    await retry();
    window.close();
  });
}
