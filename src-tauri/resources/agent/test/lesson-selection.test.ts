import { expect, it } from 'vitest';
import { localLessonTexts } from '../src/policy/lesson-selection.ts';

it('ranks distinct identifiers above common words, breaking ties newest first', () => {
  const rows = ['Проверь проект', 'Диктовка', 'repo_inspect новый', 'repo_inspect старый', 'repo_inspect symbol'].map(text => ({ text }));
  expect(localLessonTexts('Проверь проект: диктовку, диктовку, repo_inspect symbol', rows))
    .toEqual(['repo_inspect symbol', 'repo_inspect новый']);
  expect(localLessonTexts('Проверь диктовку', rows)).toEqual(['Диктовка']);
  expect(localLessonTexts('Проверь проект', rows)).toEqual([]);
  expect(localLessonTexts('', rows)).toEqual([]);
});
