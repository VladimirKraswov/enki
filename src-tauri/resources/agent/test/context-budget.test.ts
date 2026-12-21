import { expect, it } from "vitest";
import { modelBudget, compactionBudget, isLocalProvider, LOCAL_COMPACTION_TRIGGER_RATIO } from "../src/context-budget.ts";
import {normalizeContext} from '@earendil-works/pi-ai';
import {clampMaxTokensToContext} from '@earendil-works/pi-ai/api/simple-options';
import {fauxAssistantMessage} from '../src/sdk/testing.ts';

const QWEN = { contextWindow: 262_144, maxTokens: 16_384 };

it('raises only the measured Flash Next profile while preserving explicit policy and output headroom',()=>{
  const flash = {...QWEN,provider:'local-qwen',id:'qwen38-flash-next'};
  expect(modelBudget(flash)).toEqual({triggerTokens:209715,reserveTokens:52429,keepRecentTokens:20000});
  expect(modelBudget(flash,{triggerRatio:0.68}).triggerTokens).toBe(178257);
  expect(modelBudget(flash,{reserveTokens:100000}).triggerTokens).toBe(162144);
  expect(modelBudget(flash,{triggerRatio:0.99}).triggerTokens).toBe(241664);
  expect(modelBudget({...flash,id:'other'}).triggerTokens).toBe(178257);
  expect(modelBudget({...flash,maxTokens:32768}).triggerTokens).toBe(178257);
  expect(modelBudget({...flash,provider:'other'}).triggerTokens).toBe(241664);
});

it("keeps the cloud default: compaction only near the full window", () => {
  const b = compactionBudget(QWEN);
  expect(b.triggerTokens).toBe(262_144 - (16_384 + 4096));
  expect(b.reserveTokens).toBe(20_480);
});

it("compacts a small local model at 68% of the window instead of 92%", () => {
  const b = compactionBudget(QWEN, { triggerRatio: LOCAL_COMPACTION_TRIGGER_RATIO });
  expect(b.triggerTokens).toBe(Math.floor(262_144 * 0.68));
  expect(b.reserveTokens).toBe(262_144 - Math.floor(262_144 * 0.68));
  expect(b.keepRecentTokens).toBe(20_000);
});

it("an explicit reserve can still require an even earlier trigger", () => {
  const b = compactionBudget(QWEN, { triggerRatio: 0.68, reserveTokens: 120_000 });
  expect(b.reserveTokens).toBe(120_000);
});

it("keeps half the window for history when the answer budget would fill it", () => {
  // 4096 output + the 4096 margin equals the whole 8192 window. Reserving all of
  // it left a trigger point of one token, so every turn compacted again.
  const tiny = compactionBudget({ contextWindow: 8_192, maxTokens: 4_096 });
  expect([tiny.reserveTokens, tiny.triggerTokens]).toEqual([4_096, 4_096]);
  const tinyRatio = compactionBudget({ contextWindow: 8_192, maxTokens: 4_096 }, { triggerRatio: 0.9 });
  // A late trigger ratio cannot push the reserve past the answer cap either.
  expect([tinyRatio.reserveTokens, tinyRatio.triggerTokens]).toEqual([4_096, 4_096]);
  const early = compactionBudget({ contextWindow: 32_768, maxTokens: 8_192 }, { triggerRatio: 0.2 });
  expect([early.reserveTokens, early.triggerTokens]).toEqual([26_215, 6_553]);
  // An explicit owner reserve is still honoured as written.
  expect(compactionBudget({ contextWindow: 32_768, maxTokens: 8_192 }, { reserveTokens: 30_000 }).reserveTokens).toBe(30_000);
});

it("compacts a Codex-sized window on its own limits, not on the SDK fallback", () => {
  // provider-composer substitutes 128000/16384 when models.json omits them.
  const fallback = compactionBudget({ contextWindow: 128_000, maxTokens: 16_384 });
  expect([fallback.reserveTokens, fallback.triggerTokens]).toEqual([20_480, 107_520]);
  const declared = compactionBudget({ contextWindow: 400_000, maxTokens: 128_000 });
  expect([declared.reserveTokens, declared.triggerTokens]).toEqual([167_040, 232_960]);
});

it('preserves the SDK response ceiling for a long high-reasoning answer at the compaction trigger',()=>{
  for(const limits of [{contextWindow:400000,maxTokens:128000},{contextWindow:262144,maxTokens:65536}]){
    const b=compactionBudget(limits),message=fauxAssistantMessage('Previous answer');
    message.usage.input=b.triggerTokens;message.usage.output=0;message.usage.cacheRead=0;message.usage.cacheWrite=0;message.usage.totalTokens=b.triggerTokens;
    expect(clampMaxTokensToContext(limits as never,normalizeContext({messages:[message]}),limits.maxTokens)).toBe(limits.maxTokens);
    expect(clampMaxTokensToContext(limits as never,normalizeContext({messages:[message,{role:'user',content:'m'.repeat(12000),timestamp:message.timestamp+1}]}),limits.maxTokens)).toBe(limits.maxTokens);
  }
});

it("ignores an invalid ratio and detects only owner-configured local providers", () => {
  for (const triggerRatio of [0, 1, -0.5, Number.NaN, Number.POSITIVE_INFINITY])
    expect(compactionBudget(QWEN, { triggerRatio }).triggerTokens).toBe(241_664);
  expect(isLocalProvider("local-qwen-next")).toBe(true);
  expect(isLocalProvider("kimi-coding")).toBe(false);
  expect(isLocalProvider(undefined)).toBe(false);
});
