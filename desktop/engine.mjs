// Native audio engine, control side (Electron utility process). The audio itself never touches JavaScript: the driver's
// callback runs in tabshare_engine.node (native/engine.cpp): ASIO (Windows) / Core Audio (macOS) in → channel → gain →
// plugins → NAM → cab IR → plugins → gain → out, plus room audio over SonoBus's networking. This file opens devices,
// loads things and passes messages on; it also forwards the processed signal to the page for the call.
// Protocol: messages on the MessagePort the main process hands over (see main.js / preload.cjs, src/rig/native.ts).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const native = createRequire(import.meta.url)('./native/build/Release/tabshare_engine.node');
const { vst } = native;
const MAX_IR_SECONDS = 0.5; // shortcut: longer IR tails are cut; cab IRs are well under this
// Room audio: SonoBus's public connection server. Fixed here, not taken from the page (the page is remote content).
const ROOM_AUDIO_SERVER = { host: 'aoo.sonobus.net', port: 10998 };

let port = null;
let running = null; // 'rig' | 'listen'
let stream = { sampleRate: 48000, block: 128 };
const send = (m) => port?.postMessage(m); // MessagePortMain can only transfer ports, so PCM is copied

native.onData((type, data) => {
  if (type === 'pcm') send({ type: 'pcm', samples: data });
  else if (type === 'tap') send({ type: 'tap', samples: data, sampleRate: stream.sampleRate });
  else send({ type: 'error', message: `Audio driver: ${data}` });
});

// macOS runs the plugins in a separate host process (see native/vst.cpp); executables can't run from inside the asar.
const host = fileURLToPath(new URL('./native/build/Release/tabshare_plugin_host', import.meta.url)).replace('app.asar', 'app.asar.unpacked');
vst.init((type, slot, state) => {
  if (type === 'editorClosed') send({ type: 'vstState', slot, state });
  else if (type === 'hostExited' && running === 'rig') {
    // A plugin took the host down. Stop like a crashed engine would; turning the rig on starts a new host and the
    // page loads its chain again.
    send({ type: 'error', message: 'The plugin host stopped (a plugin may have crashed). Turn the rig back on.' });
    stop();
  }
}, host);
const vstSlots = new Set();
let chain = []; // [{ slot, post }]
const setChain = (next) => {
  chain = next;
  native.setChain(chain.filter((c) => !c.post).map((c) => c.slot), chain.filter((c) => c.post).map((c) => c.slot));
};

const net = new native.Room();
net.attach();
let netJoin = null; // { user, group, groupPassword, format } while the page is in a room
let listen = { on: false }; // Hear the room with the rig off: { on, device, outChannel, bufferSize }
const netStart = () => netJoin && net.start({ ...netJoin, ...ROOM_AUDIO_SERVER, sampleRate: stream.sampleRate, blockSize: stream.block });

// Windows: never load an ASIO driver just to list it. Wrapper drivers (ASIO4ALL, FL Studio ASIO, …) take over the
// Windows audio devices when loaded, which silenced a USB call mic for good. Names come from the registry; RtAudio
// (patched, native/patch-rtaudio.cmake) loads only the driver named in TABSHARE_ASIO_ONLY: the one picked or started.
const probed = new Map(); // name -> { inputs, outputs } (0/0: failed, e.g. interface unplugged)
const asioNames = () => {
  try {
    const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\ASIO'], { encoding: 'utf8', windowsHide: true });
    // RtAudio reads driver names into 32-byte buffers, so match its truncation.
    return out
      .split(/\r?\n/)
      .map((l) => /^HKEY_LOCAL_MACHINE\\SOFTWARE\\ASIO\\(.+)$/.exec(l.trim())?.[1]?.slice(0, 31))
      .filter(Boolean);
  } catch {
    return [];
  }
};
/** Limits RtAudio to one ASIO driver (Windows; elsewhere every device, which is harmless). */
const only = (name) => {
  if (process.platform === 'win32') process.env.TABSHARE_ASIO_ONLY = name || '<none>';
};
const listDevices = (want) => {
  if (process.platform !== 'win32') return native.devices().filter((d) => d.inputs > 0 && d.outputs > 0);
  const names = asioNames();
  if (want && names.includes(want) && !probed.has(want)) {
    only(want);
    const d = native.devices().find((x) => x.name === want);
    probed.set(want, { inputs: d?.inputs ?? 0, outputs: d?.outputs ?? 0 });
  }
  return names.map((name) => ({ name, inputs: 0, outputs: 0, ...probed.get(name), probed: probed.has(name) }));
};

const stop = () => {
  const was = running;
  running = null;
  native.close();
  net.setSending(false);
  if (was === 'rig') send({ type: 'stopped' });
};

/** Opens `device` and starts it once plugins and room audio know its rate and block size. */
const run = (kind, device, { outChannel = 0, bufferSize = 128, keepBuffer = false }) => {
  stop();
  only(device);
  // Core Audio has no such side effect, and there 0 would mean its smallest size.
  const blockSize = keepBuffer && process.platform === 'win32' ? 0 : bufferSize;
  const s = native.open({ device, outChannel, blockSize, listen: kind === 'listen' });
  stream = { sampleRate: s.sampleRate, block: s.block };
  if (kind === 'rig') vst.prepare(s.sampleRate, s.block);
  netStart();
  net.setSending(kind === 'rig');
  native.start();
  running = kind;
  return s;
};

