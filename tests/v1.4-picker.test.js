const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const NotebookPicker = require('../lib/notebook-picker.js');

describe('NotebookPicker.filterNotebooks', () => {
  const sampleNotebooks = [
    { id: 'nb-1', emoji: '💻', name: 'Тест' },
    { id: 'nb-2', emoji: '📔', name: 'Claude Course' },
    { id: 'nb-3', emoji: '🧠', name: 'AI и программирование' },
    { id: 'nb-4', emoji: '🚗', name: 'Автомобили' }
  ];

  it('returns all notebooks in original order for empty or whitespace queries', () => {
    assert.deepEqual(NotebookPicker.filterNotebooks(sampleNotebooks, ''), sampleNotebooks);
    assert.deepEqual(NotebookPicker.filterNotebooks(sampleNotebooks, '   \t\n  '), sampleNotebooks);
    assert.deepEqual(NotebookPicker.filterNotebooks(sampleNotebooks, null), sampleNotebooks);
    assert.deepEqual(NotebookPicker.filterNotebooks(sampleNotebooks, undefined), sampleNotebooks);
  });

  it('matches ASCII and Cyrillic case-insensitively', () => {
    const cyrillic = NotebookPicker.filterNotebooks(sampleNotebooks, 'тест');
    assert.deepEqual(cyrillic.map(n => n.id), ['nb-1']);

    const ascii = NotebookPicker.filterNotebooks(sampleNotebooks, 'CLAUDE');
    assert.deepEqual(ascii.map(n => n.id), ['nb-2']);
  });

  it('matches multi-word queries where all whitespace-separated tokens match', () => {
    const result = NotebookPicker.filterNotebooks(sampleNotebooks, 'ai прог');
    assert.deepEqual(result.map(n => n.id), ['nb-3']);

    const reversed = NotebookPicker.filterNotebooks(sampleNotebooks, 'прог   AI');
    assert.deepEqual(reversed.map(n => n.id), ['nb-3']);
  });

  it('matches by emoji', () => {
    const result = NotebookPicker.filterNotebooks(sampleNotebooks, '🚗');
    assert.deepEqual(result.map(n => n.id), ['nb-4']);
  });

  it('returns empty array when nothing matches', () => {
    const result = NotebookPicker.filterNotebooks(sampleNotebooks, 'несуществующий');
    assert.deepEqual(result, []);
  });

  it('does not mutate the input array', () => {
    const snapshot = sampleNotebooks.map(n => ({ ...n }));
    const filtered = NotebookPicker.filterNotebooks(sampleNotebooks, 'тест');
    assert.deepEqual(sampleNotebooks, snapshot);
    assert.notEqual(filtered, sampleNotebooks);
  });
});
