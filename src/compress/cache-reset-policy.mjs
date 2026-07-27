import { estimateMessageTokens } from '../lib/estimate-tokens.mjs';
import { compressMessages } from './pipeline.mjs';

export const DEFAULT_STEP_SIZE = 20;
export const DEFAULT_WINDOW_SIZE = 8;
export const DEFAULT_MIN_PREFIX_TOKENS = 2048;

/**
 * Compute the stateless prefix-anchor index J for the cache-reset design.
 *
 * J is a pure step function of messages.length: it advances by `stepSize`
 * every `stepSize` messages and is otherwise stable, so repeated calls with
 * the same leading `messages[0:J)` (which is what a client that always
 * resends its own raw history produces) yield the same J and therefore the
 * same compressed prefix bytes, turn after turn — required for the prefix's
 * new cache_control anchor to actually keep hitting Anthropic's cache.
 *
 * @param {Array} messages
 * @param {{ stepSize?: number, windowSize?: number, minPrefixTokens?: number }} [options]
 * @returns {number} anchor index J, or 0 if no reset should apply yet
 */
export function computeAnchorIndex(messages, {
  stepSize = DEFAULT_STEP_SIZE,
  windowSize = DEFAULT_WINDOW_SIZE,
  minPrefixTokens = DEFAULT_MIN_PREFIX_TOKENS,
} = {}) {
  if (!Array.isArray(messages) || messages.length < windowSize + stepSize) return 0;

  const epoch = Math.floor((messages.length - windowSize) / stepSize);
  const anchorIndex = epoch * stepSize;
  if (anchorIndex <= 0) return 0;

  const prefixTokens = estimateMessageTokens(messages.slice(0, anchorIndex));
  return prefixTokens >= minPrefixTokens ? anchorIndex : 0;
}

/**
 * Deep-strip Anthropic cache_control markers from a messages array, at both
 * message level and content-block level. Returns a new array; never mutates
 * the input (the input may be forwarded elsewhere byte-exact if a reset
 * doesn't fire).
 *
 * @param {Array} messages
 * @returns {Array}
 */
export function stripCacheControl(messages) {
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const { cache_control, ...rest } = message;
    if (!Array.isArray(rest.content)) return rest;
    return {
      ...rest,
      content: rest.content.map((block) => {
        if (!block || typeof block !== 'object' || !('cache_control' in block)) return block;
        const { cache_control: _dropped, ...restBlock } = block;
        return restBlock;
      }),
    };
  });
}

/**
 * Attach a fresh ephemeral cache_control marker to the last content block of
 * `message`. String content is converted to a single-element text-block
 * array first (Anthropic requires an array to carry a block-level marker).
 * cache_control is valid directly on any block type (text, tool_use,
 * tool_result) — no need to hunt for a trailing text block.
 *
 * @param {object} message
 * @returns {object} a new message object; input is never mutated
 */
export function addCacheControl(message) {
  if (!message || typeof message !== 'object') return message;

  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }],
    };
  }

  if (!Array.isArray(message.content) || message.content.length === 0) return message;

  const content = message.content.slice();
  const lastIndex = content.length - 1;
  content[lastIndex] = { ...content[lastIndex], cache_control: { type: 'ephemeral' } };
  return { ...message, content };
}

/**
 * Deliberately break the Anthropic prompt-cache chain and re-anchor it on
 * already-compressed content.
 *
 * The prefix (messages[0:anchorIndex)) and the live tail (messages[anchorIndex:])
 * are compressed via two SEPARATE compressMessages() calls, not one call on the
 * combined array. This independence is load-bearing: compressMessages' internal
 * candidate selection can vary with the total number of messages in a single
 * call, which would make the "compressed prefix" drift as the live tail grows
 * even though the underlying prefix messages never changed — breaking the byte
 * stability the cache anchor depends on. Two separate calls guarantee the
 * prefix output depends only on messages[0:anchorIndex), never on what comes
 * after it.
 *
 * @param {Array} messages - raw messages, as received from the client (may carry their own cache_control)
 * @param {{ format?: string, model?: string, compressLive?: boolean, anchorIndex: number }} options
 * @returns {{ messages: Array, tokensBefore: number, tokensAfter: number, frozenCount: number, anchorIndex: number }}
 */
export function applyPrefixCompression(messages, {
  format = 'anthropic',
  model = 'default',
  compressLive = false,
  anchorIndex,
} = {}) {
  const tokensBefore = estimateMessageTokens(messages);
  const stripped = stripCacheControl(messages);

  const prefixResult = compressMessages(stripped.slice(0, anchorIndex), { format, model, compressLive: false });
  const liveResult = compressMessages(stripped.slice(anchorIndex), { format, model, compressLive });

  const compressedPrefix = prefixResult.messages.slice();
  const compressedLive = liveResult.messages.slice();

  if (compressedPrefix.length > 0) {
    compressedPrefix[compressedPrefix.length - 1] = addCacheControl(compressedPrefix[compressedPrefix.length - 1]);
  }
  if (compressedLive.length > 0) {
    compressedLive[compressedLive.length - 1] = addCacheControl(compressedLive[compressedLive.length - 1]);
  }

  const outputMessages = [...compressedPrefix, ...compressedLive];

  return {
    messages: outputMessages,
    tokensBefore,
    tokensAfter: estimateMessageTokens(outputMessages),
    frozenCount: compressedPrefix.length,
    anchorIndex,
  };
}
