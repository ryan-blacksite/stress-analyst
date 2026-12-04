/**
 * Purpose: the numbers behind the 3D FEA view: bounds, displacement magnitudes, the deformation scale, the contour
 *   color map and how values and locations are written on the plot.
 * Owns: summarizeFeaField(), contourValues(), CONTOUR_BANDS, niceDeformationScale() and the format* helpers.
 * Notes: no three.js here, so the math stays cheap to import and easy to check. Lengths are inches, stress psi.
 */
import type { FeaField } from '../types';

export type ContourMode = 'von_mises' | 'displacement';

/** Abaqus-style 12-band rainbow, blue (low) to red (high), as 0-255 RGB. */
export const CONTOUR_BANDS: Array<[number, number, number]> = [
  [0, 0, 255],
  [0, 93, 255],
  [0, 185, 255],
  [0, 255, 232],
  [0, 255, 139],
  [0, 255, 46],
  [46, 255, 0],
  [139, 255, 0],
  [232, 255, 0],
  [255, 185, 0],
  [255, 93, 0],
  [255, 0, 0],
];

/** The deformed shape is scaled so its largest displacement is about this share of the part's bounding-box diagonal. */
export const TARGET_DEFORMATION_SHARE = 0.08;

export interface FeaFieldSummary {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  diagonal: number;
  displacementMagnitude: Float64Array;
  maxDisplacement: number;
  maxDisplacementNode: number;
  vonMisesMin: number;
  vonMisesMax: number;
  vonMisesMaxNode: number;
  /** 0 when the part does not move. */
  deformationScale: number;
  /** Axis (0 x, 1 y, 2 z) the largest displacement mostly points along; the view puts it on screen vertical. */
  dominantDisplacementAxis: number;
}

export function summarizeFeaField(field: FeaField): FeaFieldSummary {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const node of field.nodes) {
    for (let k = 0; k < 3; k += 1) {
      if (node[k] < min[k]) min[k] = node[k];
      if (node[k] > max[k]) max[k] = node[k];
    }
  }
  const center: [number, number, number] = [0, 1, 2].map((k) => (min[k] + max[k]) / 2) as [number, number, number];
  const diagonal = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;

  const displacementMagnitude = new Float64Array(field.nodes.length);
  let maxDisplacement = 0;
  let maxDisplacementNode = 0;
  field.displacement_in.forEach((u, i) => {
    const m = Math.hypot(u[0], u[1], u[2]);
    displacementMagnitude[i] = m;
    if (m > maxDisplacement) {
      maxDisplacement = m;
      maxDisplacementNode = i;
    }
  });

  let vonMisesMin = Infinity;
  let vonMisesMax = -Infinity;
  let vonMisesMaxNode = 0;
  field.von_mises_psi.forEach((v, i) => {
    if (v < vonMisesMin) vonMisesMin = v;
    if (v > vonMisesMax) {
      vonMisesMax = v;
      vonMisesMaxNode = i;
    }
  });

  const peakU = field.displacement_in[maxDisplacementNode] ?? [0, 0, 0];
  const absU = peakU.map(Math.abs);
  const dominantDisplacementAxis = absU.indexOf(Math.max(...absU));

  return {
    min,
    max,
    center,
    diagonal,
    displacementMagnitude,
    maxDisplacement,
    maxDisplacementNode,
    vonMisesMin,
    vonMisesMax,
    vonMisesMaxNode,
    deformationScale: niceDeformationScale(diagonal, maxDisplacement),
    dominantDisplacementAxis,
  };
}

/**
 * Scale for the deformed shape: the ideal (largest displacement = 8% of the diagonal) rounded to the nearest
 * 1, 2, 2.5 or 5 x 10^n so the label reads cleanly. Never below 1: a part that already moves that much is shown true size.
 */
export function niceDeformationScale(diagonal: number, maxDisplacement: number): number {
  if (!(maxDisplacement > 0) || !(diagonal > 0)) return 0;
  const raw = (TARGET_DEFORMATION_SHARE * diagonal) / maxDisplacement;
  if (raw <= 1) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const base = 10 ** exponent;
  const mantissa = raw / base;
  const nearest = [1, 2, 2.5, 5, 10].reduce((best, m) =>
    Math.abs(Math.log(m / mantissa)) < Math.abs(Math.log(best / mantissa)) ? m : best);
  return nearest * base;
}

/**
 * Values and color range for a contour. For von Mises the top of the scale is capped at the larger of the governing
 * stress and the peak outside the support zone, so a singular corner at a fixed support does not wash the plot out;
 * `capped` is then true and the scale bar shows the top band as "at or above".
 */
export function contourValues(field: FeaField, summary: FeaFieldSummary, mode: ContourMode): {
  values: ArrayLike<number>;
  min: number;
  max: number;
  capped: boolean;
} {
  if (mode === 'displacement') {
    return { values: summary.displacementMagnitude, min: 0, max: summary.maxDisplacement, capped: false };
  }
  const meaningful = [field.governing?.von_mises_psi, field.peak?.von_mises_psi]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const cap = meaningful.length ? Math.max(...meaningful) : Infinity;
  const capped = cap > summary.vonMisesMin && summary.vonMisesMax > cap * 1.005;
  return {
    values: field.von_mises_psi,
    min: summary.vonMisesMin,
    max: capped ? cap : summary.vonMisesMax,
    capped,
  };
}

/** Index of the node nearest a point; used to move a marker that sits between nodes with the deformed shape. */
export function nearestNode(field: FeaField, xyz: ArrayLike<number>): number {
  let best = 0;
  let bestD = Infinity;
  field.nodes.forEach((n, i) => {
    const d = (n[0] - xyz[0]) ** 2 + (n[1] - xyz[1]) ** 2 + (n[2] - xyz[2]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

export function formatScale(scale: number): string {
  if (scale >= 1) return Number(scale.toPrecision(3)).toLocaleString('en-US');
  return String(Number(scale.toPrecision(2)));
}

export function formatStress(psi: number, range = Math.abs(psi)): string {
  if (!Number.isFinite(psi)) return '-';
  if (Math.abs(psi) >= 1e6) return psi.toExponential(2);
  if (range < 100) return psi.toLocaleString('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  return Math.round(psi).toLocaleString('en-US');
}

export function formatDisplacement(inches: number): string {
  if (!Number.isFinite(inches)) return '-';
  if (inches === 0) return '0';
  if (Math.abs(inches) < 1e-3 || Math.abs(inches) >= 1e4) return inches.toExponential(2);
  return String(Number(inches.toPrecision(3)));
}

export function formatContourValue(mode: ContourMode, value: number, range: number): string {
  return mode === 'displacement' ? formatDisplacement(value) : formatStress(value, range);
}

export function formatLength(inches: number): string {
  if (Math.abs(inches) < 0.005) return '0.00';
  if (Math.abs(inches) < 0.1) return inches.toFixed(3);
  return inches.toFixed(2);
}

export function formatLocation(xyz: ArrayLike<number>): string {
  return `x ${formatLength(xyz[0])}, y ${formatLength(xyz[1])}, z ${formatLength(xyz[2])} in`;
}
