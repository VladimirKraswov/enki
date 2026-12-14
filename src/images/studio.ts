export type RGB = [number, number, number];
export function rgb(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
export function sample(data: Uint8ClampedArray, offset: number) {
  return '#' + Array.from(data.slice(offset, offset + 3), n => n.toString(16).padStart(2, '0')).join('');
}

// Work only on a fresh copy. A colour key intentionally covers enclosed gaps too.
export function keyPixels(data: Uint8ClampedArray, key: RGB, tolerance: number, replacement?: RGB) {
  const greenScreen = !replacement && key[1] - Math.max(key[0],key[2]) > 120;
  let changed = 0;
  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - key[0], dg = data[i+1] - key[1], db = data[i+2] - key[2];
    if (!data[i+3]) continue;
    // Darker green leaks around high-contrast pixel art. Match the chroma,
    // not just its brightness, but preserve exact matching at zero tolerance.
    const spill = greenScreen && tolerance > 0 && data[i+1] - Math.max(data[i],data[i+2]) > Math.max(16,115-tolerance);
    if (!spill && dr*dr + dg*dg + db*db > tolerance*tolerance) continue;
    if (replacement) {
      data[i] = replacement[0] + dr;
      data[i+1] = replacement[1] + dg;
      data[i+2] = replacement[2] + db;
    } else data[i+3] = 0;
    changed++;
  }
  return changed;
}

// Ignore only near-invisible matte noise when finding the visible bounds.
export function visibleBounds(data: Uint8ClampedArray, width: number, height: number) {
  let left = width, right = -1, top = height, bottom = -1;
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    if (data[(y*width+x)*4+3] < 16) continue;
    left=Math.min(x,left); right=Math.max(x,right); top=Math.min(y,top); bottom=y;
  }
  if (right < 0) return null;
  return {left,top,width:right-left+1,height:bottom-top+1};
}

export type Layout = 'fit' | 'icon' | 'sprite' | 'bounce' | 'jump' | 'walk';
export const isSheet = (layout: Layout) => layout === 'bounce' || layout === 'jump' || layout === 'walk';

// A two-part cutout rig. Keep the upper body untouched and shear just the legs
// in opposite directions. The shared hip row has zero displacement.
export function stride(frame: number, side: number, fraction: number) {
  return Math.round([0,1,0,-1][frame] * side * .085 * fraction);
}
export function geometry(width: number, height: number, side: number, layout: Layout) {
  if (![width,height,side].every(n => Number.isInteger(n) && n > 0 && n <= 2048) || (isSheet(layout) && side > 512)) throw Error('Недопустимый размер PNG');
  const scale = (layout === 'jump' ? .68 : isSheet(layout) ? .8 : 1) * side / Math.max(width,height);
  const w = Math.max(1,Math.round(width * scale)), h = Math.max(1,Math.round(height * scale));
  const cell = layout === 'fit' ? w : side, rows = layout === 'fit' ? h : side;
  const phases = layout === 'jump' ? [1.5,-.55,-1.5,-.55] : layout === 'walk' ? [.3,0,.6,0] : layout === 'bounce' ? [1,0,-1,0] : [0];
  return { width: cell * phases.length, height: rows, w, h,
    frames: phases.map((dy,i) => ({x: i*cell + Math.floor((cell-w)/2), y: Math.round((rows-h)/2 + dy*side*.09)})) };
}
