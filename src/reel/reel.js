// Reel mode's page (reel.html): the open tab's bass part as a vertical video, on a StingRay neck. Plain JS, loaded only by
// src/Reel.tsx in an iframe, so three.js, its styles and its WebGL context stay out of the room and go away with it.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import * as alphaTab from '@coderline/alphatab';
import * as MB from 'mediabunny';

const $ = id => document.getElementById(id);
const V = (x, y, z = 0) => new THREE.Vector3(x, y, z);
const rand = THREE.MathUtils.randFloat, lerp = THREE.MathUtils.lerp, clamp = THREE.MathUtils.clamp, smooth = THREE.MathUtils.smoothstep;
const W = 1080, H = 1920, RATE = 48000;
const say = (text, bad = false) => { $('msg').textContent = text; $('msg').className = bad ? 'bad' : ''; };

// ---------- Reading the song ----------
// The bass part is found by instrument, tuning and name: players often name tracks after themselves.
function bassScore(track) {
  const tuning = track.staves[0].tuning, program = track.playbackInfo.program, lowest = Math.min(...(tuning.length ? tuning : pitches(track)));
  return (program >= 32 && program < 40 ? 4 : 0) + (/bass|bajo|basse/i.test(track.name) ? 3 : 0) + (lowest <= 33 ? 2 : 0) + (tuning.length <= 5 ? 1 : 0);
}
const pitches = track => track.staves[0].bars.flatMap(b => b.voices).flatMap(v => v.beats).flatMap(b => b.notes).map(n => n.realValue);
const playable = score => score.tracks.filter(t => !t.staves[0].isPercussion && (t.staves[0].tuning.length > 1 || pitches(t).length));

// Sheet music says which notes to play but not where. Choose strings and frets for the whole song at once (dynamic programming):
// keep one finger per fret, shift the hand as little as possible, and prefer to shift when there is time.
function chooseFrets(onsets, tuning) {
  const TOP = 20, highest = tuning.at(-1) + TOP;
  let states = [{ hand: 1, string: 0, cost: 0, back: null, spots: [] }], before = -9;
  for (const { t, notes } of onsets) {
    for (const n of notes) { while (n.midi < tuning[0]) n.midi += 12; while (n.midi > highest) n.midi -= 12; }
    let grips = [[]]; // every way to hold these notes with one string each
    for (const n of notes) grips = grips.flatMap(g => tuning.map((open, s) => ({ s, f: n.midi - open })).filter(q => q.f >= 0 && q.f <= TOP && !g.some(o => o.s === q.s)).map(q => [...g, q]));
    if (!grips.length) grips = [notes.map(n => { const s = tuning.findLastIndex(open => open <= n.midi); return { s, f: n.midi - tuning[s] }; })];
    const hurry = clamp(0.3 / Math.max(0.02, t - before), 0.2, 3), next = [];
    for (const spots of grips) for (let hand = 1; hand <= TOP - 3; hand++) {
      let hold = 0.05 * hand; // low positions are home
      for (const { f } of spots) hold += f === 0 ? 0.04 * hand : f < hand ? 9 * (hand - f) : f > hand + 3 ? 9 * (f - hand - 3) : 0;
      if (hold > 40) continue;
      const string = spots[0].s;
      let best = null, cost = Infinity;
      for (const p of states) {
        const move = Math.abs(hand - p.hand), c = p.cost + (move ? (0.7 + 0.22 * move) * hurry : 0) + 0.1 * Math.abs(string - p.string);
        if (c < cost) { cost = c; best = p; }
      }
      next.push({ hand, string, cost: cost + hold, back: best, spots });
    }
    states = next;
    before = t;
  }
  let state = states.reduce((a, b) => b.cost < a.cost ? b : a);
  for (let i = onsets.length - 1; i >= 0; i--, state = state.back) onsets[i].notes.forEach((n, k) => { n.s = state.spots[k].s; n.f = state.spots[k].f; });
}

// Flatten a track into seconds, in the order it is played: repeats unrolled, tempo changes applied, ties joined.
function readTrack(score, track) {
  const { MidiFileGenerator, AlphaSynthMidiFileHandler, MidiFile } = alphaTab.midi;
  const generator = new MidiFileGenerator(score, null, new AlphaSynthMidiFileHandler(new MidiFile()));
  generator.generate();
  const played = generator.tickLookup.masterBars, tempo = [];
  let clock = 0, tick = 0, bpm = score.tempo;
  for (const change of played.flatMap(b => b.tempoChanges)) {
    clock += (change.tick - tick) / 960 * 60 / bpm;
    tick = change.tick;
    bpm = change.tempo;
    tempo.push({ tick, clock, bpm });
  }
  let cursor = 0;
  const seconds = t => { // calls run roughly in order, so walk rather than search
    while (cursor + 1 < tempo.length && tempo[cursor + 1].tick <= t) cursor++;
    while (cursor && tempo[cursor].tick > t) cursor--;
    const m = tempo[cursor];
    return m.clock + (t - m.tick) / 960 * 60 / m.bpm;
  };
  let tuning = [...track.staves[0].tuning].reverse(); // string 0 = the lowest
  const untabbed = !tuning.length, last = [], notes = [];
  const bars = played.map(b => ({ t: seconds(b.start), end: seconds(b.end), n: b.masterBar.index + 1, section: b.masterBar.section?.text || b.masterBar.section?.marker || '' }));
  for (const b of played) {
    const events = track.staves[0].bars[b.masterBar.index].voices.flatMap(v => v.beats).flatMap(beat => beat.notes.map(note => ({ beat, note })));
    events.sort((p, q) => p.beat.playbackStart - q.beat.playbackStart || p.note.string - q.note.string);
    for (const { beat, note } of events) {
      const from = b.start + beat.playbackStart, t = seconds(from), end = seconds(from + beat.playbackDuration), s = note.string - 1, held = untabbed ? note.realValue : s;
      if (note.isTieDestination && last[held]) { last[held].end = end; continue; }
      notes.push(last[held] = { t, end, s, f: note.fret, midi: note.realValue, dead: note.isDead, mute: note.isPalmMute,
        link: note.isHammerPullOrigin ? 'legato' : note.slideOutType === 1 || note.slideOutType === 2 ? 'slide' : '', beats: beat.playbackDuration / 960 });
    }
  }
  notes.sort((p, q) => p.t - q.t || p.s - q.s);
  const onsets = [];
  for (const note of notes) {
    if (onsets.length && note.t - onsets.at(-1).t < 0.004) onsets.at(-1).notes.push(note);
    else onsets.push({ t: note.t, notes: [note] });
  }
  if (untabbed && notes.length) {
    tuning = notes.some(n => n.midi < 28) ? [23, 28, 33, 38, 43] : [28, 33, 38, 43]; // a fifth string only when the part goes below low E
    chooseFrets(onsets, tuning);
    // Moises shows a tab but leaves it out of its export. Its tab is the lowest fret for each note (518 of 518 in the one song compared).
    if (track.score.moises) for (const { notes: [n, ...more] } of onsets) if (!more.length) { n.s = tuning.findLastIndex(open => open <= n.midi); n.f = n.midi - tuning[n.s]; }
  }
  return { untabbed, moises: score.moises, title: score.title || 'Untitled', artist: score.artist || '', tuning, bars, notes, onsets, length: bars.at(-1).end };
}

// ---------- Renderer and light ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setSize(W, H, false);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(30, W / H, 0.02, 20);
{ // Reflections: a dark room with a few bright panels, so chrome and lacquer have something to mirror
  const env = new THREE.Scene();
  env.background = new THREE.Color(0.05, 0.04, 0.035);
  for (const [color, power, w, h, x, y, z] of [[0xffe2c0, 7, 1, 3, 1.5, 4, 2], [0xffffff, 5, 0.5, 4, -4, 1.5, 3], [0xff5a2a, 6, 2, 2, -3, -3, 1.5], [0xffb050, 5, 3, 0.6, 1, 4, 3]]) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(power), side: THREE.DoubleSide }));
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    env.add(m);
  }
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(env, 0.02).texture;
}
scene.environmentIntensity = 0.75;
const sun = new THREE.DirectionalLight(0xffe6c8, 1.5);
sun.position.set(0.6, 0.7, 1.4);
scene.add(sun);

