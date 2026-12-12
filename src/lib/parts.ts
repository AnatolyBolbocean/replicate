import * as THREE from 'three';
import { concat, repairMesh, subtract, union, volume } from './csg';
import { jointOps, type JointOps } from './joints';
import {
  FLANGE_R, FLANGE_T, FLOOR_T, LID_T, RIM_H, RIM_W, STAND_HOLE, STAND_R, WALL_T,
  batterySpec, boxSize, ledCubeBottomZ, ledCubeSocketDepth, standStart, standTopZ,
  type BatterySpec, type LampSettings,
} from './lampTypes';
import {
  lidHalf, lidHoleRadius, lightTipHeight, lithoMap, lithoRange, lithoThicknessAt, pointLedSources, stripLayout, type LithoSource,
} from './litho';

export type { LithoSource } from './litho';

const CURVE = 96;

/** Keeps only positions (non-indexed) so different generators can be merged into one part. */
function positionsOnly(geometry: THREE.BufferGeometry): Float32Array {
  const source = geometry.index ? geometry.toNonIndexed() : geometry;
  const array = Float32Array.from(source.getAttribute('position').array as ArrayLike<number>);
  if (source !== geometry) source.dispose();
  geometry.dispose();
  return array;
}

/** Every shell is checked separately, so all faces point outward. */
function outward(positions: Float32Array): Float32Array {
  const probe = new THREE.BufferGeometry();
  probe.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const flipped = volume(probe) < 0;
  probe.dispose();
  if (!flipped) return positions;
  for (let i = 0; i < positions.length; i += 9) {
    for (let k = 0; k < 3; k++) {
      const t = positions[i + 3 + k];
      positions[i + 3 + k] = positions[i + 6 + k];
      positions[i + 6 + k] = t;
    }
  }
  return positions;
}

export function mergeShells(shells: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const arrays = shells.map(shell => outward(positionsOnly(shell)));
  const total = arrays.reduce((sum, array) => sum + array.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const array of arrays) { merged.set(array, offset); offset += array.length; }
  // Lathe seams produce values like sin(2π) ≈ -1e-16. Only snap near-zero noise; rounding real
  // coordinates would break welded edges on dense meshes.
  for (let i = 0; i < merged.length; i++) if (Math.abs(merged[i]) < 1e-7) merged[i] = 0;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(merged, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function extrude(shape: THREE.Shape, depth: number, z = 0): THREE.BufferGeometry {
  const geometry = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: CURVE });
  if (z) geometry.translate(0, 0, z);
  return geometry;
}

function rectPath(path: THREE.Path, hx: number, hy: number) {
  path.moveTo(-hx, -hy); path.lineTo(hx, -hy); path.lineTo(hx, hy); path.lineTo(-hx, hy); path.closePath();
}

function outline(s: LampSettings, offset: number): THREE.Shape {
  const box = boxSize(s);
  const shape = new THREE.Shape();
  if (s.shape === 'round') shape.absarc(0, 0, box.r + offset, 0, Math.PI * 2, false);
  else rectPath(shape, box.ax + offset, box.ay + offset);
  return shape;
}

function outlineHole(s: LampSettings, offset: number): THREE.Path {
  const box = boxSize(s);
  const path = new THREE.Path();
  if (s.shape === 'round') path.absarc(0, 0, box.r + offset, 0, Math.PI * 2, true);
  else rectPath(path, box.ax + offset, box.ay + offset);
  return path;
}

function ring(s: LampSettings, outer: number, inner: number): THREE.Shape {
  const shape = outline(s, outer);
  shape.holes.push(outlineHole(s, inner));
  return shape;
}

/** Keyhole: the screw head enters the round hole, then the lamp slides down onto the slot. */
function keyhole(x: number, y: number): THREE.Path {
  const head = 4, half = 2.1, length = 7;
  const h = Math.sqrt(head * head - half * half);
  const path = new THREE.Path();
  path.moveTo(x + half, y + h);
  path.lineTo(x + half, y + length);
  path.absarc(x, y + length, half, 0, Math.PI, false);
  path.lineTo(x - half, y + h);
  path.absarc(x, y, head, Math.atan2(h, -half), Math.atan2(h, half) + Math.PI * 2, false);
  path.closePath();
  return path;
}

