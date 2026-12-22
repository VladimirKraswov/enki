import {it,expect} from 'vitest';
import {projectImages,readFrame,visualLimit} from '../src/policy/visual-window.ts';
import type {SdkMessage} from '../src/sdk/adapter.ts';
const msg=(i:number,role='toolResult',toolName='browser')=>({role,toolName,toolCallId:`call-${i}`,content:[{type:'text',text:`note ${i}`},{type:'image',mimeType:'image/png',data:`image${i}`}],timestamp:i} as unknown as SdkMessage);
const images=(a:SdkMessage[])=>a.flatMap(m=>(m as any).content.filter((b:any)=>b.type==='image').map((b:any)=>b.data));
it('bounds 90 screenshots without changing source history, order, text or tool pairing',()=>{
 const a=[msg(0,'user'),...Array.from({length:90},(_,i)=>msg(i+1))],before=structuredClone(a);const out=projectImages(a,8);
 expect(images(out)).toEqual(['image0','image84','image85','image86','image87','image88','image89','image90']);expect(a).toEqual(before);expect(out[1]).toMatchObject({toolCallId:'call-1',content:[{text:'note 1'},{type:'text',text:expect.stringContaining('recall_image')}]});expect(out.at(-1)).toBe(a.at(-1));
 const ref=JSON.stringify(out[1]).match(/[a-f0-9]{32}/)![0];expect(readFrame(a,ref).data).toBe('image1');expect(()=>readFrame([msg(5)],ref)).toThrow();expect(()=>readFrame(a,'../x')).toThrow();
});
it('allows a recent recall even when older user images fill the budget',()=>{
 const a=[msg(0,'user'),msg(1,'user'),msg(2,'user'),msg(3,'toolResult','recall_image')];expect(images(projectImages(a,2))).toEqual(['image2','image3']);expect(images(projectImages(a,0))).toEqual([]);expect(projectImages(a,5)).toBe(a);
});
it('real model profiles and unknown providers have separate bounds',()=>{
 expect(visualLimit({provider:'local-glimmer',id:'muse-glimmer-1.5-30b-nvfp4',input:['image'],inputLimits:{images:{maxPerRequest:3,maxPerMessage:2}}})).toBe(2);
 expect(visualLimit({provider:'local-glimmer',id:'muse-glimmer-1.5-30b-nvfp4',input:['image']})).toBe(12);expect(visualLimit({provider:'local-qwen',id:'qwen38-flash-next',input:['image']})).toBe(8);expect(visualLimit({provider:'local-other',id:'other',input:['image']})).toBe(4);expect(visualLimit({provider:'other',id:'other',input:['text']})).toBe(0);
});
