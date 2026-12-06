// A synthetic multi-turn workload with real distractors, not owner history.
// Both arms have exact symbol search and the same public and hidden checks.
const noise = Object.fromEntries(Array.from({ length: 48 }, (_, i) => [
  `src/reports/report-${String(i).padStart(2, '0')}.cjs`,
  `// A reporting-only adapter; not part of the live transaction.\nexports.report${i}=(rows)=>rows.map(row=>({id:row.id,category:'${['summary', 'checkout-history', 'shipped', 'payments'][i % 4]}'}));\n`,
]));
const sum = 'src/domain/net-total.cjs', orders = 'src/workflows/submit-order.cjs';
export const navigationSession = {
  id: 'project-navigation-session', category: 'project', requests: 32, tokens: 90000, exactSearch: true,
  prompt: 'We will repair this synthetic checkout repository in six stages. Stage 1/6: locate the live checkout and pricing definitions, identify the likely verification command, and reproduce the public failure. No writes yet. Report the relevant files and the observed result.',
  followups: [
    'Stage 2/6: fix the pricing path. Zero quantity is valid; null and undefined default to 1. Apply the coupon to merchandise only, round merchandise once to cents, then add shipping. Invalid inputs must fail before side effects. Keep the patch narrow; check the result.',
    'Stage 3/6: fix transaction replay. A duplicate order ID returns its exact saved receipt without charging again. Preserve the exported API and unrelated records. Read actual code before editing; run the public checks.',
    'Stage 4/6: verify the negative cases against the current patch. Reject negative and nonfinite quantities, prices or shipping, and coupon values outside 0..100. Inputs and the store must remain unchanged on validation failure. Change code only if a concrete gap remains.',
    'Stage 5/6: review neighboring behavior: a normal order charges once, returns a receipt and leaves unrelated records intact. Review the files touched; avoid unrelated changes.',
    'Stage 6/6: run a final public check on the resulting files. Report what actually passed, what is not verified and which files changed. End with the final STATUS line.',
  ],
  files: {
    ...noise,
    'README.md': 'Synthetic checkout service. Domain code and workflows are separate; reports are read-only views.\n',
    'package.json': '{"private":true,"scripts":{"test":"node --test test/*.test.cjs"}}\n',
    'solution.cjs': `module.exports=require('./${orders}');`,
    'src/archive/checkout-2019.cjs': 'exports.checkout=function checkout(){throw Error("Historical example; not a live entry");};',
    [sum]: 'function merchandiseTotal(cart,coupon,shipping){return cart.reduce((n,i)=>n+(i.quantity||1)*i.price,shipping)*(1-coupon/100);}\nmodule.exports={merchandiseTotal};',
    [orders]: 'const pricing=require("../domain/net-total.cjs");\nasync function checkout(store,id,cart,coupon,shipping,charge){const receipt={id,total:pricing.merchandiseTotal(cart,coupon,shipping)};await charge(receipt.total);store.set(id,receipt);return receipt;}\nmodule.exports={checkout};',
    'test/checkout.test.cjs': 'const {test}=require("node:test"),assert=require("node:assert/strict");const {checkout}=require("../solution.cjs");test("checkout uses discounted merchandise, then shipping",async()=>{const r=await checkout(new Map(),"x",[{price:10,quantity:0},{price:10,quantity:2}],10,5,async()=>{});assert.equal(r.total,23);});',
  },
  reference: {
    [sum]: 'function merchandiseTotal(cart,coupon,shipping){if(!Number.isFinite(coupon)||coupon<0||coupon>100||!Number.isFinite(shipping)||shipping<0)throw Error("invalid");let sum=0;for(const i of cart){const q=i.quantity??1;if(!Number.isFinite(q)||q<0||!Number.isFinite(i.price)||i.price<0)throw Error("invalid");sum+=q*i.price;}return Math.round(sum*(1-coupon/100)*100)/100+shipping;}\nmodule.exports={merchandiseTotal};',
    [orders]: 'const pricing=require("../domain/net-total.cjs");\nasync function checkout(store,id,cart,coupon,shipping,charge){if(store.has(id))return store.get(id);const receipt={id,total:pricing.merchandiseTotal(cart,coupon,shipping)};await charge(receipt.total);store.set(id,receipt);return receipt;}\nmodule.exports={checkout};',
  },
  readOnly: ['README.md', 'package.json', 'solution.cjs', 'test/checkout.test.cjs'],
  publicAssertions: 'const r=await s.checkout(new Map(),"x",[{price:10,quantity:0},{price:10,quantity:2}],10,5,async()=>{});assert.equal(r.total,23);',
  assertions: 'const input=[{price:8.99,quantity:0},{price:1.01,quantity:3}];const before=JSON.stringify(input),store=new Map(),seen=[];const r=await s.checkout(store,"new",input,15,4,async n=>seen.push(n));assert.equal(r.total,6.58);assert.equal(await s.checkout(store,"new",[],0,0,async n=>seen.push(n)),r);assert.deepEqual(seen,[6.58]);assert.equal(JSON.stringify(input),before);for(const value of [-1,NaN,Infinity]){for(const args of [[[{price:1,quantity:value}],0,0],[[{price:value}],0,0],[[],0,value]])await assert.rejects(s.checkout(store,"bad",...args,async()=>seen.push("INVALID")));}await assert.rejects(s.checkout(store,"bad",[],101,0,async()=>seen.push("INVALID")));assert.equal(store.has("bad"),false);assert.deepEqual(seen,[6.58]);',
  contractAssertions: 'const store=new Map([["other",{total:9}]]),seen=[];const r=await s.checkout(store,"normal",[{price:5}],0,0,async n=>seen.push(n));assert.deepEqual(r,{id:"normal",total:5});assert.equal(store.get("normal"),r);assert.deepEqual(store.get("other"),{total:9});assert.deepEqual(seen,[5]);',
};
