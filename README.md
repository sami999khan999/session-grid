<div align="center">

<img src="assets/icon.svg" width="96" alt="">

# SessionStack

**Several logins to the same site, side by side in one window.**

Every tab belongs to a *session* with its own cookies and site storage: the production admin in one tab, a staging developer in the next, a client QA account in a third. No private windows, no extra browser profiles.

![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-1a1b26?style=for-the-badge&logo=googlechrome&logoColor=6b8fe0&labelColor=292e42) ![Firefox 140+](https://img.shields.io/badge/Firefox-140%2B-1a1b26?style=for-the-badge&logo=firefoxbrowser&logoColor=e0af68&labelColor=292e42) ![TypeScript](https://img.shields.io/badge/TypeScript-Preact-1a1b26?style=for-the-badge&logo=typescript&logoColor=6b8fe0&labelColor=292e42) ![Version 0.5.2](https://img.shields.io/badge/version-0.5.2-6b8fe0?style=for-the-badge&labelColor=292e42)

[**Features**](#features) &nbsp;·&nbsp; [**Screenshots**](#screenshots) &nbsp;·&nbsp; [**Getting started**](#getting-started) &nbsp;·&nbsp; [**How it works**](#how-it-works) &nbsp;·&nbsp; [**Development**](#development)

</div>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Features</h3>
<p align="center">Real isolation per tab, remembered between restarts, marked so you always know which login you're in.</p>

<table>
  <tr>
    <td width="33%" align="center" valign="top"><b>Sessions per tab</b><br><sub>Open a tab in a session, or move one into it. Its tabs all share one login.</sub></td>
    <td width="33%" align="center" valign="top"><b>Real isolation</b><br><sub>Its own cookies, <code>document.cookie</code>, <code>localStorage</code> and <code>sessionStorage</code>.</sub></td>
    <td width="33%" align="center" valign="top"><b>Saved tabs</b><br><sub>Close the browser, click <b>Open</b> later: the same pages come back, still signed in.</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>Tab groups</b><br><sub>In Chrome each session's tabs sit in a group with its name and colour.</sub></td>
    <td align="center" valign="top"><b>Marked tabs</b><br><sub>A coloured lamp on the site's icon and the session's tag in the title.</sub></td>
    <td align="center" valign="top"><b>Auto-session rules</b><br><sub>URL globs like <code>*.staging.example.com</code> send a page into its session.</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top"><b>Inherited pop-ups</b><br><sub>Links and pop-ups opened from a session tab stay in that session.</sub></td>
    <td align="center" valign="top"><b>Encrypted backup</b><br><sub>Sessions, rules and cookies in one passphrase-protected file.</sub></td>
    <td align="center" valign="top"><b>Hotkeys</b><br><sub><code>Alt+Shift+1…4</code> open a new tab in the first four sessions.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Screenshots</h3>
<p align="center">Light and dark: a pale studio floor by day, a dusk-purple sky by night.</p>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/popup-light.png" width="300" alt="The toolbar popup, light theme"></td>
    <td width="50%" align="center"><img src="docs/screenshots/popup-dark.png" width="300" alt="The toolbar popup, dark theme"></td>
  </tr>
  <tr>
    <td align="center"><b>Toolbar popup</b><br><sub>Every session, its tabs and hotkey, one click from any page.</sub></td>
    <td align="center"><b>Toolbar popup, dark</b><br><sub>The same popup at dusk: open, show or add a session.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/options-light.png" alt="Settings, light theme"></td>
    <td width="50%"><img src="docs/screenshots/options-dark.png" alt="Settings, dark theme"></td>
  </tr>
  <tr>
    <td align="center"><b>Settings</b><br><sub>Sessions, their badge and colour, rules, preferences and backup.</sub></td>
    <td align="center"><b>Settings, dark</b><br><sub>The same page after dark, with the voxel diorama at dusk.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Getting started</h3>
<p align="center">Ready-made builds are in <a href="release/"><code>release/</code></a>: load one into your browser.</p>

<table>
  <tr>
    <td width="50%" align="center" valign="top"><b>Chrome, Edge, Brave</b><br><sub>Open <code>chrome://extensions</code>, turn on <b>Developer mode</b>, click <b>Load unpacked</b> and pick <code>release/chrome-mv3</code>.</sub></td>
    <td width="50%" align="center" valign="top"><b>Firefox 140+</b><br><sub>Open <code>about:debugging</code>, click <b>Load Temporary Add-on…</b> and pick <code>release/firefox-mv3/manifest.json</code>.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Usage</h3>
<p align="center">Two logins on one site, in four steps.</p>

<table>
  <tr>
    <td width="25%" align="center" valign="top"><b>1 &nbsp;·&nbsp; Add</b><br><sub>Click the toolbar icon and add a session, e.g. <i>Attorney</i>.</sub></td>
    <td width="25%" align="center" valign="top"><b>2 &nbsp;·&nbsp; Sign in</b><br><sub>Click <b>Open</b> beside it and sign in: that login is the session's.</sub></td>
    <td width="25%" align="center" valign="top"><b>3 &nbsp;·&nbsp; Repeat</b><br><sub>Add another session and sign in as someone else, side by side.</sub></td>
    <td width="25%" align="center" valign="top"><b>4 &nbsp;·&nbsp; Tune</b><br><sub>In <b>Settings</b>, rename, recolour, add rules or back everything up.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">How it works</h3>
<p align="center">Each session is its own cookie jar, and each tab wears a name tag saying which jar it uses.</p>

```mermaid
flowchart LR
  T1["Tab · Admin"] --> J1[("Admin jar")]
  T2["Tab · Admin"] --> J1
  T3["Tab · Attorney"] --> J2[("Attorney jar")]
  T4["Normal tab"] --> J0[("Browser's own cookies")]
```

<table>
  <tr>
    <td width="50%" align="center" valign="top"><b>Firefox</b><br><sub>Each session is a native container: the browser itself isolates cookies, storage and IndexedDB.</sub></td>
    <td width="50%" align="center" valign="top"><b>Chrome</b><br><sub>No containers, so each session gets its own cookie jar, compiled into <code>declarativeNetRequest</code> rules for its tabs.</sub></td>
  </tr>
</table>

> [!WARNING]
> In Chrome, IndexedDB, Cache Storage and site service workers are not isolated, and a pop-up's first request may go out with default cookies before it's moved into its session.

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">Development</h3>
<p align="center">The commands, and where things are.</p>

```sh
pnpm dev                       # Chrome with hot reload
pnpm dev:firefox               # Firefox with hot reload
pnpm build                     # build into .output/chrome-mv3
pnpm zip && pnpm zip:firefox   # store packages
pnpm test                      # unit tests (Vitest)
pnpm test:e2e                  # Chromium with the extension, against a local test server
```

```
entrypoints/
  background.ts          service worker: state, API, badges, favicons, tab groups, hotkeys
  popup/  options/       Preact UI
  shim.content.ts        MAIN-world cookie/storage shim (Chrome)
src/core/                types, storage, messaging, URL rules, crypto
src/engines/chromium/    cookie jar, DNR rule compiler, tab groups
src/engines/firefox/     container engine
release/                 built Chrome and Firefox packages
```

<p align="center"><img src="docs/readme/divider.svg" width="100%" height="48" alt=""></p>

<h3 align="center">SessionStack</h3>
<p align="center"><a href="#sessionstack">Back to top</a> &nbsp;·&nbsp; <a href="release/">Releases</a> &nbsp;·&nbsp; <a href="https://github.com/sami999khan999/session-grid/issues">Report an issue</a></p>
<p align="center"><sub>Made by <a href="https://github.com/sami999khan999">sami999khan999</a> &nbsp;·&nbsp; scrollbars by <a href="https://github.com/sami999khan999/glass-scroll">glass-scroll</a></sub></p>
