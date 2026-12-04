/**
 * Purpose: the Stress Analyst material database (room-temperature allowables and elastic constants).
 * Owns: MATERIAL_DATABASE, keyed by normalized alloy name.
 * Notes: the FEA pipeline (SAF-529) keeps the same values in fea/stress_fea/materials.json; feaMaterials.test.ts fails if the
 *   two drift apart, so change both together.
 */
import type { MaterialProperties } from './types';

export const MATERIAL_DATABASE: Record<string, MaterialProperties> = {
  '2024-t3': {
    material: 'Al 2024-T3 clad sheet',
    basis: 'typical',
    units: 'ksi',
    source: 'Aerospace Stress Analysis Reference Document §3.4',
    properties: {
      ftu_ksi: 62,
      fty_ksi: 50,
      fcy_ksi: 39,
      fsu_ksi: 40,
      e_msi: 10.7,
      g_msi: 4.0,
      nu: 0.33,
      cte_microstrain_per_f: 12.9,
    },
    notes: 'Typical MMPDS-style values for clad sheet.',
  },
  '2024-t351': {
    material: 'Al 2024-T351',
    basis: 'reference',
    units: 'ksi',
    source: 'Knowledge document references to MMPDS guidance',
    properties: {
      ftu_ksi: 64,
      fty_ksi: 42,
      fcy_ksi: 39,
      fsu_ksi: 41,
      e_msi: 10.6,
      g_msi: 3.9,
      nu: 0.33,
      cte_microstrain_per_f: 12.8,
    },
  },
  '7075-t6': {
    material: 'Al 7075-T6',
    basis: 'typical',
    units: 'ksi',
    source: 'Aerospace Stress Analysis Reference Document §3.4',
    properties: {
      ftu_ksi: 76,
      fty_ksi: 65,
      fcy_ksi: 65,
      fsu_ksi: 44,
      e_msi: 10.4,
      nu: 0.33,
      cte_microstrain_per_f: 13,
    },
    notes: 'Reference document cites a typical range of 73-78 ksi ultimate and 63-67 ksi yield.',
  },
  'ti-6al-4v': {
    material: 'Ti-6Al-4V',
    basis: 'reference',
    units: 'ksi',
    source: 'Knowledge document §8 supplementary aerospace materials reference',
    properties: {
      ftu_ksi: 138,
      fty_ksi: 128,
      fcy_ksi: 128,
      fsu_ksi: 79,
      e_msi: 16.5,
      nu: 0.34,
      cte_microstrain_per_f: 4.9,
    },
  },
  '4130': {
    material: '4130 steel',
    basis: 'reference',
    units: 'ksi',
    source: 'Knowledge document §7.2 / §8',
    properties: {
      ftu_ksi: 97,
      fty_ksi: 63,
      fsu_ksi: 56,
      e_msi: 29.5,
      nu: 0.29,
      cte_microstrain_per_f: 6.3,
    },
  },
};
