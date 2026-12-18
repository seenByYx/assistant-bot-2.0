// Group-whisper tests. group-whisper.js has no SDK import, so
// these exercise the real parsing/resolution/notice logic with a
// fake Bot API. Run: node tgcloud/lib/group-whisper.test.mjs
import assert from 'node:assert';

import {
  buildGroupWhisperNotice,
  buildPrivateWhisperMessage,
  dedupeRecentRecipients,
  deleteWhisperTriggerMessage,
  parseGroupWhisperMessage,
  postGroupWhisperNotice,
  resolveReplyWhisperRecipient,
} from './group-whisper.js';

const GROUP_ID = -1001234567890;
const ADMIN_ID = 111;
const USER_ID = 222;
const BOT = { id: 999, username: 'EchoPortalBot' };

function groupMessage(overrides = {}) {
  return {
    message_id: 50,
    chat: { id: GROUP_ID, type: 'supergroup' },
    from: { id: ADMIN_ID, first_name: 'Admin', username: 'adminuser' },
    text: '@EchoPortalBot please contact the admin',
    reply_to_message: {
      message_id: 40,
      chat: { id: GROUP_ID, type: 'supergroup' },
      from: { id: USER_ID, first_name: 'User', username: 'someuser' },
      text: 'hello group',
    },
    ...overrides,
  };
}

// --- reply form: tagged bot + reply -> replied user only ---
{
  const parsed = parseGroupWhisperMessage(groupMessage(), BOT);
  assert.equal(parsed.trigger, 'mention');
  assert.equal(parsed.attempt, true);
  assert.equal(parsed.content, 'please contact the admin');
  assert.equal(parsed.recipient, null); // comes from the reply

  const resolved = resolveReplyWhisperRecipient(groupMessage());
  assert.equal(resolved.ok, true);
  assert.equal(resolved.id, USER_ID);
  assert.notEqual(resolved.id, ADMIN_ID);
}

// Reply with no text -> compose privately, then post in group.
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({ text: '@EchoPortalBot' }),
    BOT,
  );
  assert.equal(parsed.attempt, true);
  assert.equal(parsed.content, '');
}

// Reply takes precedence: a trailing tag stays in the content.
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({ text: '@EchoPortalBot ask @otheruser about it' }),
    BOT,
  );
  assert.equal(parsed.content, 'ask @otheruser about it');
  assert.equal(parsed.recipient, null);
}

// --- tag/ID after text: that user only ---
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text: '@EchoPortalBot please contact the admin @someuser',
      reply_to_message: undefined,
    }),
    BOT,
  );
  assert.equal(parsed.attempt, true);
  assert.equal(parsed.content, 'please contact the admin');
  assert.deepEqual(parsed.recipient, {
    id: null,
    username: 'someuser',
    name: '@someuser',
  });
}
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text: '@EchoPortalBot please contact the admin 222',
      reply_to_message: undefined,
    }),
    BOT,
  );
  assert.equal(parsed.content, 'please contact the admin');
  assert.deepEqual(parsed.recipient, { id: USER_ID, username: null, name: null });
}
// Selected user mention (text_mention) after the text -> user ID.
{
  const text = '@EchoPortalBot please contact the admin User';
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text,
      reply_to_message: undefined,
      entities: [{
        type: 'text_mention',
        offset: text.length - 4,
        length: 4,
        user: { id: USER_ID, first_name: 'User', username: 'someuser' },
      }],
    }),
    BOT,
  );
  assert.equal(parsed.content, 'please contact the admin');
  assert.equal(parsed.recipient.id, USER_ID);
  assert.equal(parsed.recipient.name, 'User');
}
// Tag-only form -> compose privately for that user.
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text: '@EchoPortalBot whisper @someuser',
      reply_to_message: undefined,
    }),
    BOT,
  );
  assert.equal(parsed.attempt, true);
  assert.equal(parsed.content, '');
  assert.equal(parsed.recipient.username, 'someuser');
}

// --- /whisper command forms ---
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({ text: '/whisper please contact the admin' }),
    BOT,
  );
  assert.equal(parsed.trigger, 'command');
  assert.equal(parsed.content, 'please contact the admin');
}
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text: '/whisper please contact the admin 222',
      reply_to_message: undefined,
    }),
    BOT,
  );
  assert.equal(parsed.content, 'please contact the admin');
  assert.equal(parsed.recipient.id, USER_ID);
}
// Command for another bot is ignored.
assert.equal(
  parseGroupWhisperMessage(
    groupMessage({ text: '/whisper@OtherBot hi' }),
    BOT,
  ),
  null,
);

