import { expect, it } from 'vitest';
import { cadContext, cadDimensionGate } from '../src/policy/cad.ts';

it('checks explicit dimensions before generating a solid, not during planning', () => {
  const tool = 'mesh_freecad_inspect_engineer_part';
  const input = { build: true, mm: { diameter: 30, bore: 12.5, height: 20 } };
  expect(cadDimensionGate('Ø30, отверстие 12,5 мм, высота 2 см', tool, input)).toBeUndefined();
  expect(cadDimensionGate('diameter=20 bore=12.5 height=30', tool, input)?.block).toBe(true);
  expect(cadDimensionGate('30 12,5 20°', tool, input)?.reason).toContain('height');
  expect(cadDimensionGate('', tool, input)?.block).toBe(true);
  expect(cadDimensionGate('', tool, { ...input, build: false })).toBeUndefined();
  expect(cadDimensionGate('', 'other', input)).toBeUndefined();
});

it('retrieves bounded, sourced CAD knowledge only on the exact route without copying prompts', () => {
  const prompt = 'переходник вентилятора 120 на 92 private-marker';
  expect(cadContext('local-qwen4', 'qwen4-35b-a3b', prompt)).toBe('');
  expect(cadContext('other', 'cad-engineer', prompt)).toBe('');
  const block = cadContext('local-qwen4', 'cad-engineer', prompt);
  expect(block).not.toContain('private-marker');
  const rows = JSON.parse(block.split('\n').at(-1)!);
  expect(rows[0].id).toBe('cooling/fan');
  expect(rows[0].source).toBeTruthy();
  expect(rows.length).toBeLessThanOrEqual(4);
  expect(cadContext('local-qwen4', 'cad-engineer', 'погода')).toMatch(/\[\]$/);
});
