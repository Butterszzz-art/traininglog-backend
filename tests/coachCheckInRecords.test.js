// src/coachCheckInRecords.js: the coach's private record of each check-in.
const test = require('node:test');
const assert = require('node:assert');
const r = require('../src/coachCheckInRecords');

test('parseRecord needs a real date and some text', () => {
  assert.deepStrictEqual(r.parseRecord({ text: 'hi' }), { error: 'invalid_date' });
  assert.deepStrictEqual(r.parseRecord({ date: '2026-02-30', text: 'hi' }), { error: 'invalid_date' });
  assert.deepStrictEqual(r.parseRecord({ date: '2026-12-07', text: '  \n ' }), { error: 'empty' });
  const ok = r.parseRecord({ date: '2026-12-07', text: ' Sleep down.\r\n\n\n\nKeep kcal. ', context: { program: 'Week 2 of 4', evil: 'x', food: 5 } });
  assert.deepStrictEqual(ok.record, { date: '2026-12-07', text: 'Sleep down.\n\nKeep kcal.', context: { program: 'Week 2 of 4' } });
});

test('parseRecord partial only touches what was sent', () => {
  assert.deepStrictEqual(r.parseRecord({ text: 'Edited' }, { partial: true }).record, { text: 'Edited' });
  assert.deepStrictEqual(r.parseRecord({ date: 'nope' }, { partial: true }), { error: 'invalid_date' });
});

test('text and context are capped and context is one line', () => {
  const long = 'a'.repeat(r.MAX_TEXT + 50);
  assert.strictEqual(r.parseRecord({ date: '2026-12-07', text: long }).record.text.length, r.MAX_TEXT);
  assert.strictEqual(r.cleanContext({ nutrition: 'Recomp\n2100 kcal' }).nutrition, 'Recomp 2100 kcal');
  assert.strictEqual(r.cleanContext({ food: 'x'.repeat(500) }).food.length, 300);
});

test('records sort newest check-in first', () => {
  const list = [
    { date: '2026-11-30', createdAt: '2026-11-30T10:00:00Z' },
    { date: '2026-12-07', createdAt: '2026-12-07T09:00:00Z' },
    { date: '2026-12-07', createdAt: '2026-12-07T11:00:00Z' },
  ].sort(r.byNewest);
  assert.deepStrictEqual(list.map(x => x.createdAt), ['2026-12-07T11:00:00Z', '2026-12-07T09:00:00Z', '2026-11-30T10:00:00Z']);
});
