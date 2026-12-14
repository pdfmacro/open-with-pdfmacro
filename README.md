# Open with PDFMacro

A small Chrome extension (Manifest V3) that does two things:

- **Opens a PDF from the web in [PDFMacro](https://pdfmacro.com).** Right-click a PDF link and
  choose *Open in PDFMacro*, or click the toolbar button while a PDF is open.
- **Saves any web page as a PDF that looks just like it.** Click the toolbar button on an ordinary
  page, or right-click and choose *Save this page as PDF with PDFMacro*.

It contains no editor and sends nothing anywhere. It fetches the file in your browser and hands the
bytes to the PDFMacro tab, which works on them on your own device.

This is the extension's complete source, published so you can read exactly what it does before
giving it access to a site. It's a handful of plain JavaScript files with no build step and no
dependencies.

## Install

The extension isn't in the Chrome Web Store yet. To install it from source:

1. Download this repository (**Code → Download ZIP**) and unzip it, or clone it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.

It works in Chrome and other Chromium browsers such as Edge and Brave.

## Permissions, and why each one is there

| Permission | Why |
|---|---|
| `contextMenus` | The *Open in PDFMacro* and *Save this page as PDF* items in the right-click menu |
| `activeTab` | Granted only when you click the extension. Lets it read the PDF the current tab is showing, or screenshot that one tab to save it as a PDF |
| `scripting` | Runs `capture-page.js` in the tab you clicked, for *Save this page as PDF*. It reaches no page on its own; `activeTab` limits it to that tab |
| Optional access to other sites | Asked for **one site at a time**, only when you ask for a file from that site and the extension can't already read it |
| Access to `pdfmacro.com` | Needed to find an open PDFMacro tab and hand the file to it, instead of opening a new tab every time |
| Access to `file:///*` | Grants nothing by itself. Chrome's *Allow access to file URLs* switch for the extension is off by default, and only you can turn it on, if you want to open local PDFs |
| Content script on `pdfmacro.com` | The page side of the handoff: it receives the file and gives it to the app |

Not requested: `tabs`, `storage`, `downloads`, `webRequest`, `debugger`, or install-time access to
any website other than pdfmacro.com.

## How it works

### Opening a PDF

1. You right-click a PDF link, or click the toolbar button on a PDF.
2. The background worker (`background.js`) fetches the file in your browser, with your own session,
   so PDFs behind a sign-in work too. If it doesn't have access to that site, `permission.html`
   opens, names the one site, and asks.
3. A PDFMacro tab is opened, or an existing one is reused. An open tab receives the file by message,
   so a document you're already working on isn't reloaded and lost.
4. The content script (`content.js`) collects the file from the worker in chunks, rebuilds it and
   gives it to the app the same way the app's own Open button does.

The file is held in the worker's memory only, dropped as soon as the page has it, and never written
to disk or sent to any server.

### Saving a page as a PDF

1. `background.js` runs `capture-page.js` in that one tab.
2. The page script scrolls through the page once so lazy-loaded images appear, then back to the top.
3. The page is captured one screen at a time with `chrome.tabs.captureVisibleTab`. Chrome allows two
   captures a second, so a 10-screen page takes about 6 seconds. Fixed headers, cookie bars and chat
   bubbles appear on the first screen only.
4. The script records where each word and link is, then puts the page back where you left it.
5. PDFMacro builds the PDF on your device: the screenshots are the pages, with selectable text and
   clickable links on top.

Limits: up to 40 screens; a page that scrolls inside a box (some web apps) gives one screen; text in
other sites' frames is captured as a picture only. Pages Chrome protects, such as the Web Store and
`chrome://` pages, can't be captured.

## Files

| File | What it does |
|---|---|
| `manifest.json` | Permissions and entry points |
| `background.js` | Menu items, toolbar button, fetching the PDF, page capture, finding the PDFMacro tab |
| `content.js` | Runs on pdfmacro.com only; hands the file to the app |
| `capture-page.js` | Runs in a tab only when you save that page; scrolls and records text and link positions |
| `permission.html`, `permission.js` | The page that asks for access to one site, or explains the local-files switch |
| `icons/` | Extension icons |

## Privacy

The extension has no analytics, no remote code and no server of its own. It talks only to the site
the PDF comes from (to fetch it, as your browser would) and to the PDFMacro tab. See PDFMacro's
[privacy policy](https://pdfmacro.com/privacy).

## Reporting a problem

Bugs and requests: [github.com/pdfmacro/pdfmacro/issues](https://github.com/pdfmacro/pdfmacro/issues).
Security issues: see [SECURITY.md](https://github.com/pdfmacro/.github/blob/main/SECURITY.md).

## Licence

[MIT](LICENSE).
