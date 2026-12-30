import { expect, it } from 'vitest';
import { cadContext } from '../src/policy/cad.ts';

it('retrieves bounded, sourced CAD knowledge only on the exact route without copying prompts',()=>{
  const prompt='переходник вентилятора 120 на 92 private-marker';
  expect(cadContext('local-qwen4','qwen4-35b-a3b',prompt)).toBe('');
  expect(cadContext('other','cad-engineer',prompt)).toBe('');
  const block=cadContext('local-qwen4','cad-engineer',prompt);
  expect(block).not.toContain('private-marker');
  const rows=JSON.parse(block.split('\n').at(-1)!);
  expect(rows[0].id).toBe('cooling/fan');
  expect(rows[0].source).toBeTruthy();
  expect(rows.length).toBeLessThanOrEqual(4);
  expect(cadContext('local-qwen4','cad-engineer','погода')).toMatch(/\[\]$/);
});