// ---------- Materials. Grain and pores are computed from each point's position in metres (p), so nothing stretches. ----------
const GLSL = `
varying vec3 vP; float px;
float hash(vec3 p){ p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.-2.*f);
  return mix(mix(mix(hash(i), hash(i+vec3(1,0,0)), f.x), mix(hash(i+vec3(0,1,0)), hash(i+vec3(1,1,0)), f.x), f.y),
             mix(mix(hash(i+vec3(0,0,1)), hash(i+vec3(1,0,1)), f.x), mix(hash(i+vec3(0,1,1)), hash(i+vec3(1,1,1)), f.x), f.y), f.z); }
float fbm(vec3 p){ return .55*noise(p) + .28*noise(p*2.1+7.) + .17*noise(p*4.3+3.); }
float cells(vec3 x){ vec3 i = floor(x), f = fract(x); float d = 1.;
  for (int a=-1;a<=1;a++) for (int b=-1;b<=1;b++) for (int c=-1;c<=1;c++) { vec3 g = vec3(a,b,c), o = g - f + hash(i+g)*.9; d = min(d, dot(o,o)); } return d; }
float lod(float f){ return 1. - smoothstep(.25, .9, px * f); } // fade detail finer than a pixel, so it never shimmers
`;
// height: metres of relief; tint: edits diffuseColor.rgb; rough: edits roughnessFactor
function surface(material, { height = '0.', tint = '', rough = '' }) {
  material.onBeforeCompile = sh => {
    sh.vertexShader = 'varying vec3 vP;\n' + sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      vP = position * vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));`);
    sh.fragmentShader = GLSL + `float relief(vec3 p){ return ${height}; }\n` + sh.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec3 p = vP; px = length(fwidth(vP)); vec3 pdx = dFdx(vP), pdy = dFdy(vP); ${tint}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${rough}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        { vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition), r1 = cross(sy, normal), r2 = cross(normal, sx);
          float h = relief(p), det = dot(sx, r1) * faceDirection;
          normal = normalize(abs(det) * normal - sign(det) * ((relief(p + pdx) - h) * r1 + (relief(p + pdy) - h) * r2)); }`);
  };
  material.customProgramCacheKey = () => height + tint + rough;
  return material;
}
const mat = (color, roughness = 0.6, metalness = 0, extra = {}) =>
  new THREE.MeshPhysicalMaterial({ color, roughness, metalness, ...extra });
const CHROME = { rough: 'roughnessFactor += .05*smoothstep(.45,.8,fbm(p*55.));' };
const M = {
  chrome: surface(mat(0xdfe2e8, 0.1, 1), CHROME), steel: surface(mat(0xb9b9bd, 0.26, 1), CHROME),
  black: mat(0x0b0b0c, 0.35), seam: mat(0x050506, 0.6),
  key: surface(mat(0x77777b, 0.42, 1), CHROME), bone: mat(0xe4dcc8, 0.4), guard: surface(mat(0x0b0b0c, 0.22, 0, { clearcoat: 0.4 }), { rough: 'roughnessFactor += .07*fbm(p*vec3(60.,240.,60.));' }),
  maple: surface(mat(0x9a5c2c, 0.36, 0, { clearcoat: 0.5, clearcoatRoughness: 0.2 }), {
    tint: `float g = fbm(p*vec3(9.,420.,160.)); diffuseColor.rgb *= .74 + .5*g; diffuseColor.rgb *= 1.-.3*smoothstep(.72,.85,noise(p*vec3(160.,1500.,400.)))*lod(900.);
      diffuseColor.rgb *= 1.-.22*smoothstep(.5,.8,fbm(p*vec3(14.,60.,20.)));`, // playing wear
  }),
  dark: mat(0x17161a, 0.75),
};
// Many copies of one small part: each item is [position, outward direction, scale, along direction]
function scatter(parent, geo, material, items) {
  const mesh = new THREE.InstancedMesh(geo, material, items.length), basis = new THREE.Matrix4();
  items.forEach(([at, z, size = V(1, 1, 1), up = V(0, 1, 0)], i) => {
    const x = up.clone().cross(z).normalize(), y = z.clone().cross(x).normalize();
    mesh.setMatrixAt(i, basis.makeBasis(x, y, z.clone().normalize()).scale(size).setPosition(at));
  });
  parent.add(mesh);
  return mesh;
}
function add(parent, geo, material, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo, material);
  m.position.set(x, y, z);
  parent.add(m);
  return m;
}

// ---------- StingRay. Modelled in inches: x = toward headstock (saddles at 0, nut at 34), y = toward E string, z = out of the top. ----------
const IN = 0.0254, SCALE = 34;
const fretX = n => SCALE * 2 ** (-n / 12);
let STRINGS = 4; // strings share the same neck width whatever their number
const stringY = (s, x) => ((STRINGS - 1) / 2 - s) * lerp(0.75, 0.4, x / SCALE) * 3 / (STRINGS - 1);
const outline = pts => new THREE.CatmullRomCurve3(pts.map(p => V(...p)), true).getPoints(180).slice(0, -1);
const plate = (pts, depth, bevel = 0.04) => {
  const geo = toCreasedNormals(new THREE.ExtrudeGeometry(new THREE.Shape(pts),
    { depth: depth - 2 * bevel, bevelSize: bevel, bevelOffset: -bevel, bevelThickness: bevel, bevelSegments: bevel > 0.1 ? 10 : 2 }).translate(0, 0, bevel), 0.6);
  const { position, normal } = geo.attributes, { start, count } = geo.groups[0]; // group 0 = the two flat faces: keep them flat
  for (let i = start; i < start + count; i++) normal.setXYZ(i, 0, 0, position.getZ(i) > depth / 2 ? 1 : -1);
  return geo;
};

const bass = new THREE.Group();
bass.scale.setScalar(IN);

// Outlines below were measured from a photo of a sunburst StingRay, scaled so nut to saddles is 34 inches.
const bodyPts = outline([[-2.65,-0.13],[-2.49,1.52],[-2.09,3.17],[-1.29,4.58],[-0.48,5.39],[0.72,6.13],[1.93,6.5],[3.13,6.63],[4.34,6.48],[5.54,6.04],[7.15,5.21],[8.35,4.58],[9.56,4.31],[10.76,4.36],[11.97,4.61],[13.57,5.06],[14.78,5.24],[15.98,5.08],[16.87,4.73],[17.47,4.25],[17.71,3.81],[17.59,3.45],[16.99,3.24],[15.58,3.11],[14.78,2.99],[14.18,2.74],[13.69,2.33],[13.45,1.73],[13.49,1.09],[12.77,0.2],[11.89,-0.85],[11.45,-1.34],[11,-1.9],[10.8,-2.63],[10.92,-3.07],[11.49,-3.47],[12.37,-3.7],[13.09,-3.9],[13.45,-4.21],[13.53,-4.57],[13.41,-4.9],[13.01,-5.22],[12.37,-5.39],[11.57,-5.43],[10.36,-5.24],[9.56,-4.97],[8.76,-4.65],[8.15,-4.58],[7.55,-4.74],[6.75,-5.23],[5.54,-6.08],[4.34,-6.66],[3.13,-6.87],[1.93,-6.8],[0.72,-6.4],[-0.08,-5.93],[-0.88,-5.25],[-1.69,-4.22],[-2.09,-3.38],[-2.49,-1.85]]);

