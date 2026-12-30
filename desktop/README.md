# tabShare desktop (Windows + macOS)

A tabShare server's web app in a window, plus a native amp engine so the instrument rig runs through your interface's
**ASIO** driver (Windows) or **Core Audio** (macOS) instead of the browser's audio stack. Monitoring drops from about
50–70 ms (browser) to about 5–25 ms (driver buffer dependent). Same rooms, same UI: it loads the server's site, so web
updates need no reinstall.

- `main.js`: Electron main process. Window, permissions, link handling, spawns the engine and hands the page a
  MessagePort to it. Which server: `server.json` in the app's data folder (encrypted with `safeStorage`), set in the
  connect window (`connect.html`): URL, API key, extra headers. The key and headers are added only to requests to that
  origin (`webRequest.onBeforeSendHeaders`, WebSocket included); the user agent carries `tabShareDesktop/<version>`, which
  the server answers with 401 unless the key is valid (then the connect window reopens). Screen-share picker:
  `picker.html`. Updates: electron-updater from GitHub releases.
- `preload.cjs`: exposes `window.tabshareNative` (send / onMessage) to the app's own origin only.
- `engine.mjs`: utility process, control only: opens devices, loads models/IRs/plugins, passes messages to the page.
- `native/`: `tabshare_engine.node`, everything per audio block, in the driver's own callback (no JavaScript).
  - `engine.cpp`: RtAudio (ASIO / Core Audio, fetched by CMake, `patch-rtaudio.cmake`) duplex stream → input channel →
    gain → plugins → NAM (NeuralAmpModelerCore, same version as the iOS app) → cab IR (`convolver.hpp`) → plugins → gain
    → room audio → output. New models, IRs and chains are built on the JS thread and swapped in without locks; processed
    audio for the call goes to the page through a FIFO.
  - `vst.cpp` + `plugins.cpp`: VST3 hosting (JUCE 8): 16 fixed plugin slots (load, editor windows, state on the JUCE
    message thread). Plugins run before the amp or after the cab. Windows: in process, with its own JUCE message thread.
    macOS: JUCE's message loop and plugin windows need a process main thread, which a utility process doesn't have, so
    the slots run in `tabshare_plugin_host` (`host.cpp`) and the addon talks to it over two socketpairs (`ipc.h`):
    control frames, and one synchronous audio round trip per plugin per block (13–78 µs measured; past half a block it
    passes the dry signal). If the host dies (a plugin crashed), the engine stops the rig with an error; turning it on
    starts a new host and the page loads the chain again.
  - `net/`: room audio (SonoBus's AOO + Opus).
- Page side: `src/rig/native.ts` (protocol), `src/rig/useRig.ts` (native branch), `src/rig/pcm-feed.ts` (call feed worklet).

```sh
npm install
npm start                                   # asks for a server on first run (Server… in the menu to change it)
$env:TABSHARE_URL='http://localhost:5173'; $env:TABSHARE_API_KEY='tsk_…'; npm start   # skip the connect window (dev/tests)
                                            # TABSHARE_USER_DATA=<dir> runs against a throwaway profile
npm test                                    # audio chain without a device, plugins, room audio (needs build:native and ../.playwright-mcp/test.nam)
node smoke.mjs [dist/win-unpacked/tabShare.exe]        # end to end vs local dev; monitor muted, nothing is audible
npm run build:native                        # the audio engine (+ plugin host on macOS); Windows: VS 2022 C++ tools + cmake (`pip install --user cmake`), macOS: Xcode CLT + `brew install cmake`
npm run dist                                # Windows: dist/tabShare-Windows-x64-Setup.exe (build:native first) (stop `npm run dev` first or Vite can lock dist/)
npm run dist:mac                            # macOS: dist/tabShare-Mac.dmg, one universal app (Apple Silicon + Intel); the updater uses tabShare-<version>-Mac.zip, Developer ID signed + notarized (keychain profile `tabshare`)
                                            # unsigned test build: npx electron-builder --mac -c.mac.identity=- -c.mac.hardenedRuntime=false
                                            # (ad-hoc + hardened runtime can't launch: no Team ID, so library validation rejects Electron's own framework)
                                            # node smoke.mjs dist/mac-arm64/tabShare.app/Contents/MacOS/tabShare
npm run publish                             # Windows: build + upload to the GitHub release for this version (GH_TOKEN)
npm run publish:mac                         # macOS: sign, notarize, upload dmg + zip + latest-mac.yml (GH_TOKEN)
```

## Releasing on Windows

When the Mac has already released a version, build that same version: don't bump it. PowerShell, from the repo root:

1. `git pull`, then `npm install` here **and** in `desktop/`. Check that `node -p "require('./desktop/node_modules/electron/package.json').version"`
   equals `--runtime-version` in `desktop/package.json`'s `build:native`.
2. In `desktop/`: `npm run build:native` (always after an Electron change), then `npm test`.
3. Stop any `npm run dev`, then `npm run dist`.
4. Start `npm run dev` at the repo root. In `desktop/`: `node smoke.mjs dist/win-unpacked/tabShare.exe`. It must exit 0 with no
   `FAIL`, say `Output: direct`, and print `reel: saved an MP4`. The monitor is muted, so it's silent.
5. Stop `npm run dev` (check for leftover node processes on ports 3001 and 5173).
6. `node release.mjs` uploads the build you just tested. (`npm run publish` would rebuild it first.)
7. Check `https://github.com/penskyc/tabShare/releases/latest/download/latest.yml` shows the new version, and that the
   downloaded Setup.exe matches its sha512. An installed older app should offer the update within an hour of being open.

If a step fails, stop and don't upload: the release keeps serving the previous Windows version.

VST notes: plugins are listed from the standard VST3 folders by file name only (nothing is loaded until added, so a
broken plugin can't break the list). The rig is mono: the guitar feeds every plugin input and stereo outputs are folded
to mono. Settings are saved when you close a plugin's window and when the rig stops, and restored on every start. If a
plugin crashes the engine process, main.js starts a new one and the page says so. Licensed plugins need to be activated
on the PC like in any DAW.

Latency notes: the engine adds none on top of the driver: each block is processed and played in the same callback. The ASIO buffer size is often fixed by the interface's own control panel (UA: Console → Settings →
Hardware → Buffer Size); the app shows what the driver actually used. The installer is unsigned, so Windows SmartScreen
asks once ("More info" → "Run anyway").

macOS notes: Core Audio lists only devices that have both inputs and outputs (an interface, or an Aggregate Device from
Audio MIDI Setup). The main process asks for microphone access at startup; without it the engine's input is silent.
Signing: `npm run dist:mac` signs with the
Developer ID Application certificate in the keychain (hardened runtime; `resources/entitlements.mac.plist` for the app and its
helpers: JIT for V8/WASM, audio input, camera; `resources/sign.cjs` gives `tabshare_plugin_host` alone
`entitlements.host.plist` with library validation off, since it loads other developers' plugins) and
notarizes with the notarytool keychain profile `tabshare` (`xcrun notarytool store-credentials tabshare --apple-id …
--team-id <your team id>`). Plugins that share Objective-C class names (Plugin Alliance's licenser) log "implemented in
both" warnings in the host; harmless so far.
