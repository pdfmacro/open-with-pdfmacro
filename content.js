/**
 * The page half of the handoff. Runs only on pdfmacro.com.
 *
 * HOW A FILE GETS INTO THE APP, and why it is done this way. The app exposes
 * no external entry point for a document — no URL parameter that carries one,
 * no `postMessage` listener that accepts one, no PWA file handler, and its
 * internal `stageHandoff` is a module-scoped variable with a 60-second TTL
 * that nothing outside the bundle can reach. That is a reasonable design for
 * an app whose promise is that documents never travel.
 *
 * So this does not invent a back door into the app. It does what a user does:
 * puts a real `File` into the page through the same input the Open button
 * uses, and lets the app's own `onFiles` funnel take it from there. Verified
 * end to end against the running app — the document opens and renders, and no
 * application code had to change to allow it.
 *
 * A content script runs in an isolated world but shares the DOM, so the one
 * genuinely uncertain part was whether a `File` and `DataTransfer` built here
 * survive the hop into the page's own handler. They do; that was measured
 * before any of this was written.
 */

const CHANNEL = "pdfmacro-handoff";

/* Tells the app the extension is installed, and which version, so the
   Webpage to PDF panel can say "installed" instead of "install it". It is a
   version number on our own page, read only by our own page. */
try {
  document.documentElement.setAttribute("data-pdfmacro-extension", chrome.runtime.getManifest().version);
} catch {
  /* the extension was reloaded under this page: nothing to announce */
}

function nonceFromUrl() {
  const m = /[#&]pdfmacro-handoff=([0-9a-f-]{36})/i.exec(location.hash);
  return m ? m[1] : null;
}

function ask(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ channel: CHANNEL, ...msg }, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, reason: chrome.runtime.lastError.message });
      else resolve(res || { ok: false, reason: "no response" });
    });
  });
}

