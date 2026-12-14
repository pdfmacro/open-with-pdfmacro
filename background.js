/**
 * "Open with PDFMacro" — the background service worker.
 *
 * WHAT THIS EXTENSION IS, AND DELIBERATELY IS NOT. It does not contain a PDF
 * editor. It finds a PDF on the web, fetches its bytes, and hands them to the
 * PDFMacro web app, which does all the work on the user's own device exactly
 * as it always has. Bundling the editor was investigated and rejected: the
 * app is TanStack Start with SSR, server functions and Supabase auth, none of
 * which run from a `chrome-extension://` origin — and on top of that, the AI
 * stack loads WASM runtimes from CDNs, which Manifest V3 classifies as
 * remotely hosted code and the Chrome Web Store forbids.
 *
 * WHY THE EXTENSION EXISTS AT ALL, given the web app can already open files.
 * One capability, and it is the whole point: an extension service worker with
 * host permission can fetch a PDF cross-origin, with the user's cookies. The
 * web app cannot — it deliberately performs no network fetches whatsoever,
 * and CORS would stop it even if it tried. So the extension does exactly the
 * one thing the page cannot do, and nothing else.
 *
 * THE PERMISSION STORY IS THE PRODUCT. This is a tool whose pitch is that
 * nothing leaves the device, so the install prompt has to be defensible:
 *
 *   - `contextMenus` + `activeTab`: no host access at install time.
 *   - `optional_host_permissions`, requested for ONE origin at the moment the
 *     user asks for a PDF from it. Not `<all_urls>` up front.
 *   - the content script is scoped to pdfmacro.com and nowhere else.
 *
 * The bytes travel extension → page and never anywhere else. There is no
 * telemetry, no analytics, and no remote endpoint in this extension.
 *
 * SAVE THIS PAGE AS PDF (v0.2). On an ordinary web page the button now saves
 * that page as a PDF that looks exactly like it. The extension takes
 * screenshots of the page as the user sees it, one screen at a time
 * (`captureVisibleTab`, which `activeTab` allows for the tab the user clicked
 * on), and records where every word and link sits (capture-page.js, injected
 * with `scripting` into that same tab). The PDFMacro web app then builds the
 * PDF on the device: the screenshots as the pages, the words as an invisible
 * text layer over them (selectable, searchable), the links clickable.
 *
 * Chosen over Chrome's own print engine on purpose: printing needs the
 * `debugger` permission, which puts "started debugging this browser" across
 * the tab, and uses the site's print styles, which often rearrange or hide
 * the page. `scripting` adds no install warning, and nothing is captured
 * until the user clicks.
 */

const APP_ORIGIN = "https://pdfmacro.com";
const APP_URL = `${APP_ORIGIN}/workspace`;

/**
 * Extension messaging is JSON, not structured clone, so an ArrayBuffer cannot
 * simply be posted across. The bytes are base64'd and handed over in chunks
 * that the content script reassembles.
 *
 * CHUNKED RATHER THAN ONE MESSAGE, because the failure mode of a single
 * message is a cliff: it works for every PDF anyone tests with and then fails
 * on someone's 200 MB discovery production, at the moment they most need it.
 * 4 MB of raw bytes is ~5.6 MB of base64 per message.
 */
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Handoffs waiting to be collected, keyed by a nonce that travels in the URL
 * fragment. In-memory only: an MV3 service worker can be torn down between
 * events, and the honest consequence of that is a failed handoff the user can
 * retry, not a copy of their document written to disk somewhere.
 */
const pending = new Map();

/** Chrome allows two captureVisibleTab calls a second; this keeps us under it. */
const CAPTURE_GAP_MS = 550;
let lastCaptureAt = 0;

