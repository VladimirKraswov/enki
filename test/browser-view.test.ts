import { expect, it } from "vitest";
import { browserInputTarget, browserPoint, parseFrame, samePointerFrame } from "../src/browser/view";
const valid = () => ({ browserOpen: true, busy: false, tabs: [{ index: 0, title: "<script>untrusted</script>", url: "https://example.com", active: true }], image: "/9j/", width: 1280, height: 800 });
it("accepts inert text and pixels, never HTML rendering instructions", () => {
  expect(parseFrame(valid()).tabs[0].title).toContain("<script>");
  expect(parseFrame({ browserOpen: false, busy: false, tabs: [] }).image).toBeUndefined();
});
it.each([null, {}, { ...valid(), tabs: [null] }, { ...valid(), tabs: [...valid().tabs, ...valid().tabs] },
  { ...valid(), image: 'https://evil.example/frame' }, { ...valid(), width: NaN }, { ...valid(), height: 1201 },
  { ...valid(), title: {} }, { ...valid(), cursor: { x: 1, y: 2, owner: "site" } }])("rejects malformed native frame %j", value => {
  expect(() => parseFrame(value)).toThrow();
});
it("maps the scaled viewport without accepting letterbox or out-of-image clicks", () => {
  const rect = { left: 10, top: 20, width: 640, height: 400 };
  expect(browserPoint(330, 220, rect, valid())).toEqual({ x: 640, y: 400 });
  expect(browserPoint(9, 100, rect, valid())).toBeNull();
  expect(browserPoint(650, 420, rect, valid())).toBeNull();
  expect(browserPoint(20, 30, { ...rect, width: 0 }, valid())).toBeNull();
});

it('binds clicks to the painted frame, not merely to an unchanged URL and viewport', () => {
  const seen = { ...valid(), pageId: '1', revision: 5, imageKey: 'a'.repeat(32), geometryRevision: 2, scrollRevision: 1 };
  expect(samePointerFrame(seen, { ...seen })).toBe(true);
  expect(samePointerFrame(seen, { ...seen, imageKey: 'b'.repeat(32) })).toBe(false);
  expect(samePointerFrame(seen, { ...seen, stale: true })).toBe(false);
  expect(samePointerFrame(seen, { ...seen, scrollRevision: 2 })).toBe(false);
  expect(browserInputTarget(seen, true)?.imageKey).toBe(seen.imageKey);
  expect(browserInputTarget(seen)).not.toHaveProperty('imageKey');
});

it('validates stable page identifiers used only for passive grouped previews',()=>{
 expect(parseFrame({...valid(),tabs:[{...valid().tabs[0],id:'12'}]}).tabs[0].id).toBe('12');
 expect(()=>parseFrame({...valid(),tabs:[{...valid().tabs[0],id:'../other-chat'}]})).toThrow();
 expect(()=>parseFrame({...valid(),tabs:[{...valid().tabs[0],id:'12'},{...valid().tabs[0],index:1,id:'12'}]})).toThrow();
});
