// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { typingAttributes } from '../src/input/typing';
import { DEFAULT_TYPING } from '../src/state/prefs';

const calls = vi.hoisted(() => ({ setTyping: vi.fn(), state: {} as any }));
vi.mock('../src/state/store', () => ({
  useAppSelector: (selector: any) => selector(calls.state),
  store: { setTyping: calls.setTyping },
}));
import TypingSettings from '../src/components/TypingSettings';

it('typing aids are off by default and only switch on when asked', () => {
  expect(DEFAULT_TYPING).toEqual({ autocorrect: false, autocapitalize: false, spellcheck: false });
  expect(typingAttributes(DEFAULT_TYPING)).toEqual({ autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false });
  expect(typingAttributes(undefined)).toEqual({ autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false });
  expect(typingAttributes({ autocorrect: true, autocapitalize: true, spellcheck: true }))
    .toEqual({ autoCorrect: 'on', autoCapitalize: 'sentences', spellCheck: true });
});

it('the composer actually carries the attributes', () => {
  const source = readFileSync(path.join(process.cwd(), 'src/components/Composer.tsx'), 'utf8');
  expect(source).toContain('typingAttributes(s.prefs?.typing)');
  // A plain textarea without these attributes lets macOS rewrite "root" to "Root".
  const textarea = source.slice(source.indexOf('<textarea'), source.indexOf('</textarea>') > 0 ? source.indexOf('/>', source.indexOf('<textarea')) : undefined);
  expect(textarea).toContain('typingAttributes');
});

it('the settings screen switches each aid and defaults to unchecked', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls.state = { prefs: { typing: DEFAULT_TYPING } };
  const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(TypingSettings)));
    const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes).toHaveLength(3);
    expect(boxes.every(box => box.checked === false)).toBe(true);
    await act(async () => boxes[0].click());
    expect(calls.setTyping).toHaveBeenCalledWith({ autocorrect: true });
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});