function fileNameFor(title, url) {
  const base = (title || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  if (base) return `${base}.pdf`;
  try {
    return `${new URL(url).hostname}.pdf`;
  } catch {
    return "webpage.pdf";
  }
}

/**
 * Save the page in this tab as a PDF. Screenshots and layout only: nothing
 * leaves the computer, and the page is put back where the user left it.
 */
async function saveAsPdf(tab) {
  const target = { tabId: tab.id };
  try {
    await chrome.scripting.executeScript({ target, files: ["capture-page.js"] });
  } catch {
    /* the Web Store, chrome:// pages and the like refuse injection */
    await flash("!", "#b3261e");
    return { ok: false, reason: "this page can't be captured" };
  }
  const call = async (fn, arg) => {
    const [res] = await chrome.scripting.executeScript({
      target,
      func: (name, value) => window.__pdfmacroCapture[name](value),
      args: [fn, arg ?? null],
    });
    return res ? res.result : undefined;
  };
  try {
    const page = await call("prepare");
    const shots = [];
    for (let i = 0; i < page.positions.length; i++) {
      const { y } = await call("screen", { index: i, y: page.positions[i] });
      const wait = lastCaptureAt + CAPTURE_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      /* captureVisibleTab takes whatever tab is in front. If the user switched
         tabs, stop rather than put another page into this one's PDF. */
      const [front] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (!front || front.id !== tab.id) throw new Error("the tab was switched away during the capture");
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 90 });
      lastCaptureAt = Date.now();
      shots.push({ y, data: dataUrl.slice(dataUrl.indexOf(",") + 1) });
      chrome.action.setBadgeBackgroundColor({ color: "#3986E4" }).catch(() => {});
      chrome.action.setBadgeText({ text: `${i + 1}/${page.positions.length}` }).catch(() => {});
    }
    const { words, links } = await call("layout");
    await call("finish");
    const nonce = newNonce();
    pending.set(nonce, {
      kind: "webpage",
      name: fileNameFor(page.title, page.url),
      shots,
      layout: {
        url: page.url,
        title: page.title,
        width: page.width,
        height: page.height,
        viewportHeight: page.viewportHeight,
        dpr: page.dpr,
        truncated: page.truncated,
        shots: shots.map((s) => ({ y: s.y })),
        words,
        links,
      },
      createdAt: Date.now(),
    });
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
    await openApp(nonce);
    return { ok: true, nonce, screens: shots.length };
  } catch (err) {
    await call("finish").catch(() => {});
    await flash("!", "#b3261e");
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
}

function newNonce() {
  return crypto.randomUUID();
}

function baseName(url) {
  try {
    const path = new URL(url).pathname;
    const last = decodeURIComponent(path.split("/").filter(Boolean).pop() || "");
    if (last && /\.pdf$/i.test(last)) return last;
    if (last) return `${last}.pdf`;
  } catch {
    // fall through
  }
  return "document.pdf";
}

function toBase64(bytes) {
  let binary = "";
  const step = 0x8000; // avoid blowing the argument limit on String.fromCharCode
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function flash(text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    setTimeout(() => chrome.action.setBadgeText({ text: "" }), 4000);
  } catch {
    // Badge feedback is a nicety; never let it break the handoff.
  }
}

/**
 * MEASURED, AND IT CHANGED THE DESIGN: `chrome.permissions.request()` cannot
 * be called from here. From an extension service worker it throws
 *
 *     "This function must be called during a user gesture"
 *
 * because a gesture does not carry into the worker — not from a context-menu
 * click, not from an action click. The obvious workaround is to declare
 * all-sites host permissions at install time, and this extension will not do
 * that: "read all your data on every website" on the install prompt is
 * precisely the claim the product exists to avoid making.
 *
 * (Note for anyone editing these comments: an all-sites match pattern
 * contains the two characters that end a block comment, which silently
 * truncated this file and stopped the worker evaluating at all. Keep such
 * patterns in code, not in prose.)
 *
 * So the request happens where a real gesture exists — a small extension page
 * that names the one origin and asks. Two consequences, both acceptable:
 * cross-origin PDFs cost one extra click the first time per site, and the
 * user is told which site is about to be read and why, which is a better
 * disclosure than a blanket grant buried at install.
 */
async function hasHostAccess(url) {
  return chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] });
}

async function askForAccess(url) {
  const page = chrome.runtime.getURL(
    `permission.html?url=${encodeURIComponent(url)}`,
  );
  await chrome.tabs.create({ url: page, active: true });
}

