import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MATERIAL_DATABASE } from './materialDatabase.ts';

interface FeaMaterial { name: string; table: Array<Record<string, number>> }

test('the FEA pipeline uses the same room-temperature material values as the hand-calc tools', () => {
  const fea = JSON.parse(readFileSync(new URL('../../fea/stress_fea/materials.json', import.meta.url), 'utf8')) as {
    materials: Record<string, FeaMaterial>;
  };
  assert.deepEqual(Object.keys(fea.materials).sort(), Object.keys(MATERIAL_DATABASE).sort());
  for (const [key, entry] of Object.entries(MATERIAL_DATABASE)) {
    const room = fea.materials[key].table.find((row) => row.temp_f === 70);
    assert.ok(room, `${key} has no 70 F row in materials.json`);
    const { temp_f: _temp, ...feaProperties } = room;
    assert.deepEqual(feaProperties, entry.properties, `${key} differs between materialDatabase.ts and materials.json`);
    assert.equal(fea.materials[key].name, entry.material);
  }
});
