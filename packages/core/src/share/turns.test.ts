import { afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { TurnStore, markerPath } from './turns.js';

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-'));
  dirs.push(dir);
  const db = new Database(':memory:');
  initSchema(db);
  return { db, dir: path.join(dir, 'share-gate') };
}
const turn = { shareId: 's1', nonce: 'abcdef0123456789abcdef01', name: 'Ana', tools: ['Read'], cwd: '/p' };

describe('TurnStore (review item 1: fail closed)', () => {
  test('begin writes the row and a 0600 marker in a 0700 folder; end removes both', () => {
    const { db, dir } = setup();
    const t = new TurnStore(db, dir);
    t.begin('t1', turn, 'pending');
    const file = markerPath(dir, 't1');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(t.get('t1')).toMatchObject({ phase: 'pending', name: 'Ana', tools: ['Read'] });
    t.setPhase('t1', 'open');
    expect(new TurnStore(db, dir).get('t1')?.phase).toBe('open');
    t.end('t1');
    expect(fs.existsSync(file)).toBe(false);
    expect(t.get('t1')).toBeNull();
  });
  test('a daemon restart during a turn keeps it closed, and its marker is there', () => {
    const { db, dir } = setup();
    new TurnStore(db, dir).begin('t1', turn, 'open');
    fs.rmSync(markerPath(dir, 't1'));
    const t2 = new TurnStore(db, dir);
    expect(t2.closeAllOnBoot()).toEqual(['t1']);
    expect(t2.get('t1')?.phase).toBe('closed');
    expect(fs.existsSync(markerPath(dir, 't1'))).toBe(true);
  });
  test('a marker with no row becomes a closed turn', () => {
    const { db, dir } = setup();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(markerPath(dir, 'tX'), '{}');
    const t = new TurnStore(db, dir);
    expect(t.closeAllOnBoot()).toEqual(['tX']);
    expect(t.get('tX')?.phase).toBe('closed');
  });
  test('a terminal id that is not plain is hashed: the marker never leaves the folder', () => {
    expect(path.dirname(markerPath('/d', '../../etc/x'))).toBe('/d');
  });
});
