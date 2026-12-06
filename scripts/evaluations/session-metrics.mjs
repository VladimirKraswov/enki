// Aggregate printed SDK events without persisting conversation text or tool arguments.
export function observeSession(stdout, plannedTurns) {
  const turns = [];
  let turn;
  for (const line of stdout.split('\n')) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'agent_start') {
      if (turn) turns.push(turn);
      turn = { settled: false, finishedAnswer: false, assistantReplies: 0, usageReplies: 0, toolCalls: 0, sdkUsage: null };
    } else if (turn && event.type === 'agent_end') {
      turn.settled = true; turns.push(turn); turn = undefined;
    } else if (turn && event.type === 'message_end' && event.message?.role === 'assistant') {
      turn.assistantReplies++;
      turn.finishedAnswer = event.message.stopReason === 'stop';
      const usage = event.message.usage;
      if (usage && [usage.input, usage.output].every(n => Number.isFinite(n) && n >= 0)) {
        turn.usageReplies++;
        turn.sdkUsage ??= { input: 0, output: 0 };
        turn.sdkUsage.input += usage.input; turn.sdkUsage.output += usage.output;
      }
    } else if (turn && event.type === 'tool_execution_start') turn.toolCalls++;
  }
  if (turn) turns.push(turn);
  const settledTurns = turns.filter(t => t.settled && t.finishedAnswer).length;
  return { plannedTurns, settledTurns, complete: plannedTurns === settledTurns && turns.length === plannedTurns, turns };
}

export function navigationPairs(trials) {
  const groups = new Map();
  for (const t of trials) {
    if (!t.session || (t.navigationMode !== 'off' && t.navigationMode !== 'tools')) continue;
    const key = JSON.stringify([t.fixture, t.fixtureRevision, t.engine, t.repeat, t.memoryMode, t.workflow]);
    if (!groups.has(key)) groups.set(key, { fixture: t.fixture, engine: t.engine, repeat: t.repeat, memoryMode: t.memoryMode, workflow: t.workflow });
    const group = groups.get(key);
    if (group[t.navigationMode]) { group.ambiguous = true; continue; }
    const u = t.providerUsage ?? {}, navigation = t.tools?.navigation;
    const measured = (count, value) => u.requests > 0 && count === u.requests && Number.isFinite(value) ? value : null;
    const firstResponses = (u.timings ?? []).map(item => item.firstResponseMs).filter(value => Number.isFinite(value)).sort((a, b) => a - b);
    const center = Math.floor(firstResponses.length / 2);
    const medianFirstResponseMs = firstResponses.length ? (firstResponses[center] + firstResponses[Math.floor((firstResponses.length - 1) / 2)]) / 2 : null;
    group[t.navigationMode] = { passed: t.passed === true, seconds: t.verifiedSeconds ?? null,
      medianFirstResponseMs: measured(firstResponses.length, medianFirstResponseMs),
      settledTurns: t.session.settledTurns, plannedTurns: t.session.plannedTurns,
      input: measured(u.responsesWithUsage, u.input), output: measured(u.responsesWithUsage, u.output),
      cachedInput: measured(u.responsesWithCacheUsage, u.cachedInput),
      mapCalls: navigation?.mapped ?? null, mapQueryCalls: navigation?.mapQueryCalls ?? null,
      mapBytes: navigation?.mapBytes ?? null, filesRead: navigation?.filesRead ?? null };
  }
  return [...groups.values()].map(p => ({ ...p, timeDeltaSeconds: !p.ambiguous && p.off?.passed && p.tools?.passed
    && p.off.seconds !== null && p.tools.seconds !== null ? p.tools.seconds - p.off.seconds : null }));
}