export function keyholePositions(s: LampSettings): [number, number][] {
  const box = boxSize(s);
  if (s.shape === 'round') {
    const inner = box.r - WALL_T;
    if (inner < 22) return [];
    return [[-inner * 0.42, inner * 0.22], [inner * 0.42, inner * 0.22]];
  }
  const ix = box.ax - WALL_T, iy = box.ay - WALL_T;
  if (ix < 18 || iy < 18) return [];
  const x = Math.min(ix - 8, 28);
  const y = Math.min(iy * 0.35, iy - 13);
  return [[-x, y], [x, y]];
}

function capsule(x: number, y0: number, y1: number, r: number): THREE.Path {
  const path = new THREE.Path();
  const steps = 20;
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI * i / steps;
    const px = x + Math.cos(a) * r, py = y1 + Math.sin(a) * r;
    if (i) path.lineTo(px, py); else path.moveTo(px, py);
  }
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI + Math.PI * i / steps;
    path.lineTo(x + Math.cos(a) * r, y0 + Math.sin(a) * r);
  }
  path.closePath();
  return path;
}

/* ------------------------------------------------------------------ battery */

const TRAY_WALL = 1.6;
const EAR_X = (battery: BatterySpec) => battery.trayW / 2 + 3.5;

/** Profile of (x, z) points extruded along y, centred on y = 0 (a single solid). */
function prismY(profile: number[][], length: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  profile.forEach(([x, z], i) => (i ? shape.lineTo(x, z) : shape.moveTo(x, z)));
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: length, bevelEnabled: false });
  geometry.translate(0, 0, -length / 2);
  // source (X, Y, Z) → world (x, z, y)
  geometry.applyMatrix4(new THREE.Matrix4().makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0)));
  return geometry;
}

/** Box-side features that hold the battery tray, in world coordinates. */
function batteryBase(s: LampSettings, battery: BatterySpec): { add: THREE.BufferGeometry[]; cut: THREE.BufferGeometry[] } {
  const add: THREE.BufferGeometry[] = [], cut: THREE.BufferGeometry[] = [];
  const y0 = battery.offsetY;
  const place = (geometry: THREE.BufferGeometry, x: number, y: number, z: number) => { geometry.translate(x, y, z); return geometry; };
  if (s.batteryMount === 'screw') {
    // The ears of the tray lie on the floor; M2×4 screws bite into the floor.
    for (const side of [-1, 1]) {
      const pilot = new THREE.CylinderGeometry(0.85, 0.85, 3.2, 20);
      pilot.rotateX(Math.PI / 2);
      cut.push(place(pilot, side * EAR_X(battery), y0, FLOOR_T + 0.1 - 0.4));
    }
  }
  if (s.batteryMount === 'clip') {
    // Flexible posts with a lip that hold the tray down — one L-shaped solid per post.
    for (const side of [-1, 1]) {
      for (const dy of [-battery.trayL / 3, battery.trayL / 3]) {
        const x0 = side * (battery.trayW / 2 + 0.3);
        const top = FLOOR_T + battery.trayH + 1.4;
        const profile = [[x0, FLOOR_T - 0.4], [x0 + side * 2, FLOOR_T - 0.4], [x0 + side * 2, top], [x0 - side * 1.6, top], [x0 - side * 1.6, top - 1.2], [x0, top - 1.2]];
        add.push(place(prismY(profile, 7), 0, y0 + dy, 0));
      }
    }
  }
  if (s.batteryMount === 'slot') {
    // L-shaped rails: the tray slides in along y under the lips.
    for (const side of [-1, 1]) {
      const length = battery.trayL * 0.9;
      const x0 = side * (battery.trayW / 2 + 2.4);
      const profile = [[x0, FLOOR_T - 0.4], [x0 + side * 1.6, FLOOR_T - 0.4], [x0 + side * 1.6, FLOOR_T + 4.6], [x0 - side * 1.8, FLOOR_T + 4.6], [x0 - side * 1.8, FLOOR_T + 3.4], [x0, FLOOR_T + 3.4]];
      add.push(place(prismY(profile, length), 0, y0, 0));
    }
  }
  return { add, cut };
}

