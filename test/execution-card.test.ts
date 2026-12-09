import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ExecutionCard, executionPhase } from '../src/components/ExecutionCard';

it('does not present an old running tool as live after loss of connection', () => {
  const phase = executionPhase({ status: { type: 'busy' }, activeTool: 'bash', permission: true, unconfirmed: true });
  expect(phase?.kind).toBe('unknown');
  const html = renderToStaticMarkup(createElement(ExecutionCard, { phase: phase! }, createElement('button', null, 'Проверить соединение')));
  expect(html).toContain('role="alert">Выполнение не подтверждено');
  expect(html).not.toContain('Выполняется команда');
  expect(html).toContain('Проверить соединение');
});

it('prioritizes confirmed user action over other phases', () => {
  expect(executionPhase({ status: { type: 'retry' }, question: true })?.kind).toBe('question');
  expect(executionPhase({ status: { type: 'busy' }, activeTool: 'read' })?.kind).toBe('tool');
  expect(executionPhase({ status: { type: 'idle' } })).toBeNull();
});
