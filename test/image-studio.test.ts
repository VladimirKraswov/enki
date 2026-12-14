import { expect, it } from 'vitest';
import { keyPixels, geometry, rgb, sample } from '../src/images/studio';

it('keys green including near shades and swaps only selected pixels with alpha preserved',()=>{
  const pixels = new Uint8ClampedArray([0,250,0,255, 255,128,0,240, 20,30,40,255]);
  expect(keyPixels(pixels,rgb('#00ff00'),8)).toBe(1);
  expect(keyPixels(pixels,rgb(sample(pixels,4)),0,rgb('#ff0088'))).toBe(1);
  expect([...pixels]).toEqual([0,250,0,0, 255,0,136,240, 20,30,40,255]);
});

it('fits a rectangular character, pads icons and keeps all four frames inside their cells',()=>{
  expect(geometry(512,1024,2048,'fit')).toMatchObject({width:1024,height:2048});
  expect(geometry(512,1024,32,'icon')).toMatchObject({width:32,height:32,w:16,h:32,frames:[{x:8,y:0}]});
  for (const size of [16,24,32,64,128,256,512]) {
    const g=geometry(512,512,size,'bounce'); expect(g.width).toBe(size*4);
    expect(g.frames).toHaveLength(4);
    g.frames.forEach(({x,y},i)=>{expect(y).toBeGreaterThanOrEqual(0);expect(y+g.h).toBeLessThanOrEqual(size);expect(x).toBeGreaterThanOrEqual(i*size);expect(x+g.w).toBeLessThanOrEqual((i+1)*size);});
  }
  expect(()=>geometry(512,512,1024,'bounce')).toThrow();
});
// @ts-expect-error Bundled JavaScript request adapter.
import { buildJobPayload } from '../src-tauri/resources/shared/image-generation-request.mjs';

it('uses mode-specific guidance for edits without overriding explicit quality', () => {
  const health = { model: { default_quality:'fast', quality_by_mode: { 'image-edit':'balanced' } } };
  const job = (args = {}, input: unknown = { bytes: Buffer.from('fixture') }) => buildJobPayload({ health, config:{}, args:{prompt:'scarf', ...args}, input });
  expect(job().quality).toBe('balanced');
  expect(job({quality:'fast'}).quality).toBe('fast');
  expect(job({},null).quality).toBe('fast');
});
