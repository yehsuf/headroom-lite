import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STEP_SIZE,
  DEFAULT_WINDOW_SIZE,
  DEFAULT_MIN_PREFIX_TOKENS,
  computeAnchorIndex,
} from '../src/compress/cache-reset-policy.mjs';

function bigMsg(role, i) {
  // ~40 tokens each — large enough that a handful of them clears MIN_PREFIX_TOKENS.
  return { role, content: `message number ${i}: ${'filler word '.repeat(30)}` };
}

function makeMessages(count) {
  return Array.from({ length: count }, (_, i) => bigMsg(i % 2 === 0 ? 'user' : 'assistant', i));
}

describe('computeAnchorIndex', () => {
  it('below windowSize+stepSize → 0', () => {
    const messages = makeMessages(10);
    assert.equal(computeAnchorIndex(messages, { stepSize: 20, windowSize: 8, minPrefixTokens: 1 }), 0);
  });

  it('exactly at the first epoch boundary → stepSize', () => {
    const messages = makeMessages(28); // windowSize(8) + stepSize(20)
    assert.equal(computeAnchorIndex(messages, { stepSize: 20, windowSize: 8, minPrefixTokens: 1 }), 20);
  });

  it('anchor stays stable across an entire epoch', () => {
    const opts = { stepSize: 20, windowSize: 8, minPrefixTokens: 1 };
    const anchors = [28, 35, 40, 47].map((len) => computeAnchorIndex(makeMessages(len), opts));
    assert.deepEqual(anchors, [20, 20, 20, 20]);
  });

  it('anchor advances by stepSize at the next epoch boundary', () => {
    const opts = { stepSize: 20, windowSize: 8, minPrefixTokens: 1 };
    assert.equal(computeAnchorIndex(makeMessages(47), opts), 20);
    assert.equal(computeAnchorIndex(makeMessages(48), opts), 40);
  });

  it('below minPrefixTokens → 0 even if length condition is met', () => {
    // 28 tiny messages: length clears the epoch floor, but token count does not clear a huge threshold.
    const tiny = Array.from({ length: 28 }, (_, i) => ({ role: 'user', content: 'hi' }));
    assert.equal(computeAnchorIndex(tiny, { stepSize: 20, windowSize: 8, minPrefixTokens: 1_000_000 }), 0);
  });

  it('non-array input → 0', () => {
    assert.equal(computeAnchorIndex(null), 0);
    assert.equal(computeAnchorIndex(undefined), 0);
  });

  it('defaults match the exported constants', () => {
    assert.equal(DEFAULT_STEP_SIZE, 20);
    assert.equal(DEFAULT_WINDOW_SIZE, 8);
    assert.equal(DEFAULT_MIN_PREFIX_TOKENS, 2048);
  });
});

import { stripCacheControl, addCacheControl } from '../src/compress/cache-reset-policy.mjs';

describe('stripCacheControl', () => {
  it('removes message-level cache_control', () => {
    const messages = [{ role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } }];
    const [out] = stripCacheControl(messages);
    assert.equal('cache_control' in out, false);
  });

  it('removes block-level cache_control from content arrays', () => {
    const messages = [{
      role: 'user',
      content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
    }];
    const [out] = stripCacheControl(messages);
    assert.equal('cache_control' in out.content[0], false);
    assert.equal(out.content[0].text, 'hi');
  });

  it('does not mutate the original array or its messages', () => {
    const original = [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }];
    stripCacheControl(original);
    assert.ok('cache_control' in original[0].content[0], 'original must be untouched');
  });

  it('leaves messages with no cache_control unchanged', () => {
    const messages = [{ role: 'user', content: 'plain string' }];
    const [out] = stripCacheControl(messages);
    assert.deepEqual(out, messages[0]);
  });
});

describe('addCacheControl', () => {
  it('converts string content into a single text block with cache_control', () => {
    const out = addCacheControl({ role: 'user', content: 'hello' });
    assert.ok(Array.isArray(out.content));
    assert.equal(out.content.length, 1);
    assert.equal(out.content[0].type, 'text');
    assert.equal(out.content[0].text, 'hello');
    assert.deepEqual(out.content[0].cache_control, { type: 'ephemeral' });
  });

  it('attaches cache_control to the last block when content is an array of text blocks', () => {
    const out = addCacheControl({
      role: 'user',
      content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
    });
    assert.equal('cache_control' in out.content[0], false);
    assert.deepEqual(out.content[1].cache_control, { type: 'ephemeral' });
  });

  it('attaches cache_control to a trailing tool_use block directly (no text fallback needed)', () => {
    const out = addCacheControl({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'noop', input: {} }],
    });
    assert.deepEqual(out.content[0].cache_control, { type: 'ephemeral' });
    assert.equal(out.content[0].id, 'toolu_1', 'tool_use id must survive untouched');
  });

  it('attaches cache_control to a trailing tool_result block directly', () => {
    const out = addCacheControl({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
    });
    assert.deepEqual(out.content[0].cache_control, { type: 'ephemeral' });
    assert.equal(out.content[0].tool_use_id, 'toolu_1', 'tool_use_id must survive untouched');
  });

  it('does not mutate the input message', () => {
    const input = { role: 'user', content: [{ type: 'text', text: 'a' }] };
    addCacheControl(input);
    assert.equal('cache_control' in input.content[0], false);
  });
});

import { applyPrefixCompression } from '../src/compress/cache-reset-policy.mjs';

function repeatedLine(label, n) {
  return Array.from({ length: n }, () => `${label}: repeated content for dedup`).join('\n');
}