/** Battery tray (cells along y), centred on the origin; placed at the cable side of the box. */
export function buildBatteryTray(s: LampSettings, battery: BatterySpec): THREE.BufferGeometry {
  const gap = 0.7;
  const lug = s.batteryMount === 'screw' || s.batteryMount === 'clip';
  const length = battery.length + 2 * TRAY_WALL + (lug ? 8 : 0);
  const shape = new THREE.Shape();
  const hx = battery.trayW / 2, hy = battery.trayH / 2, r = 2;
  shape.moveTo(-hx + r, -hy);
  shape.lineTo(hx - r, -hy); shape.quadraticCurveTo(hx, -hy, hx, -hy + r);
  shape.lineTo(hx, hy - r); shape.quadraticCurveTo(hx, hy, hx - r, hy);
  shape.lineTo(-hx + r, hy); shape.quadraticCurveTo(-hx, hy, -hx, hy - r);
  shape.lineTo(-hx, -hy + r); shape.quadraticCurveTo(-hx, -hy, -hx + r, -hy);
  for (let i = 0; i < battery.count; i++) {
    const cx = -hx + gap + battery.d / 2 + i * (battery.d + gap);
    const hole = new THREE.Path();
    hole.absarc(cx, 0, battery.d / 2 + 0.3, 0, Math.PI * 2, true);
    shape.holes.push(hole);
  }
  const shells: THREE.BufferGeometry[] = [];
  const body = new THREE.ExtrudeGeometry(shape, { depth: length, bevelEnabled: false, curveSegments: 28 });
  body.rotateX(Math.PI / 2);
  body.translate(0, length / 2, 0);
  shells.push(body);
  if (s.batteryMount === 'screw') {
    for (const side of [-1, 1]) {
      const ear = new THREE.Shape();
      rectPath(ear, 3.5, 3.5);
      const hole = new THREE.Path();
      hole.absarc(0, 0, 1.3, 0, Math.PI * 2, true);
      ear.holes.push(hole);
      const geometry = new THREE.ExtrudeGeometry(ear, { depth: 2.4, bevelEnabled: false, curveSegments: 24 });
      geometry.translate(side * EAR_X(battery), 0, -hy);
      shells.push(geometry);
    }
  }
  if (s.batteryMount === 'slot') {
    for (const side of [-1, 1]) {
      const flange = new THREE.BoxGeometry(3.4, length * 0.9, 1.6);
      flange.translate(side * (hx + 1.0), 0, -hy + 0.8);
      shells.push(flange);
    }
  }
  return mergeShells(shells);
}

/* ---------------------------------------------------------------- box, lid */

const CELL = 4;

/** Points of the box outline (CCW), offset from the box surface, with a vertex at least every CELL mm. */
function ringPoints(s: LampSettings, offset: number): THREE.Vector2[] {
  const box = boxSize(s);
  if (s.shape === 'round') {
    const r = box.r + offset;
    return Array.from({ length: CURVE }, (_, i) => new THREE.Vector2(Math.cos(i / CURVE * Math.PI * 2) * r, Math.sin(i / CURVE * Math.PI * 2) * r));
  }
  const x = box.ax + offset, y = box.ay + offset;
  const corners = [new THREE.Vector2(-x, -y), new THREE.Vector2(x, -y), new THREE.Vector2(x, y), new THREE.Vector2(-x, y)];
  const points: THREE.Vector2[] = [];
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4];
    const steps = Math.max(1, Math.ceil(a.distanceTo(b) / CELL));
    for (let k = 0; k < steps; k++) points.push(a.clone().lerp(b, k / steps));
  }
  return points;
}

