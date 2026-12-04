/**
 * Purpose: the interactive 3D FEA results view shown under a run_fea result on the Analysis Canvas: a banded contour
 *   (von Mises or displacement magnitude) on the deformed part, the undeformed shape as a ghost, the supports, the
 *   stress used for margins and the peaks marked and labeled, a scale bar and an axis triad.
 * Owns: FeaFieldViewer (default export, loaded lazily so three.js stays out of the main bundle).
 * Notes: The field comes from the local solver and is kept on the page (see getFeaField in src/api/client.ts).
 *   The scale bar, labels and triad are drawn on a 2D canvas over the WebGL one with the same routine that composites
 *   the print snapshot, so the PNG in the exported report matches the screen. Export is window.print(), and a live WebGL
 *   canvas often prints blank, so print shows the snapshot <img> (white background) and hides the live view.
 *   Renders on demand (no animation loop); everything is disposed on unmount.
 */
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { FeaField, FeaFieldPoint } from '../types';
import {
  CONTOUR_BANDS,
  type ContourMode,
  contourValues,
  formatContourValue,
  formatDisplacement,
  formatLocation,
  formatScale,
  formatStress,
  nearestNode,
  summarizeFeaField,
  type FeaFieldSummary,
} from './feaFieldMath';
import './FeaFieldViewer.css';

const SNAPSHOT_DELAY_MS = 250;
const SNAPSHOT_PIXEL_RATIO = 2;
const FOV_DEG = 30;
const LEGEND_WIDTH = 150;

interface OverlayTheme {
  text: string;
  muted: string;
  accent: string;
  panel: string;
  panelBorder: string;
  font: string;
}

const PRINT_THEME: OverlayTheme = {
  text: '#111111',
  muted: '#555555',
  accent: '#000000',
  panel: 'rgba(255, 255, 255, 0.92)',
  panelBorder: '#222222',
  font: '"Inter", "Segoe UI", Helvetica, Arial, sans-serif',
};

function screenTheme(el: HTMLElement): OverlayTheme {
  const style = getComputedStyle(el);
  const v = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    text: style.color || '#e6e6e6',
    muted: v('--text-2', '#b0b0c0'),
    accent: v('--accent', '#00d4aa'),
    panel: 'rgba(14, 16, 26, 0.86)',
    panelBorder: v('--border-strong', 'rgba(0, 212, 170, 0.34)'),
    font: style.fontFamily || PRINT_THEME.font,
  };
}

/** One labeled point on the plot. `rank` 0 is the main callout, 1 secondary, 2 dim. */
interface Callout {
  rank: 0 | 1 | 2;
  node: number;
  xyz: [number, number, number];
  lines: string[];
  note?: string;
}

interface ViewState {
  mode: ContourMode;
  deformed: boolean;
}

interface OverlayInput {
  width: number;
  height: number;
  theme: OverlayTheme;
  view: ViewState;
  range: { min: number; max: number; capped: boolean };
  scale: number;
  maxDisplacement: number;
  callouts: Array<Callout & { screen: [number, number] | null }>;
  triad: Array<{ label: string; color: string; dx: number; dy: number }>;
  /** Screen points (x, y pairs) sampled from the part, so labels can keep off it. */
  partPoints: Float32Array;
}