function sunburst() {
  const N = 2048, W = 24, S = N / W;
  const c = Object.assign(document.createElement('canvas'), { width: N, height: N }), g = c.getContext('2d');
  g.fillStyle = '#eda336';
  g.fillRect(0, 0, N, N);
  // Stroke the outline from wide to thin: each stroke colours everything within `d` inches of the edge.
  const ramp = [[0, '#060404'], [1, '#0a0504'], [1.45, '#3d0a05'], [1.95, '#99260a'], [2.5, '#cc5512'], [3.2, '#e08420'], [4.8, '#eda336']];
  const path = new Path2D();
  bodyPts.forEach((p, i) => path[i ? 'lineTo' : 'moveTo']((p.x + 5.5) * S, (11.5 - p.y) * S));
  path.closePath();
  g.lineJoin = 'round';
  for (let d = 4.8; d > 0; d -= 0.04) {
    const i = ramp.findIndex(r => r[0] >= d), [d0, c0] = ramp[i - 1], [d1, c1] = ramp[i];
    g.strokeStyle = new THREE.Color(c0).lerp(new THREE.Color(c1), (d - d0) / (d1 - d0)).getStyle();
    g.lineWidth = 2 * d * S;
    g.stroke(path);
  }
  for (let i = 0; i < 420; i++) { // ash grain, along the neck axis
    const y = Math.random() * N, w = rand(10, 34), f = rand(0.0012, 0.003);
    g.strokeStyle = `rgba(50,18,4,${rand(0.04, 0.2)})`;
    g.lineWidth = rand(0.7, 4);
    g.beginPath();
    for (let x = 0; x <= N; x += 16) g.lineTo(x, y + Math.sin(x * f + y * 0.006) * w);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  t.repeat.set(1 / W, 1 / W); // extrude UVs are raw shape coordinates (inches)
  t.offset.set(5.5 / W, 11.5 / W);
  return t;
}
const gloss = { clearcoat: 1, clearcoatRoughness: 0.09 };
const grow = (pts, d) => { // offset an outline outward (d > 0) or inward, in inches
  d *= -Math.sign(THREE.ShapeUtils.area(pts)); // outward whichever way the outline winds
  return pts.map((q, i) => { const t = pts[(i + 1) % pts.length].clone().sub(pts.at(i - 1)).normalize(); return V(q.x - t.y * d, q.y + t.x * d); });
};
const screws = (at, z, r = 0.11) => {
  const items = at.map(q => V(...q));
  const turn = items.map(() => { const a = rand(0, Math.PI); return V(Math.cos(a), Math.sin(a)); });
  scatter(bass, new THREE.SphereGeometry(1, 16, 10), M.steel, items.map(q => [V(q.x, q.y, z), V(0, 0, 1), V(r, r, 0.05)]));
  scatter(bass, new THREE.BoxGeometry(r * 1.5, 0.025, 0.02), M.seam, items.map((q, i) => [V(q.x, q.y, z + 0.045), V(0, 0, 1), V(1, 1, 1), turn[i]]));
};
add(bass, plate(bodyPts, 1.7, 0.48), [surface(mat(0xffffff, 0.45, 0, { map: sunburst(), ...gloss }), { tint: 'diffuseColor.rgb *= 1.-.45*smoothstep(.62,.85,noise(p*vec3(110.,1900.,1.)))*lod(1000.);' }), mat(0x070404, 0.4, 0, gloss)], 0, 0, -1.7);

const guardPts = outline([[10.72,-0.05],[10.49,1.14],[9.86,2.06],[8.67,2.84],[7.35,3.43],[6.03,3.67],[4.7,3.56],[3.65,3.2],[2.66,2.53],[2,1.6],[1.69,0.67],[1.63,-0.12],[1.72,-0.91],[2.06,-1.84],[2.72,-2.62],[3.65,-3.28],[4.7,-3.66],[5.89,-3.8],[7.21,-3.64],[8.54,-3.17],[9.72,-2.37],[10.52,-1.27]]);
add(bass, plate(guardPts, 0.1), M.guard);
add(bass, plate(grow(guardPts, 0.055), 0.06, 0.01), M.bone); // the white ply showing around the edge
screws([[9.95,1.57],[9.99,-1.65],[7.6,3.07],[7.62,-3.15],[5.19,3.36],[5.22,-3.46],[2.47,2.13],[2.47,-2.2],[1.96,-0.04]], 0.1);
add(bass, plate(outline([[5.63,-3.86],[6.03,-3.92],[6.26,-4.38],[6.09,-4.91],[5.3,-5.58],[4.04,-6.18],[2.72,-6.39],[1.4,-6.14],[0.21,-5.55],[-0.71,-4.63],[-1.27,-3.71],[-1.37,-3.21],[-1.18,-3],[-0.71,-3.02],[-0.25,-3.31],[0.54,-3.96],[1.67,-4.39],[2.85,-4.51],[4.04,-4.33],[4.97,-3.99]]), 0.14), M.chrome);
screws([[6,-4.17],[4.56,-5.71],[4.02,-4.5],[2.38,-4.67],[2.09,-6.1],[0.58,-4.05],[-0.18,-5.05],[-1.18,-3.25]], 0.14, 0.09);
const knob = new THREE.LatheGeometry([[0.001,0.52],[0.22,0.515],[0.3,0.48],[0.34,0.41],[0.35,0.32],[0.35,0.08],[0.4,0.04],[0.4,0]].map(q => new THREE.Vector2(...q)).reverse(), 48).rotateX(Math.PI / 2);
for (const [x, y] of [[5.21,-4.68],[3.34,-5.46],[1.16,-5.09]]) add(bass, knob, M.chrome, x, y, 0.13);
add(bass, new THREE.TorusGeometry(0.24, 0.08, 12, 32), M.chrome, -0.58, -3.87, 0.16);
add(bass, new THREE.CylinderGeometry(0.17, 0.17, 1.2, 16), M.black, -0.58, -3.87, 0.6).rotation.x = Math.PI / 2;
for (const [x, y, side] of [[17.75, 3.75, 1], [-2.75, 0, -1]]) // strap buttons
  add(bass, new THREE.LatheGeometry([[0.1,0],[0.1,0.3],[0.26,0.36],[0.26,0.46],[0.001,0.48]].map(q => new THREE.Vector2(...q)), 24).rotateZ(-side * Math.PI / 2), M.chrome, x, y, -0.85);

// Humbucker with its eight big pole pieces
const PICKUP = 3.67; // inches from the saddles
add(bass, new RoundedBoxGeometry(1.92, 3.6, 0.42, 4, 0.12), M.black, PICKUP, 0, 0.2);
for (const [x, y] of [[0.48, 1.88], [-0.48, 1.88], [0, -1.88]]) add(bass, new THREE.CylinderGeometry(0.17, 0.17, 0.2, 20), M.black, PICKUP + x, y, 0.12).rotation.x = Math.PI / 2;
screws([[PICKUP + 0.48, 1.93], [PICKUP - 0.48, 1.93], [PICKUP, -1.93]], 0.23, 0.08);
for (const x of [-0.48, 0.48]) for (let s = 0; s < 4; s++)
  add(bass, new THREE.CylinderGeometry(0.19, 0.19, 0.06, 24), M.steel, PICKUP + x, stringY(s, PICKUP), 0.42).rotation.x = Math.PI / 2;

// Bridge: bell-shaped plate, foam mutes in front of barrel saddles, ball ends behind
add(bass, plate(outline([[1.47,1.46],[1.48,-0.04],[1.47,-1.51],[1.14,-1.76],[0.34,-2.01],[-0.58,-2.15],[-1.57,-2.1],[-1.77,-1.87],[-1.8,-0.07],[-1.77,1.75],[-1.57,1.99],[-0.58,2.05],[0.34,1.93],[1.14,1.7]]), 0.14), M.chrome);
for (let s = 0; s < 4; s++) {
  const y = stringY(s, 0);
  add(bass, new RoundedBoxGeometry(0.62, 0.68, 0.12, 3, 0.05), M.steel, 1.08, y, 0.24);
  add(bass, new THREE.SphereGeometry(0.21, 20, 12), M.chrome, 1.08, y, 0.3).scale.z = 0.4;
  add(bass, new RoundedBoxGeometry(0.42, 0.66, 0.34, 3, 0.05), M.dark, 0.5, y, 0.3);
  add(bass, new THREE.CylinderGeometry(0.17, 0.17, 0.72, 24), M.steel, 0, y, 0.38);
  for (const k of [-0.24, 0.24]) add(bass, new THREE.CylinderGeometry(0.06, 0.06, 0.5, 10), M.black, 0, y + k, 0.36).rotation.x = Math.PI / 2;
  const spring = new THREE.CatmullRomCurve3([...Array(73)].map((_, i) => V(-0.2 - i * 0.0135, y + 0.16 + Math.cos(i * Math.PI / 4) * 0.08, 0.3 + Math.sin(i * Math.PI / 4) * 0.08)));
  add(bass, new THREE.TubeGeometry(spring, 200, 0.02, 5), M.steel);
}
for (const y of [1.75, -1.75]) {
  add(bass, new THREE.CylinderGeometry(0.22, 0.24, 0.16, 28), M.chrome, 0, y, 0.2).rotation.x = Math.PI / 2;
  add(bass, new THREE.CylinderGeometry(0.1, 0.1, 0.02, 6), M.seam, 0, y, 0.285).rotation.x = Math.PI / 2;
}

// Neck, frets, inlays
const nw = x => lerp(2.5, 1.65, (x - 9.7) / (SCALE - 9.7)) / 2;
add(bass, plate([V(9.7, -nw(9.7)), V(SCALE + 0.2, -nw(SCALE)), V(SCALE + 0.2, nw(SCALE)), V(9.7, nw(9.7))], 0.3, 0.02), M.maple, 0, 0, 0.12);
add(bass, new THREE.CylinderGeometry(nw(SCALE), nw(11.6), SCALE - 11.4, 32, 1, false, Math.PI / 2, Math.PI).rotateZ(-Math.PI / 2).scale(1, 0.99, 0.62), M.maple, (SCALE + 11.6) / 2, 0, 0.14);
for (let n = 1; n <= 21; n++) add(bass, new THREE.CapsuleGeometry(0.05, nw(fretX(n)) * 2 - 0.1, 4, 10), M.steel, fretX(n), 0, 0.425);
for (const n of [3, 5, 7, 9, 12, 15, 17, 19]) for (const y of n === 12 ? [-0.5, 0.5] : [0])
  add(bass, new THREE.CylinderGeometry(0.13, 0.13, 0.02, 20), M.black, (fretX(n) + fretX(n - 1)) / 2, y, 0.42).rotation.x = Math.PI / 2;
add(bass, new THREE.BoxGeometry(0.18, 1.65, 0.2), M.bone, SCALE + 0.05, 0, 0.45);

// 3+1 headstock
add(bass, plate(outline([[34.04,0.83],[34.41,0.85],[34.69,1.03],[34.93,1.39],[35.14,1.76],[35.33,1.88],[35.63,1.87],[36.18,1.74],[37.27,1.41],[38.67,1.06],[39.82,0.77],[40.8,0.5],[41.28,0.35],[41.62,0.11],[41.82,-0.19],[41.91,-0.67],[41.84,-1.1],[41.66,-1.47],[41.41,-1.74],[41.16,-1.92],[41.02,-1.97],[40.86,-1.84],[40.55,-1.6],[40.19,-1.42],[39.76,-1.33],[39.34,-1.32],[38.73,-1.4],[38,-1.59],[37.21,-1.84],[36.6,-2.01],[36.12,-2.06],[35.78,-1.97],[35.54,-1.7],[35.33,-1.34],[35.05,-1.04],[34.75,-0.89],[34.41,-0.83],[34.04,-0.83]]), 0.6, 0.1), M.maple, 0, 0, -0.42);
const posts = [[35.83,0.9],[37.67,0.41],[39.52,-0.07],[36.75,-1.06]].map(q => V(...q));
// Clover-leaf tuner key: three lobes, narrowing to the shaft (which points along +x)
const clover = plate([...Array(120)].map((_, i) => {
  const a = i / 120 * Math.PI * 2, stem = Math.exp(-((Math.atan2(Math.sin(a), Math.cos(a)) / 0.38) ** 2));
  const lobes = Math.max(...[Math.PI, 1.62, -1.62].map(c => { const k = 0.34 * Math.cos(a - c), q = 0.38 ** 2 - (0.34 * Math.sin(a - c)) ** 2; return k + Math.sqrt(Math.max(0, q)); }));
  const rad = Math.max(lobes, 0.3 + 0.45 * stem);
  return V(Math.cos(a) * rad, Math.sin(a) * rad);
}), 0.12, 0.02);
posts.forEach((p, s) => {
  const side = s === 3 ? -1 : 1, edge = [2.0, 1.65, 1.35, -1.95][s], tilt = side * Math.PI / 2 + (side > 0 ? 0.22 : -0.22);
  add(bass, new THREE.CylinderGeometry(0.36, 0.42, 0.1, 32), M.chrome, p.x, p.y, 0.21).rotation.x = Math.PI / 2;
  add(bass, new THREE.LatheGeometry([[0.24,0],[0.17,0.12],[0.15,0.26],[0.21,0.4],[0.19,0.46],[0.001,0.46]].map(q => new THREE.Vector2(...q)), 28).rotateX(Math.PI / 2), M.chrome, p.x, p.y, 0.22);
  const dir = V(Math.cos(tilt), Math.sin(tilt)), shaft = add(bass, new THREE.CylinderGeometry(0.09, 0.09, 1.9, 12), M.chrome);
  const root = V(p.x + 0.2, edge, -0.2);
  shaft.position.copy(root).addScaledVector(dir, -0.45);
  shaft.quaternion.setFromUnitVectors(V(0, 1), dir);
  const key = add(bass, clover, M.key);
  key.position.copy(root).addScaledVector(dir, 0.95).add(V(0, 0, -0.07));
  key.rotation.z = tilt + Math.PI;
});
add(bass, new THREE.CylinderGeometry(0.26, 0.3, 0.16, 28), M.chrome, 35.57, -0.5, 0.5).rotation.x = Math.PI / 2; // string tree
add(bass, new THREE.CylinderGeometry(0.1, 0.1, 0.3, 12), M.chrome, 35.57, -0.5, 0.3).rotation.x = Math.PI / 2;
{
  const c = Object.assign(document.createElement('canvas'), { width: 1024, height: 160 }), g = c.getContext('2d');
  g.fillStyle = '#1a0f08';
  g.font = '900 74px "Arial Narrow", Arial';
  g.fillText('MUSIC MAN', 10, 112, 480);
  g.font = 'italic 100px "Snell Roundhand", "Brush Script MT", cursive';
  g.fillText('StingRay Bass', 505, 108, 505);
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const logo = add(bass, new THREE.PlaneGeometry(3.7, 0.58), new THREE.MeshStandardMaterial({ map, transparent: true, roughness: 1, envMapIntensity: 0.3 }), 39.7, -0.85, 0.185);
  logo.rotation.z = -0.1;
}
scene.add(bass);

// Strings: a morph target bows each one sideways, so vibration is a single number per frame.
let strings = [];
const WIRE = mat(0xd9d6cf, 0.34, 0.85, { emissive: 0x6b645a, emissiveIntensity: 0.55 }); // bright enough to follow on dark wood
function stringUp(count) {
  for (const m of strings) { bass.remove(m); m.geometry.dispose(); }
  STRINGS = count;
  strings = [];
  for (let s = 0; s < count; s++) {
    const a = V(0, stringY(s, 0), 0.6), b = V(SCALE, stringY(s, SCALE), 0.57), r = lerp(0.062, 0.029, s / (count - 1)), post = posts[s + 4 - count] ?? posts[s];
    const len = a.distanceTo(b), geo = new THREE.CylinderGeometry(r, r, len, 6, 24), pos = geo.attributes.position, bow = pos.clone();
    for (let i = 0; i < pos.count; i++) bow.setX(i, pos.getX(i) + Math.cos(pos.getY(i) / len * Math.PI));
    geo.morphAttributes.position = [bow];
    const m = add(bass, geo, WIRE);
    m.position.copy(a).lerp(b, 0.5);
    m.quaternion.setFromUnitVectors(V(0, 1), b.clone().sub(a).normalize());
    const ends = [add(bass, new THREE.TubeGeometry(new THREE.LineCurve3(a, V(-1.2, a.y, 0.12)), 1, r, 6), WIRE)];
    if (s < 4) ends.push(add(bass, new THREE.TubeGeometry(new THREE.LineCurve3(b, V(post.x, post.y, 0.4)), 1, r, 6), WIRE));
    strings.push(m, ...ends);
    m.userData.string = s;
  }
}

// ---------- The picture. Everything below is a pure function of song time, so playing, seeking and exporting always match. ----------
const stage = $('stage'), ctx = stage.getContext('2d', { alpha: false });
const FONT = '"Barlow Condensed","Arial Narrow",Arial,sans-serif', CREAM = '#f7ecd8', INK = '#160c07';
// Each string takes one ring of the sunburst, dark edge to bright centre.
const BURST = ['#ff4b32', '#ff8c24', '#ffc935', '#fff0bd'], paint = s => STRINGS <= 4 ? BURST[s] : s === 0 ? '#d65a9a' : BURST[Math.min(3, s - 1)];
const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const TAB = { head: 330, top: 445, bottom: 725, now: 300 }; // clear of Instagram's own controls at the top, bottom and right
const markX = f => f > 0 ? lerp(fretX(f), fretX(f - 1), 0.42) : SCALE - 0.1;
let song;

function prepare(next) {
  song = next;
  stringUp(song.tuning.length);
  // Tab spacing grows with the square root of duration, as in printed music: fast runs stay readable and rests waste no room.
  let x = 0;
  song.track = song.onsets.map((o, i) => {
    const at = { t: o.t, x }, gap = (song.onsets[i + 1]?.t ?? song.length) - o.t, beat = (o.notes[0].end - o.notes[0].t) / o.notes[0].beats || 0.5;
    x += 34 + 112 * Math.sqrt(clamp(gap / beat, 0.12, 6));
    return at;
  });
  song.track.push({ t: Math.max(song.length, song.track.at(-1).t + 0.1), x });
  // Camera path: where the hand is over the next couple of seconds, blurred over time so moves start early and land softly.
  const STEP = 1 / 30, count = Math.ceil(song.length / STEP) + 2, lo = new Float32Array(count), hi = new Float32Array(count), wide = new Float32Array(count);
  let first = 0, seen = false;
  for (let i = 0; i < count; i++) {
    const t = i * STEP;
    while (first < song.notes.length && song.notes[first].end < t - 0.15) first++;
    let min = 99, max = -1, near = false;
    for (let k = first; k < song.notes.length && song.notes[k].t < t + 1.8; k++) {
      near = true;
      if (song.notes[k].f) { min = Math.min(min, song.notes[k].f); max = Math.max(max, song.notes[k].f); }
    }
    wide[i] = near ? 0 : 1; // nothing to play: pull back and show the whole bass
    if (max < 0) { lo[i] = i ? lo[i - 1] : NaN; hi[i] = i ? hi[i - 1] : NaN; continue; }
    if (!seen) { lo.fill(min, 0, i); hi.fill(max, 0, i); seen = true; }
    lo[i] = min;
    hi[i] = max;
  }
  if (!seen) { lo.fill(1); hi.fill(5); }
  const blur = (list, sigma) => { // three box passes make a good Gaussian
    let from = list;
    for (let pass = 0, r = Math.round(sigma / STEP); pass < 3; pass++) {
      const out = new Float32Array(count);
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += from[clamp(i, 0, count - 1)];
      for (let i = 0; i < count; i++) { out[i] = sum / (2 * r + 1); sum += from[Math.min(count - 1, i + r + 1)] - from[Math.max(0, i - r)]; }
      from = out;
    }
    return from;
  };
  song.camera = [blur(lo, 0.33), blur(hi, 0.33), blur(wide, 0.4)].map(list => t => { const i = clamp(t / STEP, 0, count - 1.001), k = Math.floor(i); return lerp(list[k], list[k + 1], i - k); });
}

const project = (x, y, z = 0.5) => { point.set(x, y, z).multiplyScalar(IN).project(camera); return { x: (point.x + 1) * W / 2, y: (1 - point.y) * H / 2 }; };
const eye = V(), look = V(), point = V(), PITCH = 0.93, HAND = [960, 1480]; // the notes in play are framed between these two heights
function point3(mid, dist, wide) {
  look.set(mid, 0, 0.4).lerp(point.set(20.5, 0, 0), wide).multiplyScalar(IN);
  eye.set(mid - Math.sin(PITCH) * dist, 0, Math.cos(PITCH) * dist).lerp(point.set(5.2, 0, 98), wide).multiplyScalar(IN);
  camera.position.copy(eye);
  camera.up.set(1, lerp(-0.09, -0.12, wide), 0);
  camera.setViewOffset(W, H, 0, lerp(-285, -110, wide), W, H);
  camera.lookAt(look);
  camera.updateMatrixWorld();
}
function aim(t) {
  const wide = smooth(song.camera[2](t), 0.15, 1), middle = (song.camera[0](t) + song.camera[1](t)) / 2, half = Math.max(2, (song.camera[1](t) - song.camera[0](t)) / 2);
  const lo = Math.max(1, middle - half), top = markX(lo), low = markX(Math.max(lo + 4, middle + half));
  const room = HAND[1] - HAND[0] + 130 * smooth(half, 3, 6); // long reaches get a little more height
  let mid = (top + low) / 2, dist = 14;
  for (let i = 0; i < 9; i++) { // back off and slide until the notes fit the frame
    point3(mid, dist, 0);
    const a = project(top, 0).y, b = project(low, 0).y;
    dist *= clamp((b - a) / room, 0.6, 1.6);
    mid += ((HAND[0] + HAND[1]) / 2 - (a + b) / 2) / ((b - a) / (top - low));
  }
  point3(mid, dist, wide);
  return wide;
}
const inch = (x, z = 0.5) => { const a = project(x, -0.5, z), b = project(x, 0.5, z); return Math.hypot(a.x - b.x, a.y - b.y); }; // pixels per inch there

const text = (str, x, y, size, color, { weight = 700, align = 'center', alpha = 1 } = {}) => {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.fillText(str, x, y + size * 0.04);
  ctx.globalAlpha = 1;
};
const label = n => n.dead ? '×' : String(n.f);
const disc = (x, y, r) => { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); };
const search = (list, t) => { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; list[m].t <= t ? a = m + 1 : b = m; } return a - 1; };

