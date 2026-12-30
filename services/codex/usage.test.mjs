import {test} from 'node:test';
import assert from 'node:assert/strict';
import {windows} from './usage.mjs';

test('weekly may be the only primary window; no identifier or other data escape',()=>{
  const primary_window={limit_window_seconds:604800,used_percent:27,reset_at:1800000000};
  const weekly={usedRatio:.27,resetAt:'2027-01-15T08:00:00.000Z'};
  assert.deepEqual(windows({email:'private',rate_limit:{primary_window}}),{usages:{limit7d:weekly}});
  const secondary_window={limit_window_seconds:18000,used_percent:0};
  assert.deepEqual(windows({rate_limit:{primary_window,secondary_window}}),{usages:{limit7d:weekly,limit5h:{usedRatio:0,resetAt:null}}});
  assert.equal(windows({rate_limit:{primary_window:{...primary_window,used_percent:null},secondary_window:{...secondary_window,limit_window_seconds:600}}}),null);
});
