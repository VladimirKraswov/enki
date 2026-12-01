// Порядок шагов и отмена прогонов — это не вкус, а свойства проверки.
// REGRESSION: `cargo clippy -D warnings` стоял до `cargo test`, и семь настоящих
// отказов Windows были невидимы, пока линтер не починили. Отдельно:
// `cancel-in-progress: true` отменял релизный прогон main новым push'ом, и
// верификация Windows переезжала с коммита на коммит.
import fs from 'node:fs';
import { expect, it } from 'vitest';

const workflow = fs.readFileSync('.github/workflows/desktop.yml', 'utf8');

function step(command: string): number {
  const at = workflow.indexOf(command);
  expect(at, `в workflow нет шага: ${command}`).toBeGreaterThan(-1);
  return at;
}

it('проверяет поведение до стиля: cargo test идёт раньше clippy', () => {
  for (const manifest of ['src-tauri/Cargo.toml', 'src-tauri/build-runner/Cargo.toml']) {
    expect(
      step(`cargo test --locked --manifest-path ${manifest}`),
      `${manifest}: тесты обязаны запускаться до clippy`,
    ).toBeLessThan(step(`cargo clippy --locked --manifest-path ${manifest}`));
  }
});

it('релизный прогон main не отменяется новым push, ветки — отменяются', () => {
  const cancel = workflow.match(/cancel-in-progress:\s*([^\n]+)/)?.[1]?.trim() ?? '';
  expect(cancel, 'отмена не должна быть безусловной на main').toContain("github.ref != 'refs/heads/main'");
});