// A stingray seen from above, nose up, about two units wide. `flap` moves the wingtips, `sway` swings the tail.
function ray(x, y, r, turn, flap, sway, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(turn);
  ctx.scale(r, r);
  ctx.lineCap = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = 0.13;
  ctx.beginPath();
  ctx.moveTo(0, 0.9);
  ctx.bezierCurveTo(0.05 + sway * 0.3, 1.6, -sway * 0.7, 2.1, sway, 2.9);
  ctx.stroke();
  const w = 2.05 - Math.abs(flap) * 0.3, tip = 0.02 + flap * 0.34, body = new Path2D();
  body.moveTo(0, -1.34);
  body.bezierCurveTo(0.5, -1.3, 0.95, -0.98, w, tip); // leading edge sweeps out to a pointed wingtip
  body.bezierCurveTo(1.45, tip + 0.22, 0.98, 0.72, 0.46, 1.0); // trailing edge curls back in
  body.bezierCurveTo(0.42, 1.34, 0.16, 1.34, 0.08, 1.12); // the two small fins beside the tail
  body.lineTo(-0.08, 1.12);
  body.bezierCurveTo(-0.16, 1.34, -0.42, 1.34, -0.46, 1.0);
  body.bezierCurveTo(-0.98, 0.72, -1.45, tip + 0.22, -w, tip);
  body.bezierCurveTo(-0.95, -0.98, -0.5, -1.3, 0, -1.34);
  ctx.shadowColor = color;
  ctx.shadowBlur = 46;
  ctx.fillStyle = CREAM;
  ctx.fill(body);
  ctx.shadowBlur = 0;
  ctx.save();
  ctx.clip(body);
  const wing = ctx.createRadialGradient(0, 0, 0.75, 0, 0, 2);
  wing.addColorStop(0, 'rgba(0,0,0,0)');
  wing.addColorStop(1, color);
  ctx.fillStyle = wing;
  ctx.fillRect(-2.2, -1.5, 4.4, 3);
  ctx.restore();
  ctx.lineWidth = 0.09;
  ctx.lineJoin = 'round';
  ctx.stroke(body);
  ctx.fillStyle = INK;
  for (const s of [-1, 1]) { ctx.beginPath(); ctx.ellipse(s * 0.3, -0.98, 0.09, 0.12, s * 0.5, 0, Math.PI * 2); ctx.fill(); }
  ctx.restore();
}