let prevStats = null;
const start = (m) => {
  // macOS: a remembered interface that isn't there any more falls back to the first one that is.
  const devices = process.platform === 'win32' ? asioNames() : listDevices().map((d) => d.name);
  const device = devices.includes(m.device) || process.platform === 'win32' ? m.device : devices[0];
  if (!devices.includes(device))
    throw new Error(
      process.platform === 'darwin'
        ? 'No audio interface with inputs and outputs found. Plug it in (or build an Aggregate Device in Audio MIDI Setup), or use the browser rig.'
        : 'No ASIO driver found. Install your interface’s ASIO driver (or ASIO4ALL), or use the browser rig.',
    );
  const s = run('rig', device, m);
  prevStats = { ...native.stats(), latencyMs: s.latencyMs };
  send({ type: 'started', device, sampleRate: s.sampleRate, bufferSize: s.block, latencyMs: s.latencyMs, inputs: s.inputs, outputs: s.outputs });
};
// Dropouts for the page, once a second. `empty`, `dropped` and `mode` are from the old JavaScript engine: the page still
// supports it (older apps), and output is always in the same callback now.
setInterval(() => {
  const now = native.stats(); // also frees replaced models
  if (running !== 'rig') return;
  const d = (k) => now[k] - prevStats[k];
  send({ type: 'audioStats', late: d('late'), skipped: d('skipped'), xruns: d('xruns'), empty: 0, dropped: 0, mode: 'direct', latencyMs: prevStats.latencyMs });
  prevStats = { ...now, latencyMs: prevStats.latencyMs };
}, 1000);

// Open the listen stream only while someone is actually linked, so being alone in a room never grabs the interface.
const reconcileListen = (status) => {
  const want = listen.on && netJoin && running !== 'rig' && status.peers.some((p) => p.linked);
  try {
    if (want && !running) run('listen', listen.device, listen);
    else if (!want && running === 'listen') stop();
  } catch (e) {
    if (running === 'listen') stop();
    listen = { on: false };
    send({ type: 'error', message: `Room audio output: ${e instanceof Error ? e.message : e}` });
  }
};

const onMessage = (m) => {
  try {
    if (m.type === 'devices') send({ type: 'devices', devices: listDevices(m.probe) });
    else if (m.type === 'start') start(m);
    else if (m.type === 'stop') stop();
    else if (m.type === 'params') native.params(m.params);
    else if (m.type === 'loadModel') send({ type: 'modelLoaded', ok: native.loadModel(String(m.json)) });
    else if (m.type === 'unloadModel') native.loadModel('');
    else if (m.type === 'ir') native.setIr(m.samples?.subarray(0, Math.round(MAX_IR_SECONDS * stream.sampleRate)) ?? null);
    else if (m.type === 'tap') native.setTap(!!m.on);
    else if (m.type === 'netJoin') {
      netJoin = { user: String(m.user), group: String(m.group), groupPassword: String(m.password), format: netJoin?.format ?? 1 };
      netStart();
    } else if (m.type === 'netLeave') {
      netJoin = null;
      net.stop();
      if (running === 'listen') stop();
    } else if (m.type === 'netFormat') {
      if (netJoin) netJoin.format = m.index;
      net.setFormat(m.index);
    } else if (m.type === 'netPeer') net.setPeer(String(m.user), { gain: Number(m.gain), bufferMs: Number(m.bufferMs) || 0 });
    else if (m.type === 'listen') listen = { on: !!m.on, device: m.device, outChannel: m.outChannel, bufferSize: m.bufferSize, keepBuffer: m.keepBuffer };
    else if (m.type === 'vstList') send({ type: 'vstList', available: true, plugins: vst.list() });
    else if (m.type === 'vstLoad') {
      // The page is remote content: only load bundles from the installed-plugin folders, never a path it made up.
      if (!vst.list().some((p) => p.path === m.path)) {
        send({ type: 'vstError', slot: m.slot, message: `Not an installed VST3 plugin: ${m.path}` });
        return;
      }
      vstSlots.add(m.slot);
      vst.load(m.slot, m.path, m.state || undefined).then(
        (name) => send({ type: 'vstLoaded', slot: m.slot, name, latency: vst.latency(m.slot) }),
        (e) => send({ type: 'vstError', slot: m.slot, message: e.message }),
      );
    } else if (m.type === 'vstUnload') {
      vstSlots.delete(m.slot);
      setChain(chain.filter((c) => c.slot !== m.slot));
      vst.unload(m.slot);
    } else if (m.type === 'vstChain') setChain(m.chain);
    else if (m.type === 'vstEditor') vst.openEditor(m.slot);
    else if (m.type === 'vstSaveAll') for (const slot of vstSlots) send({ type: 'vstState', slot, state: vst.getState(slot) });
  } catch (e) {
    if (m.type === 'start') stop();
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};

// Room audio status for the page (also how it learns the feature exists), 4 Hz.
setInterval(() => {
  const status = net.status();
  reconcileListen(status);
  send({ type: 'netStatus', ...status, listening: running === 'listen' });
}, 250);

// Input meter for the page, ~20 Hz.
setInterval(() => running === 'rig' && send({ type: 'level', peak: native.peak() }), 50);

// A new port means the page (re)loaded: whatever the old page started is orphaned, so stop it.
process.parentPort.on('message', (e) => {
  if (e.data?.type !== 'port') return;
  stop();
  for (const slot of vstSlots) vst.unload(slot); // the new page loads its own chain
  vstSlots.clear();
  setChain([]);
  netJoin = null;
  listen = { on: false };
  net.stop();
  native.setTap(false);
  port = e.ports[0];
  port.on('message', (ev) => onMessage(ev.data));
  port.start();
});