async function fetchPdf(url) {
  // `credentials: "include"` so a PDF behind a session cookie — the case that
  // makes this extension worth having over copy-pasting a URL — actually
  // arrives instead of 401ing.
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(`the server returned ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  // Sniff rather than trust Content-Type: plenty of servers label PDFs
  // application/octet-stream, and a login page returned with status 200 is a
  // far more common failure than a mislabelled PDF.
  const header = String.fromCharCode(...buf.subarray(0, 5));
  if (header !== "%PDF-") throw new Error("that URL did not return a PDF");
  return buf;
}

/**
 * An already-open PDFMacro tab, or null.
 *
 * MEASURED: this needs host permission for our own origin. Without it,
 * `tabs.query({url})` returns ZERO matches and `tabs.query({})` hides every
 * tab's `url`, so the reuse branch below silently never fired and every
 * handoff opened a new tab. Declaring `https://pdfmacro.com/*` is what makes
 * it work — narrow, and it reveals nothing the content script's own match
 * pattern did not already say out loud.
 */
async function findAppTab() {
  const tabs = await chrome.tabs.query({ url: `${APP_ORIGIN}/*` });
  return tabs.length > 0 ? tabs[0] : null;
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return tab.id;
}

/**
 * Deliver a handoff to an open tab WITHOUT navigating it.
 *
 * Reuse used to be `tabs.update({url})`, which reloads the app. That was
 * harmless only because the reuse branch never actually ran; the moment the
 * host permission above made it run, navigating would have thrown away
 * whatever the user had open — unsaved edits included. So an existing tab is
 * told about the handoff by message instead, and only a brand-new tab carries
 * the nonce in its URL.
 */
async function openApp(nonce) {
  const existing = await findAppTab();
  if (existing) {
    await focusTab(existing);
    try {
      await chrome.tabs.sendMessage(existing.id, {
        channel: "pdfmacro-handoff",
        cmd: "incoming",
        nonce,
      });
      return existing.id;
    } catch {
      // No content script listening yet (tab still loading, or an older
      // build). Fall through to a fresh tab rather than dropping the file.
    }
  }
  const tab = await chrome.tabs.create({
    url: `${APP_URL}#pdfmacro-handoff=${nonce}`,
    active: true,
  });
  return tab.id;
}

/** No PDF in play — just put the user in the workspace. */
async function openWorkspace() {
  const existing = await findAppTab();
  // Focus, never navigate: re-pointing an open tab at /workspace would
  // discard the document already loaded in it.
  if (existing) return focusTab(existing);
  const tab = await chrome.tabs.create({ url: APP_URL, active: true });
  return tab.id;
}

/**
 * The one entry point. Exported so tests can drive it directly.
 *
 * The fetch is ATTEMPTED BEFORE any permission is asked for, deliberately.
 * `activeTab` already grants access to the tab the user invoked us from, so
 * the common case — a PDF Chrome is displaying, or a link on the same site —
 * needs no prompt at all. Asking first would have made every one of those a
 * question the user did not need to answer.
 */
async function openInPdfMacro(url) {
  if (!url) return { ok: false, reason: "no URL" };

  /**
   * LOCAL FILES ARE A SPECIAL CASE CHROME WILL NOT LET AN EXTENSION SOLVE.
   *
   * Measured, because the obvious designs both fail:
   *   - `permissions.request({origins: ["file:///*"]})` is refused outright.
   *   - Declaring it under `optional_host_permissions` leaves it permanently
   *     ungranted: the toggle reads on, `permissions.contains` still reports
   *     false, and the fetch fails.
   * Only an install-time `host_permissions` entry PLUS the user's own
   * "Allow access to file URLs" toggle works — and that toggle is off by
   * default, so the declaration alone grants nothing.
   *
   * This check exists because without it the code fell through to the
   * cross-origin permission page, which then hit Chrome's raw error: "Only
   * permissions specified in the manifest may be requested." A known
   * limitation surfacing as a cryptic platform error is worse than one that
   * explains itself.
   */
  if (url.startsWith("file:")) {
    const allowed = await chrome.extension.isAllowedFileSchemeAccess();
    if (!allowed) {
      await chrome.tabs.create({
        url: chrome.runtime.getURL(
          `permission.html?mode=file&url=${encodeURIComponent(url)}`,
        ),
        active: true,
      });
      return { ok: false, reason: "file access not enabled" };
    }
  }

  let bytes;
  try {
    bytes = await fetchPdf(url);
  } catch (err) {
    if (!(await hasHostAccess(url))) {
      await askForAccess(url);
      return { ok: false, reason: "asking for access to " + new URL(url).origin };
    }
    await flash("!", "#b3261e");
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
  const nonce = newNonce();
  pending.set(nonce, { bytes, name: baseName(url), createdAt: Date.now() });
  await openApp(nonce);
  return { ok: true, nonce, size: bytes.length, name: baseName(url) };
}

self.openInPdfMacro = openInPdfMacro;
self.openWorkspace = openWorkspace;
self.saveAsPdf = saveAsPdf;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "open-in-pdfmacro",
      title: "Open in PDFMacro",
      contexts: ["link"],
      targetUrlPatterns: [
        "*://*/*.pdf",
        "*://*/*.PDF",
        "*://*/*.pdf?*",
        "*://*/*.PDF?*",
        "file:///*.pdf",
        "file:///*.PDF",
      ],
    });
    chrome.contextMenus.create({
      id: "save-page-as-pdf",
      title: "Save this page as PDF with PDFMacro",
      contexts: ["page"],
      documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "save-page-as-pdf" && tab) {
    saveAsPdf(tab);
    return;
  }
  if (info.menuItemId !== "open-in-pdfmacro") return;
  openInPdfMacro(info.linkUrl);
});