const backdrop = (() => { // the finish of the bass as a room: amber glow, red, then black
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H }), g = c.getContext('2d'), burst = g.createRadialGradient(W / 2, 1240, 60, W / 2, 1200, 1150);
  for (const [at, color] of [[0, '#5a2a0c'], [0.35, '#3a1408'], [0.7, '#170807'], [1, '#080505']]) burst.addColorStop(at, color);
  g.fillStyle = burst;
  g.fillRect(0, 0, W, H);
  return c;
})();
const shade = (() => {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  for (const [at, a] of [[0, 0.97], [0.36, 0.95], [0.43, 0.6], [0.5, 0], [0.86, 0], [1, 0.75]]) g.addColorStop(at, `rgba(9,5,4,${a})`);
  return g;
})();

function draw(t) {
  const wide = aim(t), close = 1 - smooth(wide, 0.1, 0.6), now = search(song.onsets, t);
  scene.environmentIntensity = lerp(0.75, 0.5, wide);
  // what each string is doing
  const ringing = Array(STRINGS).fill(null);
  for (let i = now; i >= 0 && i > now - 40; i--) for (const n of song.onsets[i].notes) if (!ringing[n.s]) ringing[n.s] = n;
  for (const m of strings) {
    const n = ringing[m.userData.string];
    if (m.userData.string === undefined) continue;
    const age = n ? t - n.t : 9, live = n && t < n.end + 0.08;
    m.morphTargetInfluences[0] = live ? 0.09 * Math.exp(-age * 3) * Math.sin(age * (95 + 20 * n.s)) : 0;
  }
  renderer.render(scene, camera);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.drawImage(backdrop, 0, 0);
  ctx.drawImage(renderer.domElement, 0, 0);

  // Ringing strings glow from the fretted note down to the bridge: the length that is really vibrating.
  ctx.lineCap = 'round';
  ctx.globalCompositeOperation = 'lighter';
  ringing.forEach((n, s) => {
    if (!n || t > n.end + 0.25) return;
    const power = Math.exp(-(t - n.t) * 1.6) * (1 - smooth(t, n.end, n.end + 0.25)), a = project(markX(n.f), stringY(s, markX(n.f))), end = Math.max(1, look.x / IN - 14), b = project(end, stringY(s, end));
    ctx.strokeStyle = paint(s);
    for (const [w, k] of [[34, 0.16], [16, 0.3], [6, 0.9]]) {
      ctx.lineWidth = w;
      ctx.globalAlpha = k * power;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  });
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, W, H);

  if (close > 0) drawNeck(t, now, close);
  drawTab(t, now);
}

