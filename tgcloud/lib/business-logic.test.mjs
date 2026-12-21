import assert from 'node:assert/strict';
import {
  decideAutoReply,
  matchKeyword,
  parseKeywordRule,
  parseOwnerCommand,
} from './business-logic.js';

assert.deepEqual(parseOwnerCommand('.away on'), { name: 'away', rest: 'on' });
assert.deepEqual(parseOwnerCommand('.whisper hello there'), {
  name: 'whisper',
  rest: 'hello there',
});
assert.equal(parseOwnerCommand('hello'), null);
assert.equal(parseOwnerCommand('.'), null);
assert.equal(parseOwnerCommand(null), null);

assert.deepEqual(parseKeywordRule('price = It costs 100'), {
  word: 'price',
  reply: 'It costs 100',
});
assert.equal(parseKeywordRule('price'), null);
assert.equal(parseKeywordRule('= reply'), null);

assert.deepEqual(
  matchKeyword('What is the PRICE?', { price: '100' }),
  { word: 'price', reply: '100' },
);
assert.equal(matchKeyword('priceless', { price: '100' }), null);
assert.equal(matchKeyword('hello', {}), null);

const now = 1_000_000;
assert.equal(
  decideAutoReply({ settings: {}, text: 'hi', isFirstContact: true, now }),
  null,
  'defaults: everything off',
);
assert.equal(
  decideAutoReply({
    settings: { welcomeEnabled: true, welcomeMessage: 'W' },
    text: 'hi',
    isFirstContact: true,
    now,
  }).kind,
  'welcome',
);
assert.equal(
  decideAutoReply({
    settings: { welcomeEnabled: true, awayEnabled: true },
    text: 'hi',
    isFirstContact: false,
    lastAwayReplyAt: null,
    now,
  }).kind,
  'away',
);
assert.equal(
  decideAutoReply({
    settings: { awayEnabled: true },
    text: 'hi',
    isFirstContact: false,
    lastAwayReplyAt: now - 60,
    now,
  }),
  null,
  'away cooldown',
);
assert.equal(
  decideAutoReply({
    settings: { awayEnabled: true, keywords: { price: '100' } },
    text: 'price?',
    isFirstContact: false,
    lastAwayReplyAt: null,
    now,
  }).kind,
  'keyword',
  'keyword beats away',
);

console.log('business logic tests: all passed');