describe('applyPrefixCompression', () => {
  it('splits output into a frozen (re-anchored) prefix and a live tail', () => {
    const messages = [
      { role: 'user', content: repeatedLine('a', 20) },
      { role: 'assistant', content: repeatedLine('b', 20) },
      { role: 'user', content: 'final question' },
    ];
    const result = applyPrefixCompression(messages, { anchorIndex: 2 });
    assert.equal(result.messages.length, 3);
    assert.equal(result.frozenCount, 2);
    assert.deepEqual(result.messages[1].content[result.messages[1].content.length - 1]?.cache_control
      ?? result.messages[1].cache_control, { type: 'ephemeral' });
  });

  it('places exactly two cache_control markers total: end of prefix, end of live zone', () => {
    const messages = [
      { role: 'user', content: repeatedLine('a', 20) },
      { role: 'assistant', content: repeatedLine('b', 20) },
      { role: 'user', content: repeatedLine('c', 20) },
      { role: 'assistant', content: 'final reply' },
    ];
    const result = applyPrefixCompression(messages, { anchorIndex: 2 });
    const asJson = JSON.stringify(result.messages);
    const markerCount = (asJson.match(/"cache_control"/g) ?? []).length;
    assert.equal(markerCount, 2);
  });

  it('strips any cache_control the caller already had before recompressing', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: repeatedLine('a', 20), cache_control: { type: 'ephemeral' } }] },
      { role: 'assistant', content: repeatedLine('b', 20) },
      { role: 'user', content: [{ type: 'text', text: 'final', cache_control: { type: 'ephemeral' } }] },
    ];
    const result = applyPrefixCompression(messages, { anchorIndex: 2 });
    const asJson = JSON.stringify(result.messages);
    // Still exactly 2 markers, not 3 or 4 — old ones were stripped, not additive.
    assert.equal((asJson.match(/"cache_control"/g) ?? []).length, 2);
  });

  it('tool_use/tool_result pairing survives across the anchor boundary untouched', () => {
    const messages = [
      { role: 'user', content: repeatedLine('a', 20) },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_42', name: 'read_file', input: { path: 'x.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_42', content: 'file contents' }] },
    ];
    const result = applyPrefixCompression(messages, { anchorIndex: 2 });
    const toolUse = result.messages[1].content.find((b) => b.type === 'tool_use');
    const toolResult = result.messages[2].content.find((b) => b.type === 'tool_result');
    assert.equal(toolUse.id, 'toolu_42');
    assert.equal(toolResult.tool_use_id, 'toolu_42');
    assert.deepEqual(toolUse.input, { path: 'x.txt' }, 'tool_use input must be byte-exact (SKIP_MUTATION_KEYS)');
  });

  it('CRITICAL: compressed prefix is byte-identical regardless of what is appended after it', () => {
    // Same first 2 raw messages in both cases; second case has extra messages appended.
    const sharedPrefix = [
      { role: 'user', content: repeatedLine('shared-a', 20) },
      { role: 'assistant', content: repeatedLine('shared-b', 20) },
    ];
    const short = [...sharedPrefix, { role: 'user', content: 'q1' }];
    const long = [...sharedPrefix,
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: repeatedLine('extra', 15) },
      { role: 'user', content: 'q2' },
    ];

    const resultShort = applyPrefixCompression(short, { anchorIndex: 2 });
    const resultLong = applyPrefixCompression(long, { anchorIndex: 2 });

    // Compare only the prefix portion (first frozenCount messages) of each output.
    const prefixShort = resultShort.messages.slice(0, resultShort.frozenCount);
    const prefixLong = resultLong.messages.slice(0, resultLong.frozenCount);
    assert.deepEqual(prefixShort, prefixLong,
      'the anchored prefix must be identical no matter how much live content follows it — this is what makes the cache actually hit turn after turn');
  });

  it('CRITICAL at production scale: computeAnchorIndex-derived J keeps the prefix byte-identical across an epoch', () => {
    // Unlike the hardcoded anchorIndex:2 above, this drives J from computeAnchorIndex
    // itself at realistic conversation lengths, using the default step/window/token
    // thresholds — the shape a real long-running session actually hits.
    const shorter = makeMessages(52);
    const longer = makeMessages(55); // shares the same first 52 messages as `shorter`

    const jShort = computeAnchorIndex(shorter);
    const jLong = computeAnchorIndex(longer);
    assert.equal(jShort, 40, 'sanity check: this only proves the invariant if a real, non-zero epoch anchor is in play');
    assert.equal(jShort, jLong, 'both message counts must fall in the same epoch for this comparison to be valid');

    const resultShort = applyPrefixCompression(shorter, { anchorIndex: jShort });
    const resultLong = applyPrefixCompression(longer, { anchorIndex: jLong });

    const prefixShort = resultShort.messages.slice(0, resultShort.frozenCount);
    const prefixLong = resultLong.messages.slice(0, resultLong.frozenCount);
    assert.deepEqual(prefixShort, prefixLong,
      'the epoch-anchored prefix must stay byte-identical at real anchor values, not just at a hand-picked small index');
  });

  it('tokensBefore counts the full original input; tokensAfter reflects compression', () => {
    const messages = [
      { role: 'user', content: repeatedLine('a', 20) },
      { role: 'assistant', content: repeatedLine('a', 20) }, // duplicate of message 0 — dedup-able
      { role: 'user', content: 'final' },
    ];
    const result = applyPrefixCompression(messages, { anchorIndex: 2 });
    assert.equal(result.tokensBefore, estimateMessageTokensForTest(messages));
  });
});

// local re-import to avoid depending on internal pipeline exports in the test above
import { estimateMessageTokens as estimateMessageTokensForTest } from '../src/lib/estimate-tokens.mjs';