function drawNeck(t, now, alpha) {
  const ceiling = 815; // board positions above this line are hidden behind the tab strip
  const active = now >= 0 ? song.onsets[now].notes.filter(n => t < n.end) : [];
  for (let f = 1; f <= 21; f++) { // fret numbers ride along the edge of the neck
    const x = markX(f), p = project(x, nw(x) + 0.42, 0.3), size = inch(x, 0.3) * 0.4, on = active.find(n => n.f === f);
    if (p.y < ceiling - 20 || p.y > H + 60) continue;
    text(f, p.x, p.y, size * (on ? 1.3 : 1), on ? paint(on.s) : CREAM, { alpha: alpha * smooth(p.y, ceiling - 20, ceiling + 50) * (on ? 1 : 0.62) });
  }
  // Open strings are played at the nut. When that is out of view, they sit at the top of the visible string.
  let a = 0, b = SCALE - 0.1;
  for (let i = 0; i < 18; i++) { const m = (a + b) / 2; project(m, 0).y > ceiling + 10 ? a = m : b = m; }
  const open = Math.min(SCALE - 0.1, b), spot = n => { const x = n.f ? markX(n.f) : open, p = project(x, stringY(n.s, x)); return { ...p, r: clamp(inch(x) * 0.27, 34, 62) * Math.min(1, 3.6 / (STRINGS - 1)) }; };

  // What comes next, furthest first. A ring closes onto each note and touches it exactly on the beat.
  const seen = new Set(), ahead = [];
  for (let i = now + 1; i < song.onsets.length && song.onsets[i].t < t + 1.9 && ahead.length < 5; i++) for (const n of song.onsets[i].notes) {
    const key = n.s * 100 + n.f;
    if (!seen.has(key)) ahead.push({ n, order: i - now });
    seen.add(key);
  }
  for (const { n, order } of ahead.reverse()) {
    const p = spot(n), wait = n.t - t;
    if (order > 2) p.r *= 0.8;
    const fade = alpha * smooth(1.9 - wait, 0, 0.35) * (order === 1 ? 1 : order === 2 ? 0.85 : 0.6);
    ctx.globalAlpha = fade;
    disc(p.x, p.y, p.r);
    ctx.fillStyle = order === 1 ? paint(n.s) : INK;
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = order === 1 ? INK : paint(n.s);
    ctx.stroke();
    if (order <= 2) {
      disc(p.x, p.y, p.r * (1.08 + 1.5 * clamp(wait / 0.9, 0, 1)));
      ctx.strokeStyle = paint(n.s);
      ctx.globalAlpha = fade * (1 - clamp(wait / 0.9, 0, 1));
      ctx.lineWidth = 6;
      ctx.stroke();
    }
    text(label(n), p.x, p.y, p.r * 1.35, order === 1 ? INK : paint(n.s), { weight: 800, alpha: fade });
  }
  if (now >= 0) for (const n of song.onsets[now].notes) { // the hit: a ripple spreading over the wood
    const p = spot(n), age = t - n.t;
    for (const delay of [0, 0.09]) {
      const k = (age - delay) / 0.55;
      if (k <= 0 || k >= 1) continue;
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, p.r * (1 + 2.4 * Math.sqrt(k)), p.r * (1 + 2.4 * Math.sqrt(k)) * 0.62, 0, 0, Math.PI * 2);
      ctx.strokeStyle = paint(n.s);
      ctx.lineWidth = 7 * (1 - k);
      ctx.globalAlpha = alpha * (1 - k);
      ctx.stroke();
    }
    if (n !== song.onsets[now].notes[0] && t < n.end) { // other notes of a double stop
      ctx.globalAlpha = alpha;
      disc(p.x, p.y, p.r * 1.15);
      ctx.fillStyle = CREAM;
      ctx.fill();
      ctx.lineWidth = 8;
      ctx.strokeStyle = paint(n.s);
      ctx.stroke();
      text(label(n), p.x, p.y, p.r * 1.5, INK, { weight: 800, alpha });
    }
  }
  // The stingray carries the note being played, then swims to the next one and lands on its beat.
  const from = song.onsets[Math.max(0, now)].notes[0], to = song.onsets[now + 1]?.notes[0];
  let p = spot(from), n = from, turn = 0, flap = Math.sin(t * 5) * 0.25, glide = 0;
  if (now < 0) p.y += 900 * smooth(from.t - t, 0, 1.2);
  else if (to) {
    const travel = Math.min(0.34, (to.t - from.t) * 0.62), k = clamp((t - to.t + travel) / travel, 0, 1), q = spot(to), e = k * k * (3 - 2 * k), away = Math.hypot(q.x - p.x, q.y - p.y);
    if (k > 0 && away > 4) {
      glide = Math.sin(k * Math.PI);
      turn = Math.atan2(q.x - p.x, p.y - q.y);
      if (Math.abs(turn) > Math.PI / 2) turn -= Math.sign(turn) * Math.PI; // backs up rather than flipping over
      turn *= glide * 0.8;
      flap = Math.sin(k * Math.PI * 2) * 0.9;
    }
    p = { x: lerp(p.x, q.x, e) + glide * Math.min(60, away * 0.25), y: lerp(p.y, q.y, e) - glide * Math.min(50, away * 0.12), r: lerp(p.r, q.r, e) };
    if (k > 0.5) n = to;
  }
  const hit = now >= 0 ? Math.exp(-(t - from.t) * 14) : 0, size = p.r * (1.12 + 0.3 * hit + 0.12 * glide);
  ctx.globalAlpha = alpha * 0.35;
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.ellipse(p.x + 10 + 16 * glide, p.y + 14 + 34 * glide, size * 1.7, size * 0.9, turn, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = alpha;
  ray(p.x, p.y, size, turn, flap, Math.sin(t * 4.2) * 0.35, paint(n.s));
  text(label(n), p.x, p.y, size * 1.42, INK, { weight: 800, alpha: alpha * (now < 0 ? 0 : 1) });
}

function drawTab(t, now) {
  const { head, top, bottom, now: at } = TAB, row = s => lerp(bottom, top, s / (STRINGS - 1)), left = 132, right = W - 40;
  const bar = song.bars[Math.max(0, search(song.bars, t))], section = song.bars.slice(0, song.bars.indexOf(bar) + 1).findLast(b => b.section)?.section ?? '';
  text(song.title, 60, head, 62, CREAM, { weight: 800, align: 'left' });
  ctx.font = `800 62px ${FONT}`;
  const room = ctx.measureText(song.title).width;
  if (room < 640) text(song.artist, 82 + room, head + 6, 42, CREAM, { weight: 500, align: 'left', alpha: 0.65 });
  text(section, W - 60, head + 6, 42, BURST[2], { weight: 600, align: 'right' });

  const k = clamp(search(song.track, t), 0, song.track.length - 2), a = song.track[k], b = song.track[k + 1];
  const scroll = a.x + (b.x - a.x) * Math.min(1, (t - a.t) / (b.t - a.t)), xAt = x => at + x - scroll;
  const edge = x => smooth(x, left - 10, left + 70) * (1 - smooth(x, right - 130, right));
  const fade = ctx.createLinearGradient(left, 0, right, 0);
  for (const [p, o] of [[0, 0], [0.07, 0.38], [0.85, 0.38], [1, 0]]) fade.addColorStop(p, `rgba(247,236,216,${o})`);
  ctx.strokeStyle = fade;
  ctx.lineWidth = 3;
  for (let s = 0; s < STRINGS; s++) {
    ctx.beginPath();
    ctx.moveTo(left, row(s));
    ctx.lineTo(right, row(s));
    ctx.stroke();
    text(NAMES[song.tuning[s] % 12], 82, row(s), 46, paint(s), { weight: 700 });
  }
  for (const m of song.bars) { // bar lines sit just before their first note
    const i = clamp(search(song.track, m.t + 0.002), 0, song.track.length - 2), p = song.track[i], q = song.track[i + 1], x = xAt(lerp(p.x, q.x, clamp((m.t - p.t) / (q.t - p.t), 0, 1))) - 44;
    if (x < left || x > right) continue;
    ctx.globalAlpha = 0.45 * edge(x);
    ctx.strokeStyle = CREAM;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    text(m.n, x, top - 58, 28, CREAM, { weight: 600, alpha: 0.6 * edge(x) });
  }
  ctx.globalAlpha = 1;
  const beam = ctx.createLinearGradient(at - 48, 0, at + 48, 0); // the "now" window
  for (const [p, o] of [[0, 0], [0.5, 0.26], [1, 0]]) beam.addColorStop(p, `rgba(242,165,49,${o})`);
  ctx.fillStyle = beam;
  ctx.fillRect(at - 48, top - 52, 96, bottom - top + 104);

  const size = Math.min(76, (bottom - top) / (STRINGS - 1) * 0.86);
  for (let i = Math.max(0, now - 6); i < song.onsets.length; i++) {
    const x = xAt(song.track[i].x);
    if (x > right) break;
    for (const n of song.onsets[i].notes) {
      const y = row(n.s), hot = i === now && t < n.end + 0.05, past = i <= now && !hot, alpha = edge(x) * (past ? 0.3 : 1), pop = hot ? 1 + 0.35 * Math.exp(-(t - n.t) * 9) : 1;
      if (alpha <= 0.01) continue;
      if (n.link) { // hammer-ons and pull-offs curve, slides are straight
        const to = song.onsets.slice(i + 1, i + 8).findIndex(o => o.notes.some(q => q.s === n.s)), x2 = to >= 0 ? xAt(song.track[i + 1 + to].x) : x + 70;
        ctx.globalAlpha = alpha * 0.8;
        ctx.strokeStyle = paint(n.s);
        ctx.lineWidth = 4;
        ctx.beginPath();
        if (n.link === 'slide') { ctx.moveTo(x + size * 0.5, y + 12); ctx.lineTo(x2 - size * 0.5, y - 12); }
        else { ctx.moveTo(x, y - size * 0.45); ctx.quadraticCurveTo((x + x2) / 2, y - size * 0.8, x2, y - size * 0.45); }
        ctx.stroke();
      }
      const str = label(n), half = (str.length > 1 ? 0.46 : 0.28) * size * pop;
      ctx.globalAlpha = edge(x);
      ctx.fillStyle = hot ? paint(n.s) : '#0b0605';
      ctx.beginPath();
      ctx.roundRect(x - half - 6, y - size * 0.46 * pop, half * 2 + 12, size * 0.92 * pop, 14);
      ctx.fill();
      text(str, x, y, size * pop, hot ? INK : paint(n.s), { weight: 800, alpha });
    }
  }
}

