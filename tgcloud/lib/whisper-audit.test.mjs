// Audit-fix logic tests. The handler itself imports the Serverless
// SDK ('sdk'), so it cannot be unit-imported outside Telegram's
// runtime; these tests pin the decision logic the fixes rely on.
import assert from 'node:assert';

function isDefiniteTelegramRejection(error) {
  return Number.isInteger(error?.code) && error.code >= 400;
}
// ambiguous timeout: no code -> never reset claim
assert.equal(isDefiniteTelegramRejection(new Error('timeout')), false);
assert.equal(isDefiniteTelegramRejection({ code: undefined }), false);
// definite rejection: API code -> safe to reset
assert.equal(isDefiniteTelegramRejection({ code: 400 }), true);
assert.equal(isDefiniteTelegramRejection({ code: 403 }), true);

// sender + recipient authorization (both must pass)
function canReveal({ senderId, recipientId, everyone, fromId }) {
  if (String(senderId) === String(fromId)) return false;
  return everyone ? recipientId === null
    : String(recipientId) === String(fromId);
}
assert.equal(canReveal({ senderId: 1, recipientId: null, everyone: true, fromId: 1 }), false); // sender, first-opener
assert.equal(canReveal({ senderId: 1, recipientId: 1, everyone: false, fromId: 1 }), false); // sender == recipient
assert.equal(canReveal({ senderId: 1, recipientId: 2, everyone: false, fromId: 3 }), false); // unauthorized
assert.equal(canReveal({ senderId: 1, recipientId: 2, everyone: false, fromId: 2 }), true);
assert.equal(canReveal({ senderId: 1, recipientId: null, everyone: true, fromId: 2 }), true);

// duplicate callback: conditional claim rowsAffected gates reveal
let opened = false;
function claim() { if (opened) return 0; opened = true; return 1; }
assert.equal(claim(), 1);
assert.equal(claim(), 0); // duplicate callback cannot reveal again

// zero-row inline_message_id update must not mark ready
function trackedOrThrow(rowsAffected) {
  if (rowsAffected !== 1) throw new Error('not tracked');
  return 'ready';
}
assert.throws(() => trackedOrThrow(0));
assert.equal(trackedOrThrow(1), 'ready');

console.log('whisper audit logic tests: all passed');
