import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {readOwnerModels, saveOwnerModels} from '../src/models/owner-config.ts';

let dir: string;
let file: string;
const initial = '{"providers":{}}';
const next = '{"providers":{"fixture":{"apiKey":"not-a-real-key","models":[]}}}';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enki-owner-models-')); file = path.join(dir, 'models.json'); });
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

it('atomically replaces the owner file, leaves a private backup and no-ops on identical content', () => {
  expect(readOwnerModels(file)).toBe('');
  saveOwnerModels(file, '', initial);
  expect(fs.readdirSync(dir)).toEqual(['models.json']);
  saveOwnerModels(file, initial, next);
  const files = fs.readdirSync(dir);
  expect(files).toHaveLength(2);
  const backup = files.find(name => name.startsWith('models.json.backup-'))!;
  expect(fs.readFileSync(path.join(dir, backup), 'utf8')).toBe(initial);
  expect(readOwnerModels(file)).toBe(next);
  if (process.platform !== 'win32') {
    for (const name of files) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
  }
  saveOwnerModels(file, next, next);
  expect(fs.readdirSync(dir)).toEqual(files);
});

it('preserves the saved profile on stale edits, bad JSON, invalid shape or oversized UTF-8', () => {
  saveOwnerModels(file, '', initial);
  expect(() => saveOwnerModels(file, '', next)).toThrow('изменились на диске');
  for (const invalid of ['{', 'null', '[]', '{}', '{"providers":[]}', '{"providers":{"wrong":{"models":{}}}}', JSON.stringify({providers:{}, text:'я'.repeat(540_000)})]) {
    expect(() => saveOwnerModels(file, initial, invalid)).toThrow('каталогом providers');
    expect(readOwnerModels(file)).toBe(initial);
  }
  expect(fs.readdirSync(dir)).toEqual(['models.json']);
});

it('does not read or replace a symlink into another profile', () => {
  const foreign = path.join(dir, 'foreign');
  fs.mkdirSync(foreign);
  const target = path.join(foreign, 'models.json');
  fs.writeFileSync(target, next);
  // Directory junctions work without Windows Developer Mode.
  fs.symlinkSync(foreign, file, 'junction');
  expect(() => readOwnerModels(file)).toThrow('обычным файлом');
  expect(() => saveOwnerModels(file, '', initial)).toThrow('обычным файлом');
  expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(target, 'utf8')).toBe(next);
});