// ---------- Sound. Karplus-Strong: noise circulates in a delay one period long, losing a little energy and brightness each trip. ----------
async function renderSound() {
  const out = new Float32Array(Math.ceil((song.length + 0.3) * RATE)), DAMP = 0.42, soft = 1 - Math.exp(-2 * Math.PI * 260 / RATE);
  for (const note of song.notes) {
    const hz = 440 * 2 ** ((note.midi - 69) / 12), period = RATE / hz, delay = period - DAMP, whole = Math.floor(delay), frac = delay - whole;
    const loss = 10 ** (-3 / (hz * (note.dead ? 0.09 : note.mute ? 0.6 : clamp(3.4 - (note.midi - 28) * 0.05, 1, 3.4)))); // 60 dB decay time
    const line = new Float32Array(whole + 2), pick = Math.round(period * 0.17), noise = Array.from(line, () => Math.random() * 2 - 1);
    let low = 0, energy = 0;
    for (let i = 0; i < line.length * 3; i++) { // a fingertip's rounded pluck, 17% along the string
      low += soft * (noise[i % line.length] - noise[(i + line.length - pick) % line.length] - low);
      line[i % line.length] = low;
    }
    const mean = line.reduce((a, b) => a + b) / line.length;
    for (let i = 0; i < line.length; i++) energy += (line[i] -= mean) ** 2;
    const level = 0.24 / Math.sqrt(energy / line.length);
    // The pickup hears the string at one spot, which hollows out some harmonics.
    const tap = Math.max(1, Math.round(period * PICKUP / fretX(note.f))), heard = new Float32Array(tap);
    const from = Math.round(note.t * RATE), count = Math.min(Math.round((note.end - note.t) * RATE), out.length - from), n = line.length, attack = 0.0015 * RATE, release = 0.012 * RATE;
    let prev = 0;
    for (let i = 0; i < count; i++) {
      const a = line[(i + n - whole) % n], b = line[(i + n - whole - 1) % n], y = a + (b - a) * frac;
      line[i % n] = loss * ((1 - DAMP) * y + DAMP * prev);
      prev = y;
      out[from + i] += (y - 0.6 * heard[i % tap]) * level * Math.min(1, i / attack, (count - i) / release);
      heard[i % tap] = y;
    }
  }
  const room = new OfflineAudioContext(2, out.length, RATE), dry = room.createBuffer(1, out.length, RATE);
  dry.copyToChannel(out, 0);
  const drive = room.createWaveShaper(), comp = room.createDynamicsCompressor(), volume = room.createGain(), input = new AudioBufferSourceNode(room, { buffer: dry });
  drive.curve = Float32Array.from({ length: 2049 }, (_, i) => Math.tanh((i / 1024 - 1) * 2.4) / Math.tanh(2.4));
  drive.oversample = '4x';
  comp.threshold.value = -20;
  comp.ratio.value = 4;
  volume.gain.value = 0.7;
  const eq = [['lowshelf', 90, 5], ['peaking', 450, -3], ['peaking', 1600, 4], ['lowpass', 5200, 0]].map(([type, frequency, gain]) => new BiquadFilterNode(room, { type, frequency, gain }));
  [input, drive, ...eq, comp, volume, room.destination].reduce((a, b) => a.connect(b));
  input.start();
  return room.startRendering();
}

// ---------- Playing ----------
let audio, source, sound, position = 0, startedAt = 0, exporting = false, clip = { a: 0, b: 1 };
const looping = () => $('loop').checked;
function where() {
  if (!source) return position;
  const t = source.from + Math.max(0, audio.currentTime - startedAt - (audio.outputLatency || 0));
  return source.loop && t > clip.b ? clip.a + (t - clip.a) % (clip.b - clip.a) : t;
}
function stop() {
  if (!source) return;
  position = Math.min(where(), song.length);
  source.onended = null;
  source.stop();
  source = null;
  $('play').setAttribute('aria-label', 'Play');
  $('play').innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 3l15 9-15 9z"/></svg>';
}
async function play() {
  if (!sound || exporting) return;
  stop();
  audio ??= new AudioContext({ sampleRate: RATE });
  await audio.resume();
  if (looping() && (position < clip.a || position >= clip.b - 0.05)) position = clip.a;
  if (position >= song.length - 0.05) position = 0;
  source = new AudioBufferSourceNode(audio, { buffer: sound, loop: looping(), loopStart: clip.a, loopEnd: clip.b });
  source.from = position;
  source.connect(audio.destination);
  startedAt = audio.currentTime + 0.06;
  source.start(startedAt, position);
  source.onended = () => { stop(); position = 0; };
  $('play').setAttribute('aria-label', 'Pause');
  $('play').innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 3h5v18H5zM14 3h5v18h-5z"/></svg>';
}
function seek(t) {
  const on = !!source;
  stop();
  position = clamp(t, 0, song.length - 0.01);
  if (on) play();
}
$('play').onclick = () => source ? stop() : play();
$('loop').onchange = () => source && seek(where());
addEventListener('keydown', e => {
  if (e.code !== 'Space' || e.target.closest('button,select,input,a')) return;
  e.preventDefault();
  $('play').click();
});

// ---------- Song map: every note in the song, the clip, and the playhead ----------
const map = $('map'), mctx = map.getContext('2d'), mm = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
let still;
function paintMap() {
  const d = devicePixelRatio, w = map.clientWidth, h = map.clientHeight;
  map.width = w * d;
  map.height = h * d;
  still = Object.assign(document.createElement('canvas'), { width: map.width, height: map.height });
  const g = still.getContext('2d'), x = t => t / song.length * w, midis = song.notes.map(n => n.midi), lo = Math.min(...midis), hi = Math.max(...midis, lo + 1);
  g.scale(d, d);
  g.fillStyle = '#0f0a08';
  g.fillRect(0, 0, w, h);
  g.font = `600 15px ${FONT}`;
  let free = 0;
  for (const b of song.bars) {
    g.fillStyle = b.section ? '#6b4d38' : '#261a14';
    g.fillRect(x(b.t), b.section ? 0 : 24, 1, h);
    if (b.section && x(b.t) >= free) { g.fillStyle = '#b7a48f'; g.fillText(b.section, x(b.t) + 5, 16); free = x(b.t) + g.measureText(b.section).width + 14; }
  }
  for (const n of song.notes) { g.fillStyle = paint(n.s); g.fillRect(x(n.t), lerp(h - 10, 32, (n.midi - lo) / (hi - lo)) - 2, Math.max(1.5, x(n.end - n.t) - 1), 4); }
}
function drawMap(t) {
  if (!still) return;
  const w = map.width, h = map.height, d = devicePixelRatio, a = clip.a / song.length * w, b = clip.b / song.length * w;
  mctx.drawImage(still, 0, 0);
  mctx.fillStyle = 'rgba(242,165,49,.16)';
  mctx.fillRect(a, 0, b - a, h);
  mctx.fillStyle = '#f2a531';
  for (const x of [a, b - 4 * d]) { mctx.fillRect(x, 0, 4 * d, h); }
  mctx.fillStyle = CREAM;
  mctx.fillRect(t / song.length * w - d, 0, 2 * d, h);
  $('clock').textContent = `${mm(t)} / ${mm(song.length)}`;
  map.setAttribute('aria-valuemax', Math.round(song.length));
  map.setAttribute('aria-valuenow', Math.round(t));
  map.setAttribute('aria-valuetext', mm(t));
}
let drag = '';
const timeAt = e => { const r = map.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * song.length; };
map.onpointerdown = e => {
  if (exporting) return;
  const px = map.clientWidth / song.length, t = timeAt(e), da = Math.abs(t - clip.a) * px, db = Math.abs(t - clip.b) * px;
  drag = Math.min(da, db) > 10 ? 'seek' : da < db ? 'a' : 'b';
  map.setPointerCapture(e.pointerId);
  map.onpointermove(e);
};
map.onpointermove = e => {
  if (!drag) { const px = map.clientWidth / song.length, t = timeAt(e); map.style.cursor = Math.min(Math.abs(t - clip.a), Math.abs(t - clip.b)) * px < 10 ? 'ew-resize' : 'pointer'; return; }
  const t = timeAt(e);
  if (drag === 'seek') return seek(t);
  const edges = song.bars.map((b, i) => i).sort((p, q) => Math.abs((drag === 'a' ? song.bars[p].t : song.bars[p].end) - t) - Math.abs((drag === 'a' ? song.bars[q].t : song.bars[q].end) - t));
  $(drag === 'a' ? 'from' : 'to').value = edges[0] + 1;
  setClip(drag);
};
map.onpointerup = map.onpointercancel = () => { drag = ''; };
map.onkeydown = e => { const step = { ArrowLeft: -2, ArrowRight: 2 }[e.key]; if (step && !exporting) { e.preventDefault(); seek(where() + step); } };
function setClip(moved) { // bars are counted as played, so a repeated bar has its own number here
  const last = song.bars.length;
  let a = clamp(Math.round(+$('from').value) || 1, 1, last), b = clamp(Math.round(+$('to').value) || 1, 1, last);
  if (a > b) moved === 'b' ? a = b : b = a;
  $('from').value = a;
  $('to').value = b;
  clip = { a: song.bars[a - 1].t, b: song.bars[b - 1].end, name: `bars ${a}-${b}` };
  const s = clip.b - clip.a + introFor(clip);
  $('length').textContent = `${s.toFixed(1)} seconds with the opening zoom${s > 180 ? '. Reels can be up to 3 minutes.' : ''}`;
  if (source?.loop) seek(where());
}
$('from').onchange = () => setClip('a');
$('to').onchange = () => setClip('b');