// The toolbar button covers the case the context menu cannot: a PDF Chrome is
// ALREADY rendering in its built-in viewer, where right-clicking gives you the
// viewer's own menu rather than ours.
chrome.action.onClicked.addListener((tab) => {
  // A PDF in front of us: hand it over. Anything else — a normal page, a new
  // tab, a chrome:// page where `tab.url` is not even readable — means the
  // button has no file to carry, so it does the other useful thing and takes
  // the user to the workspace. It used to flash a "?" badge and stop, which
  // is a button that does nothing on most of the web.
  if (tab && tab.url && /\.pdf(\?|#|$)/i.test(tab.url)) {
    openInPdfMacro(tab.url);
    return;
  }
  // An ordinary web page (not PDFMacro itself): save it as a PDF.
  if (tab && tab.url && /^https?:/i.test(tab.url) && !tab.url.startsWith(APP_ORIGIN)) {
    saveAsPdf(tab);
    return;
  }
  openWorkspace();
});

/**
 * The content script pulls; the worker does not push. A content script that
 * asks for its payload cannot race the page's own load, and this needs no
 * `tabs` permission to deliver.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.channel !== "pdfmacro-handoff") return;

  // The permission page reporting that the user said yes.
  if (msg.cmd === "retry") {
    if (sender.id !== chrome.runtime.id) return;
    openInPdfMacro(msg.url).then((r) => sendResponse(r));
    return true;
  }
  // Only ever answer our own content script on our own origin.
  if (!sender.url || !sender.url.startsWith(APP_ORIGIN)) {
    // In development the app is served from localhost; the check above is what
    // keeps a hostile page from asking for someone else's document.
    if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(sender.url || "")) return;
  }

  const entry = pending.get(msg.nonce);
  if (!entry) {
    sendResponse({ ok: false, reason: "no pending handoff" });
    return;
  }

  if (msg.cmd === "meta") {
    if (entry.kind === "webpage") {
      sendResponse({ ok: true, kind: "webpage", name: entry.name, chunks: entry.shots.length });
      return;
    }
    sendResponse({
      ok: true,
      name: entry.name,
      size: entry.bytes.length,
      chunks: Math.ceil(entry.bytes.length / CHUNK_BYTES),
    });
    return;
  }

  /* a webpage capture: one screenshot per chunk (base64 JPEG), then the layout */
  if (entry.kind === "webpage") {
    if (msg.cmd === "chunk") {
      const shot = entry.shots[msg.index];
      sendResponse(shot ? { ok: true, data: shot.data } : { ok: false, reason: "no such screen" });
      return;
    }
    if (msg.cmd === "layout") {
      sendResponse({ ok: true, layout: entry.layout });
      return;
    }
  }

  if (msg.cmd === "chunk") {
    const start = msg.index * CHUNK_BYTES;
    const slice = entry.bytes.subarray(start, start + CHUNK_BYTES);
    sendResponse({ ok: true, data: toBase64(slice) });
    return;
  }

  if (msg.cmd === "done") {
    // Consumed. The bytes leave memory as soon as the page has them.
    pending.delete(msg.nonce);
    flash("✓", "#1e6b34");
    sendResponse({ ok: true });
    return;
  }
});
