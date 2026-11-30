// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
const calls = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../src/capabilities/integration', () => ({ capabilityNative: calls.invoke, invalidateCapabilities: vi.fn() }));
import Settings from '../src/components/MediaHelperSettings';

const settings = { enabled: true, port: 18107, ffmpeg: '', frameMode: 'auto', frameIntervalSec: 20, maxFrames: 8, chunkSeconds: 120 };
const status = { running: true, healthy: true, endpoint: 'http://127.0.0.1:18107', ffmpeg: '9.0.2', version: '1.0.0', message: 'Помощник отвечает' };

it('shows the helper state, installs ffmpeg and saves the frame policy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls.invoke.mockImplementation(async (command: string, args: any) => {
    if (command === 'media_helper_settings') return { settings: args.settings ?? settings, status };
    if (command === 'media_helper_status') return { settings, status };
    if (command === 'media_helper_install_ffmpeg') return { found: true, version: '9.0.2', how: 'homebrew' };
    if (command === 'media_helper_start') return { settings, status };
    throw Error('unexpected ' + command);
  });
  const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(Settings)));
    const text = document.body.textContent ?? '';
    expect(text).toContain('Работает');
    expect(text).toContain('Найден: 9.0.2');
    // Frame policy is a real choice, not a hidden constant.
    const mode = document.querySelector<HTMLSelectElement>('[aria-label="Режим кадров"]')!;
    expect(Array.from(mode.options).map(option => option.value)).toEqual(['auto', 'off']);
    await act(async () => {
      mode.value = 'off';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Сохранить')!.click();
    });
    const saved = calls.invoke.mock.calls.filter(([command]) => command === 'media_helper_settings').at(-1)!;
    expect(saved[1].settings.frameMode).toBe('off');
    await act(async () => {
      Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Установить ffmpeg')!.click();
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(calls.invoke.mock.calls.some(([command]) => command === 'media_helper_install_ffmpeg')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});