function keyholeRing(x: number, y: number): THREE.Vector2[] {
  const points = keyhole(x, y).getPoints(24);
  if (points.length > 1 && points[0].distanceTo(points[points.length - 1]) < 1e-6) points.pop();
  let area = 0;
  points.forEach((p, i) => { const q = points[(i + 1) % points.length]; area += p.x * q.y - q.x * p.y; });
  return area < 0 ? points.reverse() : points;
}

/**
 * The box without any boolean operation: outer wall, flat rim, inner wall, floor and keyhole
 * holes are built from shared ring vertices, so the shell is watertight. Walls are split into
 * small cells so that later cuts never meet a huge triangle.
 */
function cupGeometry(s: LampSettings): THREE.BufferGeometry {
  const outer = ringPoints(s, 0), inner = ringPoints(s, -WALL_T);
  const n = outer.length, m = inner.length, H = s.baseHeight;
  const holes = s.keyholes ? keyholePositions(s).map(([x, y]) => keyholeRing(x, y)) : [];
  const positions: number[] = [];
  const vertex = (p: THREE.Vector2, z: number) => { positions.push(p.x, p.y, z); return positions.length / 3 - 1; };
  const indices: number[] = [];
  const quad = (a: number, b: number, c: number, d: number) => indices.push(a, b, c, a, c, d);
  const levels = (from: number, to: number) => Math.max(1, Math.ceil((to - from) / CELL));

  // Outer wall, faces outwards.
  const outerRows: number[][] = [];
  const outerLevels = levels(0, H);
  for (let k = 0; k <= outerLevels; k++) outerRows.push(outer.map(p => vertex(p, H * k / outerLevels)));
  for (let k = 0; k < outerLevels; k++) for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    quad(outerRows[k][i], outerRows[k][j], outerRows[k + 1][j], outerRows[k + 1][i]);
  }
  const outerBottom = outerRows[0], outerTop = outerRows[outerLevels];

  // Inner wall, faces the axis.
  const innerRows: number[][] = [];
  const innerLevels = levels(FLOOR_T, H);
  for (let k = 0; k <= innerLevels; k++) innerRows.push(inner.map(p => vertex(p, H - (H - FLOOR_T) * k / innerLevels)));
  for (let k = 0; k < innerLevels; k++) for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    quad(innerRows[k][i], innerRows[k][j], innerRows[k + 1][j], innerRows[k + 1][i]);
  }
  const innerTop = innerRows[0], innerFloor = innerRows[innerLevels];

  // Keyhole walls (hole boundary faces into the hole) and their rings at z = 0 and z = FLOOR_T.
  const holeBottom: number[][] = [], holeTop: number[][] = [];
  holes.forEach(ring => {
    const bottom = ring.map(p => vertex(p, 0)), top = ring.map(p => vertex(p, FLOOR_T));
    holeBottom.push(bottom); holeTop.push(top);
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      quad(top[i], top[j], bottom[j], bottom[i]);
    }
  });

  const planar = (contour: THREE.Vector2[], contourIds: number[], up: boolean, holeRings: THREE.Vector2[][], holeIds: number[][]) => {
    const all = [...contour, ...holeRings.flat()];
    const ids = [...contourIds, ...holeIds.flat()];
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holeRings)) {
      const cross = (all[b].x - all[a].x) * (all[c].y - all[a].y) - (all[b].y - all[a].y) * (all[c].x - all[a].x);
      if ((cross > 0) === up) indices.push(ids[a], ids[b], ids[c]); else indices.push(ids[a], ids[c], ids[b]);
    }
  };
  planar(outer, outerBottom, false, holes, holeBottom);                       // underside, with keyholes
  planar(outer, outerTop, true, [[...inner].reverse()], [[...innerTop].reverse()]); // rim
  planar(inner, innerFloor, true, holes, holeTop);                             // floor, with keyholes
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** Box mounted on the wall: floor with keyholes, walls, joint features, optional strip guide ledge and cable notch. */
export function buildBase(s: LampSettings, ops: JointOps = jointOps(s)): THREE.BufferGeometry {
  let body = cupGeometry(s);
  const add = [...ops.box.add];
  const cut = [...ops.box.cut];
  const battery = batterySpec(s);
  if (battery) {
    const features = batteryBase(s, battery);
    add.push(...features.add);
    cut.push(...features.cut);
  }
  if (add.length) body = union(body, concat(add));
  if (s.lithophane && s.lithoLight === 'strip') {
    const layout = stripLayout(s);
    if (layout.hasLedge) {
      // Inner perimeter shelf for gluing the LED strip straight along the inside walls of the box.
      const ledge = extrude(ring(s, -WALL_T + 0.35, -WALL_T - layout.ledgeDepth), layout.ledgeZ1 - layout.ledgeZ0, layout.ledgeZ0);
      body = union(body, ledge);
      ledge.dispose();
    }
  }
  if (cut.length) body = subtract(body, concat(cut));
  return mergeShells([repairMesh(body)]);
}

