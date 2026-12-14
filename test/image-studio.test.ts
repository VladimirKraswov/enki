import { expect, it } from 'vitest';
import { keyPixels, geometry, rgb, sample, visibleBounds, stride } from '../src/images/studio';

it('keeps matte details, ignores almost invisible noise and bounds the leg rig',()=>{
  const data=new Uint8ClampedArray(5*6*4);
  expect(visibleBounds(data,5,6)).toBeNull();
  data[3]=1;data[(5+1)*4+3]=19;data[(4*5+2)*4+3]=255;
  expect(visibleBounds(data,5,6)).toEqual({left:1,top:1,width:2,height:4});
  for (const side of [16,24,32,48,64,96,128,256,512]) for(const layout of ['walk','jump'] as const){
    const g=geometry(400,400,side,layout);
    expect(g.width).toBe(4*side);
    g.frames.forEach(({x,y},i)=>{
      expect(stride(i,side,0)).toEqual(expect.closeTo(0));
      const d=layout==='walk'?Math.abs(stride(i,side,1)):0;
      expect(x-d).toBeGreaterThanOrEqual(i*side);expect(x+d+g.w).toBeLessThanOrEqual((i+1)*side);
      expect(y).toBeGreaterThanOrEqual(0);expect(y+g.h).toBeLessThanOrEqual(side);
    });
  }
});

it('refuses unavailable alpha and expensive HD combinations before sending a job',()=>{
 const model={max_pixels:1572864};const job=(args: object,alpha_modes:string[]=[])=>buildJobPayload({config:{},health:{model,alpha_modes},args});
 expect(()=>job({prompt:'@cutout x'})).toThrow(/удаление/);
 expect(()=>job({prompt:'@isolate'},['isolate'])).toThrow(/исходник/);
 expect(()=>job({prompt:'x',width:1536,height:1024,quality:'balanced'})).toThrow(/HD/);
 expect(job({prompt:'@cutout x',width:1536,height:1024},['cutout']).width).toBe(1536);
});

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