function bandColor(i: number): string {
  const [r, g, b] = CONTOUR_BANDS[i];
  return `rgb(${r}, ${g}, ${b})`;
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

interface Rect { x: number; y: number; w: number; h: number }

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Draws the scale bar, callouts, triad and caption. Used for the live overlay and for the print snapshot. */
function drawOverlay(ctx: CanvasRenderingContext2D, input: OverlayInput): void {
  const { width, height, theme, view, range } = input;
  ctx.textBaseline = 'middle';

  // Scale bar, top-left, max at the top like Abaqus/ANSYS.
  const n = CONTOUR_BANDS.length;
  const legendX = 14;
  const titleY = 18;
  const barTop = 50;
  const barH = Math.max(120, Math.min(height * 0.62, 300));
  const bandH = barH / n;
  const barW = 16;
  ctx.fillStyle = theme.text;
  ctx.font = `600 12px ${theme.font}`;
  ctx.fillText(view.mode === 'displacement' ? 'Displacement magnitude' : 'Von Mises stress', legendX, titleY);
  ctx.font = `11px ${theme.font}`;
  ctx.fillStyle = theme.muted;
  ctx.fillText(view.mode === 'displacement' ? 'in' : 'psi', legendX, titleY + 16);
  for (let i = 0; i < n; i += 1) {
    ctx.fillStyle = bandColor(n - 1 - i);
    ctx.fillRect(legendX, barTop + i * bandH, barW, bandH + 0.5);
  }
  ctx.strokeStyle = theme.text;
  ctx.lineWidth = 1;
  ctx.strokeRect(legendX + 0.5, barTop + 0.5, barW, barH);
  const span = range.max - range.min;
  ctx.font = `11px ${theme.font}`;
  for (let i = 0; i <= n; i += 1) {
    const y = barTop + i * bandH;
    const value = range.max - (span * i) / n;
    ctx.strokeStyle = theme.text;
    ctx.beginPath();
    ctx.moveTo(legendX + barW, Math.round(y) + 0.5);
    ctx.lineTo(legendX + barW + 4, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillStyle = theme.text;
    const text = formatContourValue(view.mode, value, span);
    ctx.fillText(i === 0 && range.capped ? `≥ ${text}` : text, legendX + barW + 7, y);
  }
  if (range.capped) {
    ctx.fillStyle = theme.muted;
    ctx.font = `10px ${theme.font}`;
    wrapText(ctx, 'Top band includes the singular support corner', LEGEND_WIDTH - 10).forEach((line, i) => {
      ctx.fillText(line, legendX, barTop + barH + 14 + i * 12);
    });
  }
  const legendRect: Rect = { x: 0, y: 0, w: LEGEND_WIDTH, h: barTop + barH + (range.capped ? 40 : 10) };

  // Callouts: markers first, then label boxes placed clear of the legend and of each other.
  // Keep labels off the triad (bottom-left) and the caption (bottom-right) too.
  ctx.font = `11px ${theme.font}`;
  const caption = view.deformed && input.scale > 0
    ? `Deformed shape, deformation x ${formatScale(input.scale)} (undeformed shown as outline)`
    : 'Undeformed shape';
  const captionW = ctx.measureText(caption).width + 16;
  const placed: Rect[] = [
    legendRect,
    { x: 0, y: height - 84, w: 84, h: 84 },
    { x: width - captionW - 8, y: height - 44, w: captionW + 8, h: 44 },
  ];
  const sorted = [...input.callouts].sort((a, b) => a.rank - b.rank);
  for (const callout of sorted) {
    if (!callout.screen) continue;
    const [px, py] = callout.screen;
    const strong = callout.rank === 0;
    const color = callout.rank === 2 ? theme.muted : theme.text;
    ctx.lineWidth = strong ? 2 : 1.5;
    ctx.strokeStyle = strong ? theme.accent : color;
    ctx.fillStyle = strong ? theme.accent : 'transparent';
    ctx.beginPath();
    ctx.arc(px, py, strong ? 5 : 4, 0, Math.PI * 2);
    if (strong) ctx.fill();
    ctx.stroke();
    if (strong) {
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  for (const callout of sorted) {
    if (!callout.screen) continue;
    const [px, py] = callout.screen;
    const strong = callout.rank === 0;
    const headFont = `${strong ? 700 : 600} ${strong ? 12.5 : 11.5}px ${theme.font}`;
    const bodyFont = `${strong ? 11.5 : 11}px ${theme.font}`;
    const noteFont = `10.5px ${theme.font}`;
    const maxW = strong ? 290 : 240;
    const rows: Array<{ text: string; font: string; color: string }> = [];
    callout.lines.forEach((text, i) => {
      ctx.font = i === 0 ? headFont : bodyFont;
      wrapText(ctx, text, maxW).forEach((t) => rows.push({
        text: t,
        font: i === 0 ? headFont : bodyFont,
        color: callout.rank === 2 ? theme.muted : (i === 0 ? theme.text : theme.muted),
      }));
    });
    if (callout.note) {
      ctx.font = noteFont;
      wrapText(ctx, callout.note, maxW).forEach((t) => rows.push({ text: t, font: noteFont, color: theme.muted }));
    }
    let boxW = 0;
    rows.forEach((row) => {
      ctx.font = row.font;
      boxW = Math.max(boxW, ctx.measureText(row.text).width);
    });
    const lineH = strong ? 16 : 14.5;
    boxW += 16;
    const boxH = rows.length * lineH + 10;
    const gap = strong ? 46 : 34;
    const candidates: Array<[number, number]> = [
      [gap, -gap - boxH], [-gap - boxW, -gap - boxH], [gap, gap], [-gap - boxW, gap],
      [gap * 2, -boxH / 2], [-gap * 2 - boxW, -boxH / 2], [-boxW / 2, -gap * 2 - boxH], [-boxW / 2, gap * 2],
      [gap * 2.6, -gap * 2 - boxH], [gap * 2.6, gap * 2], [-gap * 2.6 - boxW, gap * 2], [-gap * 2.6 - boxW, -gap * 2 - boxH],
    ];
    const clamp = (r: Rect): Rect => ({
      x: Math.min(Math.max(r.x, 4), width - r.w - 4),
      y: Math.min(Math.max(r.y, 4), height - r.h - 4),
      w: r.w,
      h: r.h,
    });
    // Best spot: clear of the legend and other labels, then covering as little of the part as possible.
    const covered = (r: Rect) => {
      let count = 0;
      const pts = input.partPoints;
      for (let k = 0; k < pts.length; k += 2) {
        if (pts[k] >= r.x && pts[k] <= r.x + r.w && pts[k + 1] >= r.y && pts[k + 1] <= r.y + r.h) count += 1;
      }
      return count;
    };
    let box = clamp({ x: px + candidates[0][0], y: py + candidates[0][1], w: boxW, h: boxH });
    let bestScore = Infinity;
    candidates.forEach(([dx, dy], order) => {
      const r = clamp({ x: px + dx, y: py + dy, w: boxW, h: boxH });
      const score = (placed.some((p) => overlaps(p, r)) ? 1e6 : 0) + covered(r) * 10 + order;
      if (score < bestScore) {
        bestScore = score;
        box = r;
      }
    });
    placed.push(box);
    // Leader from the marker to the nearest edge of the box.
    const lx = Math.min(Math.max(px, box.x), box.x + box.w);
    const ly = Math.min(Math.max(py, box.y), box.y + box.h);
    ctx.strokeStyle = strong ? theme.accent : (callout.rank === 2 ? theme.muted : theme.text);
    ctx.lineWidth = strong ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(lx, ly);
    ctx.stroke();
    ctx.fillStyle = theme.panel;
    ctx.strokeStyle = strong ? theme.accent : theme.panelBorder;
    ctx.lineWidth = strong ? 1.5 : 1;
    ctx.beginPath();
    ctx.rect(box.x + 0.5, box.y + 0.5, box.w, box.h);
    ctx.fill();
    ctx.stroke();
    rows.forEach((row, i) => {
      ctx.font = row.font;
      ctx.fillStyle = row.color;
      ctx.fillText(row.text, box.x + 8, box.y + 5 + lineH * (i + 0.5));
    });
  }

  // Axis triad, bottom-left.
  const ox = 40;
  const oy = height - 40;
  ctx.lineWidth = 2;
  ctx.font = `600 11px ${theme.font}`;
  for (const axis of input.triad) {
    ctx.strokeStyle = axis.color;
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.lineTo(ox + axis.dx * 24, oy + axis.dy * 24);
    ctx.stroke();
    ctx.fillStyle = axis.color;
    ctx.fillText(axis.label, ox + axis.dx * 32 - 3, oy + axis.dy * 32);
  }

  // Caption, bottom-right.
  ctx.font = `11px ${theme.font}`;
  ctx.fillStyle = theme.text;
  ctx.textAlign = 'right';
  ctx.fillText(caption, width - 12, height - 30);
  ctx.fillStyle = theme.muted;
  ctx.fillText(`Max displacement ${formatDisplacement(input.maxDisplacement)} in`, width - 12, height - 14);
  ctx.textAlign = 'left';
}

/** Drops a label's own lead-in when the headline already says it ("Stress used for margins: ..."). */
function withoutLeadIn(label: string | undefined, leadIn: string): string | undefined {
  if (!label) return label;
  const re = new RegExp(`^${leadIn}\\s*:\\s*`, 'i');
  const rest = label.replace(re, '');
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : undefined;
}

function buildCallouts(field: FeaField, summary: FeaFieldSummary, mode: ContourMode): Callout[] {
  if (mode === 'displacement') {
    const i = summary.maxDisplacementNode;
    const xyz = field.nodes[i];
    return [{
      rank: 0,
      node: i,
      xyz,
      lines: [`Max displacement ${formatDisplacement(summary.maxDisplacement)} in`, `at ${formatLocation(xyz)}`],
    }];
  }
  const out: Callout[] = [];
  const nodeOf = (p: FeaFieldPoint) =>
    typeof p.node === 'number' && p.node >= 0 && p.node < field.nodes.length ? p.node : nearestNode(field, p.xyz);
  const governing = field.governing;
  const peak = field.peak;
  const overall = field.peak_overall;
  if (governing) {
    out.push({
      rank: 0,
      node: nodeOf(governing),
      xyz: governing.xyz,
      lines: [`Stress used for margins: ${formatStress(governing.von_mises_psi)} psi`, `at ${formatLocation(governing.xyz)}`],
      note: withoutLeadIn(governing.label, 'Stress used for margins'),
    });
  }
  if (peak) {
    out.push({
      rank: governing ? 1 : 0,
      node: nodeOf(peak),
      xyz: peak.xyz,
      lines: [`${governing ? 'Peak' : 'Peak von Mises'} ${formatStress(peak.von_mises_psi)} psi`, `at ${formatLocation(peak.xyz)}`],
      note: peak.label,
    });
  }
  if (overall && (!peak || overall.node !== peak.node)) {
    out.push({
      rank: peak || governing ? 2 : 0,
      node: nodeOf(overall),
      xyz: overall.xyz,
      lines: [`${formatStress(overall.von_mises_psi)} psi: ${overall.label ?? 'peak overall'}`],
    });
  }
  if (out.length === 0) {
    const i = summary.vonMisesMaxNode;
    out.push({
      rank: 0,
      node: i,
      xyz: field.nodes[i],
      lines: [`Peak von Mises ${formatStress(summary.vonMisesMax)} psi`, `at ${formatLocation(field.nodes[i])}`],
    });
  }
  return out;
}

function makeContourTexture(): THREE.DataTexture {
  const n = CONTOUR_BANDS.length;
  const data = new Uint8Array(n * 4);
  CONTOUR_BANDS.forEach(([r, g, b], i) => data.set([r, g, b, 255], i * 4));
  const tex = new THREE.DataTexture(data, n, 1, THREE.RGBAFormat);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeHatchTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = 'rgba(150, 150, 160, 0.35)';
    ctx.fillRect(0, 0, 64, 64);
    ctx.strokeStyle = 'rgba(40, 40, 48, 0.9)';
    ctx.lineWidth = 4;
    for (let k = -64; k <= 128; k += 16) {
      ctx.beginPath();
      ctx.moveTo(k, 64);
      ctx.lineTo(k + 64, 0);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface SceneApi {
  setView(view: ViewState): void;
  resetView(): void;
  snapshot(): void;
  dispose(): void;
}

function createScene(
  host: HTMLDivElement,
  overlay: HTMLCanvasElement,
  field: FeaField,
  onSnapshot: (url: string) => void,
  onContextLost: () => void,
): SceneApi {
  const summary = summarizeFeaField(field);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.className = 'fea-viewer__gl';
  host.insertBefore(renderer.domElement, overlay);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV_DEG, 1, summary.diagonal / 1000, summary.diagonal * 100);
  // Put the main deflection direction vertical on screen (z if the part only stretches along its length).
  const extents = [0, 1, 2].map((k) => summary.max[k] - summary.min[k]);
  const lengthAxis = extents.indexOf(Math.max(...extents));
  const upAxis = summary.maxDisplacement > 0 && summary.dominantDisplacementAxis !== lengthAxis
    ? summary.dominantDisplacementAxis
    : (lengthAxis === 2 ? 1 : 2);
  const up = new THREE.Vector3().setComponent(upAxis, 1);
  camera.up.copy(up);
  scene.add(camera);
  scene.add(new THREE.AmbientLight(0xffffff, 0.72));
  const headlight = new THREE.DirectionalLight(0xffffff, 0.45);
  headlight.position.set(0.3, 0.6, 1);
  camera.add(headlight);

  const center = new THREE.Vector3(...summary.center);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(center);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;

  // Geometry: one position buffer rewritten per view; uv.x carries the normalized contour value.
  const nodeCount = field.nodes.length;
  const index: number[] = [];
  field.triangles.forEach(([a, b, c]) => {
    if (a < nodeCount && b < nodeCount && c < nodeCount) index.push(a, b, c);
  });
  const undeformed = new Float32Array(nodeCount * 3);
  field.nodes.forEach((p, i) => undeformed.set(p, i * 3));

  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(index);
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(undeformed), 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(nodeCount * 2), 2));
  const contourTexture = makeContourTexture();
  const surfaceMaterial = new THREE.MeshLambertMaterial({
    map: contourTexture,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  const surface = new THREE.Mesh(geometry, surfaceMaterial);
  scene.add(surface);

  const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x111111, transparent: true, opacity: 0.55 });
  let edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), edgeMaterial);
  scene.add(edges);

  const ghostGeometry = new THREE.BufferGeometry();
  ghostGeometry.setIndex(index);
  ghostGeometry.setAttribute('position', new THREE.BufferAttribute(undeformed, 3));
  const ghostSurfaceMaterial = new THREE.MeshBasicMaterial({
    color: 0x9aa3b5, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide,
  });
  const ghostEdgeMaterial = new THREE.LineBasicMaterial({ color: 0xc8cfdc, transparent: true, opacity: 0.75 });
  const ghostEdgeGeometry = new THREE.EdgesGeometry(ghostGeometry, 30);
  const ghost = new THREE.Group();
  ghost.add(new THREE.Mesh(ghostGeometry, ghostSurfaceMaterial));
  ghost.add(new THREE.LineSegments(ghostEdgeGeometry, ghostEdgeMaterial));
  scene.add(ghost);

  // Supports: a hatched plane on each fixed face.
  const hatch = makeHatchTexture();
  const supportMaterial = new THREE.MeshBasicMaterial({
    map: hatch, transparent: true, side: THREE.DoubleSide, depthWrite: false,
  });
  const supportGeometries: THREE.PlaneGeometry[] = [];
  for (const support of field.supports ?? []) {
    const axis = { x: 0, y: 1, z: 2 }[support.axis];
    if (axis === undefined || !Number.isFinite(support.position)) continue;
    const [a, b] = [0, 1, 2].filter((k) => k !== axis);
    const sa = (summary.max[a] - summary.min[a]) * 1.6 || summary.diagonal * 0.2;
    const sb = (summary.max[b] - summary.min[b]) * 1.6 || summary.diagonal * 0.2;
    const plane = new THREE.PlaneGeometry(sa, sb);
    supportGeometries.push(plane);
    hatch.repeat.set(Math.max(1, sa / (summary.diagonal * 0.04)), Math.max(1, sb / (summary.diagonal * 0.04)));
    const mesh = new THREE.Mesh(plane, supportMaterial);
    if (axis === 0) mesh.rotation.y = Math.PI / 2;
    if (axis === 1) mesh.rotation.x = Math.PI / 2;
    const pos = [...summary.center];
    pos[axis] = support.position + (support.side === 'max' ? 1 : -1) * summary.diagonal * 0.002;
    mesh.position.set(pos[0], pos[1], pos[2]);
    scene.add(mesh);
  }

  // Hotspot markers (3D); their labels live in the overlay.
  const markerGeometry = new THREE.SphereGeometry(summary.diagonal * 0.009, 16, 12);
  const markerMaterials = [0xffffff, 0xe6e6e6, 0x8b8b9e].map((color) => new THREE.MeshBasicMaterial({ color }));
  let markers: THREE.Mesh[] = [];

  let view: ViewState = { mode: 'von_mises', deformed: summary.deformationScale > 0 };
  let callouts: Callout[] = [];
  let range = { min: 0, max: 1, capped: false };
  let width = 1;
  let height = 1;
  let disposed = false;
  let snapshotTimer: number | undefined;

  const scaleNow = () => (view.deformed ? summary.deformationScale : 0);
  const deformedPoint = (node: number, xyz: ArrayLike<number>): THREE.Vector3 => {
    const u = field.displacement_in[node] ?? [0, 0, 0];
    const s = scaleNow();
    return new THREE.Vector3(xyz[0] + s * u[0], xyz[1] + s * u[1], xyz[2] + s * u[2]);
  };

  function applyView(): void {
    const s = scaleNow();
    const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    for (let i = 0; i < nodeCount; i += 1) {
      const u = field.displacement_in[i];
      arr[i * 3] = undeformed[i * 3] + s * u[0];
      arr[i * 3 + 1] = undeformed[i * 3 + 1] + s * u[1];
      arr[i * 3 + 2] = undeformed[i * 3 + 2] + s * u[2];
    }
    pos.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const contour = contourValues(field, summary, view.mode);
    range = { min: contour.min, max: contour.max, capped: contour.capped };
    const span = contour.max - contour.min || 1;
    const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
    const uvArr = uv.array as Float32Array;
    for (let i = 0; i < nodeCount; i += 1) {
      const t = (contour.values[i] - contour.min) / span;
      uvArr[i * 2] = Math.min(0.9995, Math.max(0.0005, t));
      uvArr[i * 2 + 1] = 0.5;
    }
    uv.needsUpdate = true;

    scene.remove(edges);
    edges.geometry.dispose();
    edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), edgeMaterial);
    scene.add(edges);
    ghost.visible = s > 0;

    markers.forEach((m) => scene.remove(m));
    callouts = buildCallouts(field, summary, view.mode);
    markers = callouts.map((c) => {
      const m = new THREE.Mesh(markerGeometry, markerMaterials[c.rank]);
      m.position.copy(deformedPoint(c.node, c.xyz));
      scene.add(m);
      return m;
    });
  }

  function fitCamera(): void {
    const rest = [0, 1, 2].filter((k) => k !== upAxis);
    const [longAxis, depthAxis] = extents[rest[0]] >= extents[rest[1]] ? [rest[0], rest[1]] : [rest[1], rest[0]];
    const offset = new THREE.Vector3();
    offset.setComponent(longAxis, 0.45);
    offset.setComponent(depthAxis, -1);
    offset.setComponent(upAxis, 0.42);
    offset.normalize();
    // Start from the bounding sphere, then tighten so the box (deformed and undeformed) fills the plot area.
    geometry.computeBoundingBox();
    const box = new THREE.Box3(new THREE.Vector3(...summary.min), new THREE.Vector3(...summary.max));
    if (geometry.boundingBox) box.union(geometry.boundingBox);
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(
      i & 1 ? box.max.x : box.min.x,
      i & 2 ? box.max.y : box.min.y,
      i & 4 ? box.max.z : box.min.z,
    ));
    const fitCenter = box.getCenter(new THREE.Vector3());
    let dist = (box.getSize(new THREE.Vector3()).length() / 2) / Math.sin(THREE.MathUtils.degToRad(FOV_DEG) / 2);
    const availX = ((width - LEGEND_WIDTH) / width) * 1.7;
    const availY = 1.3;
    for (let iter = 0; iter < 5; iter += 1) {
      camera.position.copy(fitCenter).addScaledVector(offset, dist);
      camera.lookAt(fitCenter);
      camera.updateMatrixWorld();
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
      for (const c of corners) {
        const p = c.clone().project(camera);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
      const k = Math.max((maxX - minX) / availX, (maxY - minY) / availY);
      if (!Number.isFinite(k) || k <= 0) break;
      dist *= k;
    }
    controls.target.copy(fitCenter);
    camera.position.copy(fitCenter).addScaledVector(offset, dist);
    camera.lookAt(fitCenter);
    controls.update();
  }

  const PART_SAMPLES = 1500;
  function projectPart(): Float32Array {
    const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
    const step = Math.max(1, Math.floor(nodeCount / PART_SAMPLES));
    const out = new Float32Array(Math.ceil(nodeCount / step) * 2);
    const v = new THREE.Vector3();
    let j = 0;
    for (let i = 0; i < nodeCount; i += step) {
      v.fromBufferAttribute(pos, i).project(camera);
      out[j] = ((v.x + 1) / 2) * width;
      out[j + 1] = ((1 - v.y) / 2) * height;
      j += 2;
    }
    return out;
  }

  function overlayInput(theme: OverlayTheme): OverlayInput {
    const project = (v: THREE.Vector3): [number, number] | null => {
      const p = v.clone().project(camera);
      if (p.z > 1 || p.z < -1) return null;
      return [((p.x + 1) / 2) * width, ((1 - p.y) / 2) * height];
    };
    const triadColors = ['#e5484d', '#30a46c', '#3e63dd'];
    const triad = ['X', 'Y', 'Z'].map((label, k) => {
      const dir = new THREE.Vector3().setComponent(k, 1).transformDirection(camera.matrixWorldInverse);
      return { label, color: triadColors[k], dx: dir.x, dy: -dir.y, depth: dir.z };
    }).sort((a, b) => a.depth - b.depth);
    return {
      width,
      height,
      theme,
      view,
      range,
      scale: summary.deformationScale,
      maxDisplacement: summary.maxDisplacement,
      callouts: callouts.map((c) => ({ ...c, screen: project(deformedPoint(c.node, c.xyz)) })),
      triad,
      partPoints: projectPart(),
    };
  }

  function render(): void {
    if (disposed) return;
    renderer.render(scene, camera);
    const dpr = window.devicePixelRatio || 1;
    if (overlay.width !== Math.round(width * dpr) || overlay.height !== Math.round(height * dpr)) {
      overlay.width = Math.round(width * dpr);
      overlay.height = Math.round(height * dpr);
    }
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    drawOverlay(ctx, overlayInput(screenTheme(host)));
  }

  /** Renders the view off screen at print resolution on white, adds the overlay and hands back a PNG data URL. */
  function snapshot(): void {
    if (disposed || width < 2 || renderer.getContext().isContextLost()) return;
    const ratio = Math.max(SNAPSHOT_PIXEL_RATIO, window.devicePixelRatio || 1);
    const w = Math.round(width * ratio);
    const h = Math.round(height * ratio);
    const target = new THREE.WebGLRenderTarget(w, h, { samples: 4, colorSpace: THREE.SRGBColorSpace });
    const pixels = new Uint8Array(w * h * 4);
    ghostEdgeMaterial.color.set(0x555b66);
    ghostSurfaceMaterial.color.set(0x7b8494);
    try {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0xffffff, 1);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
    } finally {
      renderer.setRenderTarget(null);
      renderer.setClearColor(0x000000, 0);
      ghostEdgeMaterial.color.set(0xc8cfdc);
      ghostSurfaceMaterial.color.set(0x9aa3b5);
      target.dispose();
    }
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (!ctx) return;
    // WebGL rows run bottom-up; flip them into the image.
    const image = ctx.createImageData(w, h);
    const row = w * 4;
    for (let y = 0; y < h; y += 1) {
      image.data.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    }
    ctx.putImageData(image, 0, 0);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawOverlay(ctx, overlayInput(PRINT_THEME));
    try {
      onSnapshot(out.toDataURL('image/png'));
    } catch {
      // Out of memory or a blocked canvas: print falls back to no figure.
    }
  }

  function scheduleSnapshot(): void {
    window.clearTimeout(snapshotTimer);
    snapshotTimer = window.setTimeout(snapshot, SNAPSHOT_DELAY_MS);
  }

  function resize(): boolean {
    const rect = host.getBoundingClientRect();
    // Hidden (e.g. print layout): keep the last size so the snapshot is not redrawn at zero size.
    if (rect.width < 2 || rect.height < 2) return false;
    width = Math.round(rect.width);
    height = Math.round(rect.height);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // Shift the picture right so the part centers in the space beside the scale bar.
    camera.setViewOffset(width, height, -LEGEND_WIDTH / 2, 0, width, height);
    camera.updateProjectionMatrix();
    return true;
  }

  const onChange = () => render();
  const onEnd = () => scheduleSnapshot();
  controls.addEventListener('change', onChange);
  controls.addEventListener('end', onEnd);
  const onLost = (event: Event) => {
    event.preventDefault();
    onContextLost();
  };
  renderer.domElement.addEventListener('webglcontextlost', onLost);
  const onBeforePrint = () => {
    window.clearTimeout(snapshotTimer);
    snapshot();
  };
  window.addEventListener('beforeprint', onBeforePrint);

  let fitted = false;
  const observer = new ResizeObserver(() => {
    const before = [width, height];
    if (!resize()) return;
    if (!fitted) {
      fitCamera();
      fitted = true;
    }
    render();
    if (before[0] !== width || before[1] !== height) scheduleSnapshot();
  });
  observer.observe(host);

  applyView();
  if (resize()) {
    fitCamera();
    fitted = true;
  }
  render();
  scheduleSnapshot();

  return {
    setView(next) {
      if (next.mode === view.mode && next.deformed === view.deformed) return;
      view = { ...next, deformed: next.deformed && summary.deformationScale > 0 };
      applyView();
      render();
      scheduleSnapshot();
    },
    resetView() {
      fitCamera();
      render();
      scheduleSnapshot();
    },
    snapshot,
    dispose() {
      disposed = true;
      window.clearTimeout(snapshotTimer);
      observer.disconnect();
      window.removeEventListener('beforeprint', onBeforePrint);
      renderer.domElement.removeEventListener('webglcontextlost', onLost);
      controls.removeEventListener('change', onChange);
      controls.removeEventListener('end', onEnd);
      controls.dispose();
      geometry.dispose();
      edges.geometry.dispose();
      ghostGeometry.dispose();
      ghostEdgeGeometry.dispose();
      markerGeometry.dispose();
      supportGeometries.forEach((g) => g.dispose());
      [surfaceMaterial, edgeMaterial, ghostSurfaceMaterial, ghostEdgeMaterial, supportMaterial, ...markerMaterials]
        .forEach((m) => m.dispose());
      contourTexture.dispose();
      hatch.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

export default function FeaFieldViewer({ field }: { field: FeaField }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const apiRef = useRef<SceneApi | null>(null);
  const [mode, setMode] = useState<ContourMode>('von_mises');
  const [deformed, setDeformed] = useState(true);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const canDeform = (field.max_displacement_in ?? 1) > 0;

  useEffect(() => {
    const host = hostRef.current;
    const overlay = overlayRef.current;
    if (!host || !overlay) return undefined;
    setFailure(null);
    try {
      apiRef.current = createScene(host, overlay, field, setSnapshotUrl, () => {
        setFailure('The 3D view lost its graphics context. The last picture of it is shown instead.');
      });
    } catch {
      setFailure('This browser could not start the 3D view (WebGL is off or unavailable).');
      apiRef.current = null;
    }
    return () => {
      apiRef.current?.dispose();
      apiRef.current = null;
    };
  }, [field]);

  useEffect(() => {
    apiRef.current?.setView({ mode, deformed });
  }, [mode, deformed, field]);

  return (
    <figure className="fea-viewer">
      <div className="fea-viewer__toolbar" role="toolbar" aria-label="FEA plot options">
        <div className="fea-viewer__segmented" role="group" aria-label="Contour">
          <button
            type="button"
            className={mode === 'von_mises' ? 'is-active' : ''}
            aria-pressed={mode === 'von_mises'}
            onClick={() => setMode('von_mises')}
          >
            Von Mises
          </button>
          <button
            type="button"
            className={mode === 'displacement' ? 'is-active' : ''}
            aria-pressed={mode === 'displacement'}
            onClick={() => setMode('displacement')}
          >
            Displacement
          </button>
        </div>
        <label className="fea-viewer__toggle">
          <input
            type="checkbox"
            checked={deformed && canDeform}
            disabled={!canDeform}
            onChange={(e) => setDeformed(e.target.checked)}
          />
          Deformed shape
        </label>
        <button type="button" className="fea-viewer__reset" onClick={() => apiRef.current?.resetView()}>
          Reset view
        </button>
        <span className="fea-viewer__hint">Drag to orbit, right-drag to pan, scroll to zoom</span>
      </div>
      <div className={`fea-viewer__live${failure ? ' is-failed' : ''}`} ref={hostRef}>
        <canvas className="fea-viewer__overlay" ref={overlayRef} aria-hidden="true" />
        {failure && (
          <div className="fea-viewer__failure">
            {snapshotUrl && <img src={snapshotUrl} alt="FEA result plot" />}
            <p>{failure}</p>
          </div>
        )}
      </div>
      {snapshotUrl && (
        <img
          className="fea-viewer__print"
          src={snapshotUrl}
          alt={mode === 'displacement' ? 'FEA displacement magnitude contour' : 'FEA von Mises stress contour'}
        />
      )}
    </figure>
  );
}