/** Lid in print orientation: plate on the bed, the press-fit rim pointing up. */
export function buildLid(s: LampSettings): THREE.BufferGeometry {
  const plate = outline(s, -0.1);
  const hole = new THREE.Path();
  hole.absarc(0, 0, lidHoleRadius(s), 0, Math.PI * 2, true);
  plate.holes.push(hole);
  const shells = [extrude(plate, LID_T)];
  if (s.lidFit === 'rim') {
    const outer = -WALL_T - s.clearance;
    shells.push(extrude(ring(s, outer, outer - RIM_W), RIM_H + 0.05, LID_T - 0.05));
  }
  return mergeShells(shells);
}

/** Hollow LED stand (wires go inside); when ledCube is integral, merges the mounting cube onto the tip. */
export function buildStand(s: LampSettings): THREE.BufferGeometry {
  const start = standStart(s);
  const length = standTopZ(s) - start;
  if (s.ledCube && s.ledCubeMount === 'integral') {
    const size = s.ledCubeSize;
    const cubeZ0 = ledCubeBottomZ(s) - start;
    const outerProfile: THREE.Vector2[] = s.standFit === 'press'
      ? [[0, 0], [FLANGE_R, 0], [FLANGE_R, FLANGE_T], [STAND_R, FLANGE_T], [STAND_R, length], [0, length]].map(([x, y]) => new THREE.Vector2(x, y))
      : [[0, 0], [STAND_R, 0], [STAND_R, length], [0, length]].map(([x, y]) => new THREE.Vector2(x, y));
    const shaftRaw = new THREE.LatheGeometry(outerProfile, 40);
    shaftRaw.rotateX(Math.PI / 2);
    const shaft = mergeShells([shaftRaw]);
    const cube = new THREE.BoxGeometry(size, size, size);
    cube.translate(0, 0, cubeZ0 + size / 2);
    const boreH = cubeZ0 + size + 2;
    const bore = new THREE.CylinderGeometry(STAND_HOLE, STAND_HOLE, boreH, 28);
    bore.rotateX(Math.PI / 2);
    bore.translate(0, 0, boreH / 2 - 1);
    const combined = union(shaft, cube);
    const hollow = subtract(combined, bore);
    shaft.dispose(); cube.dispose(); bore.dispose(); combined.dispose();
    return mergeShells([hollow]);
  }
  const profile: THREE.Vector2[] = s.standFit === 'press'
    ? [[STAND_HOLE, 0], [FLANGE_R, 0], [FLANGE_R, FLANGE_T], [STAND_R, FLANGE_T], [STAND_R, length], [STAND_HOLE, length], [STAND_HOLE, 0]].map(([x, y]) => new THREE.Vector2(x, y))
    : [[STAND_HOLE, 0], [STAND_R, 0], [STAND_R, length], [STAND_HOLE, length], [STAND_HOLE, 0]].map(([x, y]) => new THREE.Vector2(x, y));
  const lathe = new THREE.LatheGeometry(profile, 40);
  lathe.rotateX(Math.PI / 2);
  return mergeShells([lathe]);
}

