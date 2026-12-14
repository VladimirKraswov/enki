// Bounded codec for ComfyUI's non-interlaced, 8-bit RGBA output. No files or network.
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { assertPng } from './image-generation-png.mjs';

function chunk(type, data) {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
}
export function encode({width, height, data}) {
  if (width < 1 || height < 1 || width > 2048 || height > 2048 || data.length !== width*height*4) throw Error('PNG size');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8]=8; header[9]=6;
  const stride = width*4;
  const rows = Buffer.alloc((stride+1)*height);
  for (let y=0; y<height; y++) rows.set(data.subarray(y*stride,(y+1)*stride), y*(stride+1)+1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}
// A PNG colour type alone cannot establish that the background was removed.
export function matteReport(bytes) {
  try {
    const {width,height,data}=decode(bytes);
    let clear=0,subject=0,edges=0;
    for(let i=0;i<width*height;i++) {
      const a=data[i*4+3];
      if(a<16)clear++;
      if(a>=128){subject++;if(i<width||i>=width*(height-1)||i%width===0||i%width===width-1)edges++;}
    }
    return {clear,subject,edges,warning:!subject?'Нет видимого объекта':!clear?'Нет прозрачного фона':edges?'Объект касается границы кадра':null};
  } catch { return {warning:'Не удалось проверить альфа-канал'}; }
}
function paeth(a,b,c) {
  const p=a+b-c, x=Math.abs(p-a), y=Math.abs(p-b), z=Math.abs(p-c);
  return x<=y && x<=z ? a : y<=z ? b : c;
}
export function decode(bytes) {
  const {width,height}=assertPng(bytes);
  const fail=()=>{throw Error('Спрайт: нужен корректный PNG RGBA 8 бит без чересстрочной развёртки.');};
  if (bytes.readUInt32BE(8)!==13 || bytes[24]!==8 || bytes[25]!==6 || bytes[26] || bytes[27] || bytes[28]) fail();
  let pos=8, ended=false, count=0;
  const blocks=[];
  while (pos+12<=bytes.length) {
    const len=bytes.readUInt32BE(pos), end=pos+8+len, type=bytes.toString('latin1',pos+4,pos+8);
    if (++count>8192 || end+4>bytes.length || crc32(bytes.subarray(pos+4,end))!==bytes.readUInt32BE(end)) fail();
    if (type==='IDAT') blocks.push(bytes.subarray(pos+8,end));
    else if (type==='IEND') { ended=len===0 && end+4===bytes.length; break; }
    else if (pos!==8 && (type==='IHDR'||type==='acTL'||type==='tRNS')) fail();
    pos=end+4;
  }
  if (!ended || !blocks.length) fail();
  const stride=4*width, length=height*(stride+1);
  let rows;
  try { rows=inflateSync(Buffer.concat(blocks),{maxOutputLength:length}); } catch { fail(); }
  if (rows.length!==length) fail();
  const data=Buffer.alloc(width*height*4);
  for (let y=0; y<height; y++) {
    const start=y*(stride+1), filter=rows[start];
    if (filter>4) fail();
    for (let x=0;x<stride;x++) {
      const i=y*stride+x, a=x>=4?data[i-4]:0, b=y?data[i-stride]:0, c=y&&x>=4?data[i-stride-4]:0;
      data[i]=rows[start+x+1]+[0,a,b,(a+b)>>1,paeth(a,b,c)][filter];
    }
  }
  return {width,height,data};
}