function fromBase64(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Wait for the app to have mounted something we can hand a file to. */
async function waitForTarget(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const input = document.querySelector('input[type="file"][accept*="pdf"]')
      || document.querySelector('input[type="file"]');
    if (input) return input;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

/**
 * Did the app actually take it? Poll for the document's own name appearing in
 * the UI — the tab strip and status bar both carry it.
 *
 * VERIFIED RATHER THAN ASSUMED, because the first end-to-end run did deliver
 * a file the app then ignored: the handoff fired while the first-run
 * onboarding tour still had the shell covered, the `change` event went
 * nowhere, and every signal the extension had said success. "I dispatched an
 * event" is not the same claim as "the document opened".
 */
async function accepted(name, timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (document.body && document.body.innerText.includes(name)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function viaInput(file) {
  const input = document.querySelector('input[type="file"][accept*="pdf"]')
    || document.querySelector('input[type="file"]');
  if (!input) return false;
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

function viaDrop(file) {
  const dt = new DataTransfer();
  dt.items.add(file);
  const target = document.querySelector("main") || document.body;
  for (const type of ["dragenter", "dragover", "drop"]) {
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  }
  return true;
}

/**
 * Two delivery paths, both measured working against the real app, each
 * confirmed by looking at what the app then displayed.
 *
 * The file input goes first because it is the deterministic one: assigning
 * `files` and firing `change` is exactly what the Open button produces. The
 * synthetic drop is the fallback — the shell listens for drops on its root and
 * checks only that the transfer carries files.
 */
async function deliver(file) {
  await waitForTarget();
  if (viaInput(file) && (await accepted(file.name))) return "input";
  viaDrop(file);
  if (await accepted(file.name)) return "drop";
  return "unconfirmed";
}

/**
 * A WEB PAGE SAVED AS PDF (v0.2) arrives as screenshots and a layout, not as
 * a PDF: the app builds the PDF itself, on the device, with the PDF library
 * it already has (src/lib/webpage/capture-to-pdf.ts). So this hands the
 * capture to the page by `postMessage` — to this window only, from this
 * window only — once the app says it is listening, and waits for its answer.
 */
const WEBPAGE_CHANNEL = "pdfmacro-webpage";

async function waitForWebpageReceiver(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (document.documentElement.getAttribute("data-pdfmacro-webpage-ready") === "1") return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function deliverWebpage(capture, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      window.removeEventListener("message", onAnswer);
      resolve("unconfirmed");
    }, timeoutMs);
    function onAnswer(e) {
      if (e.source !== window || e.origin !== location.origin) return;
      const d = e.data;
      if (!d || d.channel !== WEBPAGE_CHANNEL || d.type !== "received" || d.id !== id) return;
      clearTimeout(timer);
      window.removeEventListener("message", onAnswer);
      resolve(d.ok ? "webpage" : "webpage-failed");
    }
    window.addEventListener("message", onAnswer);
    window.postMessage({ channel: WEBPAGE_CHANNEL, type: "capture", id, capture }, location.origin);
  });
}

async function runWebpage(nonce, meta) {
  const shots = [];
  for (let i = 0; i < meta.chunks; i++) {
    const res = await ask({ cmd: "chunk", nonce, index: i });
    if (!res.ok) return;
    shots.push(fromBase64(res.data));
  }
  const lay = await ask({ cmd: "layout", nonce });
  if (!lay.ok) return;
  const capture = {
    ...lay.layout,
    name: meta.name,
    shots: lay.layout.shots.map((s, i) => ({ y: s.y, jpeg: shots[i] })),
  };
  const via = (await waitForWebpageReceiver()) ? await deliverWebpage(capture) : "unconfirmed";
  await ask({ cmd: "done", nonce });
  document.documentElement.setAttribute("data-pdfmacro-handoff", via);
}

async function run(pushedNonce) {
  const nonce = pushedNonce || nonceFromUrl();
  if (!nonce) return;

  // Take the nonce out of the URL immediately, so a reload or a shared link
  // never re-triggers a handoff or leaks the identifier into history.
  history.replaceState(null, "", location.pathname + location.search);

  const meta = await ask({ cmd: "meta", nonce });
  if (!meta.ok) return;
  if (meta.kind === "webpage") return runWebpage(nonce, meta);

  const parts = [];
  for (let i = 0; i < meta.chunks; i++) {
    const res = await ask({ cmd: "chunk", nonce, index: i });
    if (!res.ok) return;
    parts.push(fromBase64(res.data));
  }

  const file = new File(parts, meta.name, { type: "application/pdf", lastModified: Date.now() });
  const via = await deliver(file);
  await ask({ cmd: "done", nonce });

  // A marker for the end-to-end test, and a harmless breadcrumb otherwise.
  document.documentElement.setAttribute("data-pdfmacro-handoff", via);
}

let running = false;
async function runOnce(pushedNonce) {
  if (running) return;
  running = true;
  try {
    await run(pushedNonce);
  } finally {
    running = false;
  }
}

/**
 * A handoff pushed into an ALREADY-OPEN tab.
 *
 * The worker reuses an open PDFMacro tab rather than opening another, and it
 * must not navigate that tab to deliver — a reload would discard whatever the
 * user already had open. So it sends the nonce here instead, and the document
 * arrives without the page reloading at all.
 */
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.channel !== CHANNEL || msg.cmd !== "incoming") return;
  void runOnce(msg.nonce);
});

runOnce();

/**
 * REUSING AN OPEN TAB ONLY CHANGES THE FRAGMENT, which is not a navigation —
 * the page does not reload and this script does not run again. Caught in
 * end-to-end testing, where the second handoff into an already-open PDFMacro
 * tab silently did nothing. `hashchange` is the event that case does fire,
 * and listening for it costs no permission at all (the alternative,
 * `tabs.sendMessage` from the worker, would have widened the manifest).
 */
window.addEventListener("hashchange", runOnce);