/**
 * Detachable cube that pushes onto the tip of the light stand, with flat faces for gluing LED
 * strip segments, a bottom socket matching the stand and a central wire pass-through hole.
 */
export function buildLedCube(s: LampSettings): THREE.BufferGeometry {
  const size = s.ledCubeSize;
  const socketR = STAND_R + Math.max(0.08, s.clearance * 0.5);
  const socketDepth = ledCubeSocketDepth(s);
  const cube = new THREE.BoxGeometry(size, size, size);
  cube.translate(0, 0, size / 2);
  const boreProfile = [
    [0, -1],
    [socketR, -1],
    [socketR, socketDepth],
    [STAND_HOLE, socketDepth],
    [STAND_HOLE, size + 1],
    [0, size + 1],
  ].map(([r, z]) => new THREE.Vector2(r, z));
  const boreRaw = new THREE.LatheGeometry(boreProfile, 36);
  boreRaw.rotateX(Math.PI / 2);
  const bore = mergeShells([boreRaw]);
  const result = subtract(cube, bore);
  cube.dispose();
  bore.dispose();
  return mergeShells([result]);
}

/* -------------------------------------------------------------- lithophane */

/** Uniform CCW perimeter samples that always hit exact corners on rectangular lids. */
function lidPerimeter(half: { x: number; y: number; round: boolean }, targetSegments: number): [number, number][] {
  if (half.round) {
    return Array.from({ length: targetSegments }, (_, i) => {
      const a = (i / targetSegments) * Math.PI * 2;
      return [Math.cos(a) * half.x, Math.sin(a) * half.x];
    });
  }
  const perim = 4 * (half.x + half.y);
  const nx = Math.max(12, Math.round((targetSegments * (2 * half.x)) / perim));
  const ny = Math.max(12, Math.round((targetSegments * (2 * half.y)) / perim));
  const pts: [number, number][] = [];
  for (let i = 0; i < nx; i++) pts.push([-half.x + (2 * half.x * i) / nx, -half.y]);
  for (let i = 0; i < ny; i++) pts.push([half.x, -half.y + (2 * half.y * i) / ny]);
  for (let i = 0; i < nx; i++) pts.push([half.x - (2 * half.x * i) / nx, half.y]);
  for (let i = 0; i < ny; i++) pts.push([-half.x, half.y - (2 * half.y * i) / ny]);
  return pts;
}

