import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_CHUNK_CHARS, splitForEmbedding } from './knowledgeBase.ts';

test('a section that fits stays one piece', () => {
  assert.deepEqual(splitForEmbedding('## Short\n\nbody'), ['## Short\n\nbody']);
});

test('a long section is split at paragraphs and no piece is over the limit', () => {
  const paragraph = 'https://example.org/a/very/long/reference/link '.repeat(40).trim();
  const body = Array.from({ length: 60 }, () => paragraph).join('\n\n');
  const pieces = splitForEmbedding(body);
  assert.ok(pieces.length > 1);
  for (const piece of pieces) assert.ok(piece.length <= MAX_CHUNK_CHARS, `piece of ${piece.length} chars`);
  assert.equal(pieces.join('\n\n'), body);
});

test('a single paragraph longer than the limit is cut', () => {
  const pieces = splitForEmbedding('x'.repeat(MAX_CHUNK_CHARS * 2 + 10));
  assert.deepEqual(pieces.map((piece) => piece.length), [MAX_CHUNK_CHARS, MAX_CHUNK_CHARS, 10]);
});
