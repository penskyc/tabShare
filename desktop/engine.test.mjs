// The native audio chain without a device (tabshare_engine.node's process()). Run from desktop/: node --test engine.test.mjs
// NAM_FILE overrides the model path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createNamModule, NamWasmModule } from '@opendaw/nam-wasm';

const require = createRequire(import.meta.url);
const native = require('./native/build/Release/tabshare_engine.node');
const NAM = process.env.NAM_FILE ?? '../.playwright-mcp/test.nam';
const skip = !existsSync(NAM) && 'no test .nam file';
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const DEFAULTS = { channel: 0, inGain: 1, outGain: 1, monitor: true, bypass: false };

/** Runs mono `input` through the chain on input 1 of 2; returns the left output. */
function render(input, B) {
  const out = new Float32Array(input.length);
  const block = new Float32Array(B * 2);
  const stereo = new Float32Array(B * 2);
  for (let at = 0; at + B <= input.length; at += B) {
    for (let i = 0; i < B; i++) block[i * 2] = input[at + i];
    native.process(block, 2, stereo);
    for (let i = 0; i < B; i++) out[at + i] = stereo[i * 2];
  }
  return out;
}

test('cab IR matches direct convolution at any block size', () => {
  const ir = Float32Array.from({ length: 300 }, (_, i) => Math.sin(i * 0.37) * Math.exp(-i / 80));
  native.params(DEFAULTS);
  for (const B of [16, 64, 96, 128, 441, 1024]) {
    const input = Float32Array.from({ length: B * Math.ceil(1200 / B) }, (_, i) => Math.sin(i * 0.11) * 0.5 + (i % 7) / 20);
    native.setIr(null);
    native.configure(48000, B);
    native.setIr(ir);
    const out = render(input, B);
    for (let n = 0; n < input.length; n++) {
      let want = 0;
      for (let k = 0; k < ir.length && k <= n; k++) want += ir[k] * input[n - k];
      assert.ok(Math.abs(out[n] - want) < 1e-4, `block ${B}, sample ${n}: ${out[n]} vs ${want}`);
    }
  }
  native.setIr(null);
});

test('the amp sounds like the WASM amp (browser rig, older apps) and is faster', { skip }, async () => {
  const B = 128;
  const json = readFileSync(NAM, 'utf8');
  const input = Float32Array.from({ length: B * 750 }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 110 * i) / 48000) * Math.exp(-(i % 24000) / 9000));
  native.params(DEFAULTS);
  native.configure(48000, B);
  assert.ok(native.loadModel(json));
  let t = performance.now();
  const got = render(input, B);
  const nativeMs = performance.now() - t;

  const nam = NamWasmModule.fromModule(await createNamModule({ wasmBinary: readFileSync(require.resolve('@opendaw/nam-wasm/nam.wasm')), locateFile: (p) => p }), 2048);
  nam.setMaxBufferSize(2048);
  const id = nam.createInstance();
  nam.setSampleRate(48000);
  assert.ok(nam.loadModel(id, json));
  const want = new Float32Array(input.length);
  t = performance.now();
  for (let at = 0; at < input.length; at += B) {
    const y = new Float32Array(B);
    nam.process(id, input.slice(at, at + B), y);
    want.set(y, at);
  }
  const wasmMs = performance.now() - t;
  const diff = rms(got.map((v, i) => v - want[i])) / rms(want);
  console.log(`  2 s of amp audio: native ${nativeMs.toFixed(0)} ms, WASM ${wasmMs.toFixed(0)} ms; difference ${(20 * Math.log10(diff)).toFixed(0)} dB`);
  assert.ok(rms(want) > 0.01);
  assert.ok(diff < 0.01, `outputs differ by ${diff}`);
  assert.ok(nativeMs < 1000, 'headroom for real time');
});

test('controls: channel, monitor, bypass, bad models', { skip }, () => {
  const B = 128;
  const x = Float32Array.from({ length: B * 100 }, (_, i) => 0.2 * Math.sin(i / 10));
  native.params(DEFAULTS);
  native.configure(48000, B);
  native.loadModel(readFileSync(NAM, 'utf8'));
  native.params({ bypass: true });
  assert.deepEqual(render(x, B), x, 'bypass is the dry signal');
  native.params({ channel: 1 });
  assert.ok(render(x, B).every((v) => v === 0), 'input 2 is silent');
  native.params({ channel: 99 });
  render(x, B); // out of range: clamped, no crash
  native.params({ channel: 0, monitor: false });
  assert.ok(render(x, B).every((v) => v === 0), 'monitor off is silent');
  native.params(DEFAULTS);
  for (const bad of ['', 'not json', '{}', '{"architecture":"Nope","config":{},"weights":[]}']) assert.equal(native.loadModel(bad), false);
  assert.deepEqual(render(x, B), x, 'no model: dry');
  assert.throws(() => native.setIr(new Uint8Array(4800)), /Float32Array/, 'would be read past its end');
  assert.throws(() => native.open({ device: 'no such device', outChannel: 0, blockSize: 128 }), /Couldn't open/);
});