// ---------- Saving a clip. Frames are drawn one by one rather than recorded, so a slow computer still makes a smooth video. ----------
// Every video opens on the whole bass, in silence, then zooms in as the first note arrives (the camera path does that by
// itself when nothing is due). A clip that starts with a rest already has some of that silence.
const INTRO = 3;
const heldOrLater = a => song.onsets.map(o => ({ ...o, notes: o.notes.filter(n => n.t >= a - 0.004 || n.end > a + 0.05) })).filter(o => o.notes.length);
function introFor({ a, b }) {
  const first = heldOrLater(a)[0];
  return first && first.t < b ? Math.max(0, INTRO - Math.max(0, first.t - a)) : 0;
}
/** The song from `a` on, starting `intro` seconds in: nothing before the clip shows. */
function fromClip({ a }, intro) {
  const at = t => Math.max(0, t - a) + intro, onsets = heldOrLater(a).map(o => ({ t: at(o.t), notes: o.notes.map(n => ({ ...n, t: at(n.t), end: at(n.end) })) }));
  const k = song.bars.findIndex(b => b.end > a + 0.004), bars = song.bars.slice(k).map(b => ({ ...b, t: at(b.t), end: at(b.end) }));
  bars[0].section ||= song.bars.slice(0, k).findLast(b => b.section)?.section;
  return { ...song, onsets, notes: onsets.flatMap(o => o.notes), bars, length: at(song.length) };
}
let cancelled = false;
$('save').onclick = async () => {
  if (exporting) { cancelled = true; return; }
  stop();
  exporting = true;
  cancelled = false;
  $('save').textContent = 'Cancel';
  $('bar').hidden = false;
  $('play').disabled = $('track').disabled = $('from').disabled = $('to').disabled = true;
  const FPS = 30, { a, b, name } = clip, full = song, intro = introFor(clip), frames = Math.round((intro + b - a) * FPS), output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
  try {
    const picture = { codec: 'avc', bitrate: 12e6 }, voice = { codec: 'aac', bitrate: 192e3 };
    if (!await MB.canEncodeVideo('avc', { width: W, height: H, bitrate: 12e6 }) || !await MB.canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: RATE, bitrate: 192e3 }))
      throw new Error('This browser cannot make Instagram-ready video. Try Chrome or Safari on a Mac, or Chrome on Windows.');
    const video = new MB.CanvasSource(stage, picture), track = new MB.AudioBufferSource(voice);
    output.addVideoTrack(video, { frameRate: FPS });
    output.addAudioTrack(track);
    await output.start();
    const quiet = Math.round(intro * RATE), count = Math.round(frames / FPS * RATE) - quiet, part = new AudioBuffer({ numberOfChannels: 2, length: quiet + count, sampleRate: RATE }), from = Math.round(a * RATE);
    for (let c = 0; c < 2; c++) {
      const data = sound.getChannelData(Math.min(c, sound.numberOfChannels - 1)).slice(from, from + count), into = part.getChannelData(c);
      for (let i = 0; i < data.length; i++) into[quiet + i] = data[i] * Math.min(1, i / 240, (count - i) / (0.12 * RATE)); // no clicks at the cuts
    }
    if (intro) prepare(fromClip(clip, intro)); // `full` comes back below
    const pictures = async () => {
      for (let i = 0; i < frames && !cancelled; i++) {
        draw((intro ? 0 : a) + i / FPS);
        await video.add(i / FPS, 1 / FPS);
        if (i % 10 === 0) { $('bar').value = i / frames; say(`Saving ${name}: ${Math.round(i / frames * 100)}%`); await new Promise(r => setTimeout(r)); }
      }
      video.close();
    };
    await Promise.all([pictures(), track.add(part).then(() => track.close())]);
    if (cancelled) { await output.cancel(); say('Stopped. Nothing was saved.'); return; }
    await output.finalize();
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([output.target.buffer], { type: 'video/mp4' })), download: `${song.title} ${name}.mp4`.replace(/[\\/:*?"<>|]/g, '') });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    say(`Saved ${link.download} (${(output.target.buffer.byteLength / 1e6).toFixed(1)} MB) to your downloads.`);
  } catch (error) {
    console.error(error);
    say(`The video was not saved. ${error.message}`, true);
  } finally {
    song = full;
    exporting = false;
    position = a;
    if (waiting) openTab(waiting);
    $('save').textContent = 'Save clip as video';
    $('bar').hidden = true;
    $('play').disabled = $('track').disabled = $('from').disabled = $('to').disabled = false;
  }
};

// ---------- Opening a file ----------
let score, job = 0;
async function useTrack(index) {
  const mine = ++job, next = readTrack(score, score.tracks[index]);
  if (!next.notes.length) throw new Error('That track has no notes in it.');
  stop();
  prepare(next);
  sound = null;
  $('play').disabled = $('save').disabled = true;
  position = 0;
  $('from').max = $('to').max = song.bars.length;
  $('from').value = 1;
  $('to').value = Math.min(8, song.bars.length);
  setClip('a');
  paintMap();
  await new Promise(r => setTimeout(r, 30)); // let the new picture appear before the sound is worked out
  const ready = await renderSound();
  if (mine !== job) return;
  sound = ready;
  $('play').disabled = $('save').disabled = false;
}
async function open(next) {
  const tracks = playable(next);
  if (!tracks.length) throw new Error('There is no bass or guitar track in it.');
  const best = tracks.reduce((a, b) => bassScore(b) > bassScore(a) ? b : a);
  score = next;
  $('track').replaceChildren(...tracks.map(t => new Option(`${t.name || 'Track ' + (t.index + 1)}${t === best ? ' (bass)' : ''}`, t.index, false, t === best)));
  await useTrack(best.index);
  return bassScore(best) >= 3;
}
// tabShare (src/Reel.tsx) sends the room's open tab. One that arrives while a video is being saved waits for it.
let waiting = null;
async function openTab(tab) {
  waiting = exporting ? tab : null;
  if (exporting) return;
  say('Opening the tab…');
  try {
    const bytes = new Uint8Array(tab.data), text = () => new TextDecoder().decode(bytes);
    const next = tab.ext === 'tex' ? alphaTab.importer.ScoreLoader.loadAlphaTex(text()) : alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes);
    next.moises = text().slice(0, 2000).includes('<software>Moises');
    if (!next.title) next.title = tab.name.replace(/\.[^.]+$/, '');
    const sure = await open(next);
    say(!sure ? 'No track looked like a bass, so this is the closest one. You can pick another above.' : !song.untabbed ? '' : song.moises ? 'Frets are worked out the way Moises shows them.' : 'This file has no fret positions, so the fingering is a suggestion.');
  } catch (error) {
    console.error(error);
    say(`This tab can't be shown here. ${error.message}`, true);
  }
}
$('track').onchange = async e => { try { await useTrack(+e.target.value); say(''); } catch (error) { say(error.message, true); } };
for (const type of ['dragover', 'drop']) addEventListener(type, e => e.preventDefault()); // a dropped file must not replace this page
addEventListener('resize', () => song && paintMap());

await Promise.allSettled([500, 600, 700, 800].map(w => document.fonts.load(`${w} 40px "Barlow Condensed"`)));
if (parent.tabshareNative?.platform === 'ios') { // WKWebView has no download handler
  $('save').hidden = true;
  $('length').after(Object.assign(document.createElement('p'), { textContent: 'To save videos, open this room in Chrome or the desktop app.' }));
}
addEventListener('message', e => { if (e.origin === location.origin && e.source === parent) openTab(e.data); });
parent.postMessage('reel-ready', location.origin);
renderer.setAnimationLoop(() => {
  if (exporting || !song) return;
  const t = where();
  draw(t);
  drawMap(t);
});
