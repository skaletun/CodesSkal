import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from '../src/parser.ts';

test('parses list and help commands', () => {
  assert.deepEqual(parseArgs(['list']), { command: 'list', value: '' });
  assert.deepEqual(parseArgs([]), { command: 'help', value: '' });
});

test('joins the value for add and search', () => {
  assert.deepEqual(parseArgs(['add', 'Купить', 'хлеб']), { command: 'add', value: 'Купить хлеб' });
  assert.deepEqual(parseArgs(['search', 'хлеб']), { command: 'search', value: 'хлеб' });
});

test('rejects missing values and unknown commands', () => {
  assert.throws(() => parseArgs(['add']), /requires a value/);
  assert.throws(() => parseArgs(['explode']), /Unknown command/);
});