// --- not a whisper attempt ---
// Normal mention, no reply/recipient/keyword.
{
  const parsed = parseGroupWhisperMessage(
    groupMessage({
      text: '@EchoPortalBot hello there',
      reply_to_message: undefined,
    }),
    BOT,
  );
  assert.equal(parsed.attempt, false);
}
// No bot tag at all.
assert.equal(
  parseGroupWhisperMessage(
    groupMessage({ text: 'please contact the admin @someuser' }),
    BOT,
  ),
  null,
);
// Private chat is not a group whisper.
assert.equal(
  parseGroupWhisperMessage(
    groupMessage({ chat: { id: ADMIN_ID, type: 'private' } }),
    BOT,
  ),
  null,
);

// --- recipient resolution rejects ---
for (const replyTo of [
  undefined,
  { message_id: 40 },
  { message_id: 40, from: { id: 999, is_bot: true } },
  {
    message_id: 40,
    sender_chat: { id: GROUP_ID, type: 'supergroup' },
    from: { id: 1087968824, is_bot: true },
  },
]) {
  const resolved = resolveReplyWhisperRecipient(
    groupMessage({ reply_to_message: replyTo }),
  );
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'no_sender');
}
assert.deepEqual(
  resolveReplyWhisperRecipient(groupMessage({
    reply_to_message: { message_id: 40, from: { id: ADMIN_ID } },
  })),
  { ok: false, reason: 'self' },
);

// --- group notice: no secret, recipient named, Read button ---
{
  const notice = buildGroupWhisperNotice({
    recipientId: USER_ID,
    recipientUsername: 'someuser',
    recipientName: 'User',
  });
  assert.equal(notice.text, '🔒 A whisper for User.\nOnly they can open it.');
  assert.equal(notice.entities[0].type, 'text_mention');
  assert.equal(notice.entities[0].user.id, USER_ID);
  assert.equal(
    notice.text.slice(
      notice.entities[0].offset,
      notice.entities[0].offset + notice.entities[0].length,
    ),
    'User',
  );
}
{
  const calls = [];
  const api = {
    async sendMessage(params) {
      calls.push(params);
      return { message_id: 60 };
    },
  };
  await postGroupWhisperNotice(api, {
    chatId: GROUP_ID,
    whisperId: 'a'.repeat(32),
    recipientId: USER_ID,
    recipientUsername: 'someuser',
    recipientName: 'User',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, GROUP_ID);
  assert.ok(!calls[0].text.includes('please contact the admin'));
  assert.equal(
    calls[0].reply_markup.inline_keyboard[0][0].callback_data,
    `whisper:e:${'a'.repeat(32)}`,
  );
}

// --- reveal format (shown only to the recipient in the group) ---
{
  const built = buildPrivateWhisperMessage('Please contact the admin.');
  assert.equal(
    built.text,
    '🔒 Private Whisper\n\n' +
      'You received a message from an admin.\n\n' +
      'Please contact the admin.',
  );
  const [bold, quote] = built.entities;
  assert.equal(
    built.text.slice(bold.offset, bold.offset + bold.length),
    'Private Whisper',
  );
  assert.equal(
    built.text.slice(quote.offset, quote.offset + quote.length),
    'Please contact the admin.',
  );
}
assert.equal(buildPrivateWhisperMessage(''), null);
assert.equal(buildPrivateWhisperMessage('x'.repeat(5000)), null);

// --- trigger message deletion ---
{
  const calls = [];
  const api = {
    async deleteMessage(params) {
      calls.push(params);
      return true;
    },
  };
  assert.equal(await deleteWhisperTriggerMessage(api, groupMessage()), true);
  assert.deepEqual(calls[0], { chat_id: GROUP_ID, message_id: 50 });
}
{
  const api = {
    async deleteMessage() {
      throw Object.assign(new Error('no rights'), { code: 400 });
    },
  };
  assert.equal(await deleteWhisperTriggerMessage(api, groupMessage()), false);
}

// --- recent recipients (PsstRobot-style inline list) ---
{
  const recents = dedupeRecentRecipients([
    { recipientId: 301, recipientUsername: 'dexter', recipientName: 'Dexter' },
    { recipientId: 302, recipientUsername: null, recipientName: 'EMIN3M' },
    { recipientId: 301, recipientUsername: 'dexter', recipientName: 'Dexter' },
    { recipientId: ADMIN_ID, recipientName: 'Admin' },
    { recipientId: null, recipientUsername: 'Abhishek', recipientName: null },
    { recipientId: null, recipientUsername: null, recipientName: 'Nobody' },
    { recipientId: 303, recipientName: 'Fourth' },
    { recipientId: 304, recipientName: 'Fifth' },
    { recipientId: 305, recipientName: 'Sixth' },
  ], ADMIN_ID, 5);
  assert.deepEqual(
    recents.map((r) => r.name),
    ['Dexter', 'EMIN3M', '@Abhishek', 'Fourth', 'Fifth'],
  );
  assert.equal(recents[2].username, 'abhishek');
}
assert.deepEqual(dedupeRecentRecipients([], ADMIN_ID), []);
assert.deepEqual(dedupeRecentRecipients(null, ADMIN_ID), []);

console.log('group whisper tests: all passed');