/** Lithophane lid with relief on the inner or outer face. The seating rim is part of the same closed mesh. */
export function buildLithophane(s: LampSettings, source: LithoSource | null): THREE.BufferGeometry {
  const half = lidHalf(s);
  const holeRadius = lidHoleRadius(s);
  const front = lithoRange(s).maxT;
  const outer = lidPerimeter(half, s.lithoSmooth ? 256 : 144);
  const segments = outer.length;
  const inner = outer.map(([ox, oy]): [number, number] => {
    const len = Math.hypot(ox, oy) || 1;
    return [(ox / len) * holeRadius, (oy / len) * holeRadius];
  });
  const rings: [number, number][][] = [inner];
  const append = (end: [number, number][], steps: number) => {
    const start = rings[rings.length - 1];
    for (let i = 1; i <= steps; i++) {
      rings.push(start.map(([x, y], k): [number, number] => {
        const f = i / steps;
        return [x + (end[k][0] - x) * f, y + (end[k][1] - y) * f];
      }));
    }
  };
  let rim = -1;
  if (s.lidFit === 'rim') {
    const inset = WALL_T + s.clearance - 0.25;
    const outlineAt = (d: number) => outer.map(([x, y]): [number, number] => {
      const k = half.round ? (half.x - d) / half.x : 1 / Math.max(Math.abs(x) / (half.x - d), Math.abs(y) / (half.y - d));
      return [k * x, k * y];
    });
    append(outlineAt(inset + RIM_W), s.lithoSmooth ? 80 : 43);
    rim = rings.length - 1;
    append(outlineAt(inset), 1);
    append(outer, 6);
  } else append(outer, s.lithoSmooth ? 88 : 50);

  const map = lithoMap(s, source, half.x, half.y);
  const reliefOutside = s.lithoSide === 'outer';
  const positions: number[] = [], index: number[] = [];
  for (const ring of rings) for (const [x, y] of ring) {
    positions.push(x, y, reliefOutside ? lithoThicknessAt(s, map, x, y, half, holeRadius) : front);
  }
  const offset = positions.length / 3;
  for (const ring of rings) for (const [x, y] of ring) {
    positions.push(x, y, reliefOutside ? 0 : Math.max(0, front - lithoThicknessAt(s, map, x, y, half, holeRadius)));
  }
  const drop = positions.length / 3;
  if (rim >= 0) {
    for (const ring of [rings[rim], rings[rim + 1]]) for (const [x, y] of ring) positions.push(x, y, -RIM_H);
  }
  const at = (r: number, k: number) => r * segments + (k % segments);
  for (let r = 0; r < rings.length - 1; r++) {
    for (let k = 0; k < segments; k++) {
      const a = at(r, k), b = at(r, k + 1), c = at(r + 1, k + 1), d = at(r + 1, k);
      index.push(a, d, c, a, c, b);
      const back = r === rim ? drop - rim * segments : offset;
      index.push(back + a, back + b, back + c, back + a, back + c, back + d);
    }
  }
  // Inner bore and outer skirt close the watertight shell.
  for (let k = 0; k < segments; k++) {
    const a = at(0, k), b = at(0, k + 1);
    index.push(a, b, offset + b, a, offset + b, offset + a);
    const a2 = at(rings.length - 1, k), b2 = at(rings.length - 1, k + 1);
    index.push(a2, offset + a2, offset + b2, a2, offset + b2, b2);
    if (rim >= 0) {
      const next = (k + 1) % segments;
      const i = offset + at(rim, k), j = offset + at(rim, k + 1);
      index.push(i, j, drop + next, i, drop + next, drop + k);
      const o = offset + at(rim + 1, k), p = offset + at(rim + 1, k + 1);
      index.push(o, drop + segments + k, drop + segments + next, o, drop + segments + next, p);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return geometry;
}

export function lithophaneSize(s: LampSettings): [number, number, number] {
  const half = lidHalf(s);
  const { maxT } = lithoRange(s);
  return [half.x * 2, half.y * 2, (s.lidFit === 'rim' ? RIM_H : 0) + maxT];
}

/* -------------------------------------------------------- light carrier */

/**
 * Plate that lies on the floor of the box and holds individual 5 mm LEDs facing up toward the
 * lithophane lid. Not needed for LED-strip mode (the strip glues directly to the inner contour of the box).
 */
export function buildLightCarrier(s: LampSettings): THREE.BufferGeometry {
  const plateT = 1.6;
  const plate = outline(s, -(WALL_T + 0.5));
  if (s.keyholes) for (const [x, y] of keyholePositions(s)) plate.holes.push(capsule(x, y, y + 7, 4.7));
  const shells: THREE.BufferGeometry[] = [extrude(plate, plateT)];
  const tip = lightTipHeight(s);
  const plateTop = FLOOR_T + plateT;
  // A 5 mm LED dome stands 2.2 mm proud of its socket.
  const height = Math.max(2, tip - 2.2 - plateTop);
  for (const led of pointLedSources(s)) {
    const socket = new THREE.Shape();
    socket.absarc(0, 0, 3.4, 0, Math.PI * 2, false);
    const bore = new THREE.Path();
    bore.absarc(0, 0, 2.65, 0, Math.PI * 2, true);
    socket.holes.push(bore);
    const geometry = extrude(socket, height + 0.05, plateT - 0.05);
    geometry.translate(led.x, led.y, 0);
    shells.push(geometry);
  }
  return mergeShells(shells);
}
