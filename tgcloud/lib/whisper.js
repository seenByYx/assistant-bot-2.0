import { api, db } from 'sdk';
import { and, desc, eq, inArray, isNull, lt, sql } from 'sdk/db';

import {
  createRichMessageWithButtons,
  escapeRichMessageHtml,
  withRichMessageButtons,
} from './rich-buttons.js';
import {
  users,
  whisperCreationState,
  whisperRecentRecipients,
  whispers,
} from '../schema.js';
import { ADMIN_USER_ID } from './config.js';
import {
  GROUP_WHISPER_STAGE,
  buildPrivateWhisperMessage,
  dedupeRecentRecipients,
  deleteWhisperTriggerMessage,
  parseGroupWhisperMessage,
  postGroupWhisperNotice,
  recentRecipientKey,
  resolveReplyWhisperRecipient,
} from './group-whisper.js';

const TELEGRAM_TEXT_LIMIT = 4096;
const INLINE_QUERY_LIMIT = 256;
const CALLBACK_ALERT_TEXT_LIMIT = 200;
const WHISPER_TTL_SECONDS = 24 * 60 * 60;

function logError(message, error) {
  const details = String(error?.description ?? error?.message ?? error)
    .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
    .slice(0, 800);
  console.error(message, {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: details,
  });
}

// A Telegram error with an API error code is a definite rejection:
// the request was received and refused, so nothing was delivered.
// A timeout / network failure has no code and is ambiguous: the
// reveal may already have been delivered and only the response was
// lost. Ambiguous outcomes must never reset a one-time claim, or a
// retry could reveal the secret twice. Trade-off (at-most-once):
// if delivery succeeded but the response was lost, the whisper is
// treated as revealed and cannot be opened again.
function isDefiniteTelegramRejection(error) {
  return Number.isInteger(error?.code) && error.code >= 400;
}

function getCommand(text) {
  const [command, ...args] = text.trim().split(/\s+/);
  return { command: command?.split('@')[0] ?? '', args };
}

function isGroupChat(chat) {
  return chat?.type === 'group' || chat?.type === 'supergroup';
}

function isGroupAdministrator(member) {
  return member?.status === 'administrator' || member?.status === 'creator';
}

async function getSecureId() {
  const row = await db.get(sql`SELECT lower(hex(randomblob(16))) AS id`);
  if (!/^[a-f0-9]{32}$/.test(row?.id ?? '')) {
    throw new Error('The database did not generate a valid whisper identifier.');
  }
  return row.id;
}

async function setCreationState(
  userId,
  stage,
  chatId,
  recipientId = null,
  whisperId = null,
  everyone = false,
  recipientUsername = null,
) {
  const state = {
    userId,
    stage,
    chatId,
    recipientId,
    recipientUsername,
    whisperId,
    everyone,
    updatedAt: Math.floor(Date.now() / 1000),
  };
  await db.insert(whisperCreationState)
    .values(state)
    .onConflictDoUpdate({
      target: whisperCreationState.userId,
      set: {
        stage: state.stage,
        chatId: state.chatId,
        recipientId: state.recipientId,
        recipientUsername: state.recipientUsername,
        whisperId: state.whisperId,
        everyone: state.everyone,
        updatedAt: state.updatedAt,
      },
    })
    .run();
}

async function clearCreationState(userId) {
  await db.delete(whisperCreationState)
    .where(eq(whisperCreationState.userId, userId))
    .run();
}

function isGenericRecipientName(name) {
  return !name || name.startsWith('@') || /^(User|user) \d+$/.test(name);
}

// Read a recipient's first name for display: registered users
// table first, then Telegram getChat (works when the bot has seen
// the user, e.g. in a group, even if they never started the bot).
// Used wherever a whisper is addressed by ID or tag, and in the
// recent-users list, so names show instead of IDs/@usernames.
async function lookupRecipientFirstName({ id = null, username = null }) {
  let resolvedId = id;
  let resolvedUsername = username?.toLowerCase() ?? null;
  let firstName = null;
  try {
    const known = await db.select({
      tgId: users.tgId,
      username: users.username,
      firstName: users.firstName,
    })
      .from(users)
      .where(resolvedId
        ? eq(users.tgId, resolvedId)
        : sql`lower(${users.username}) = ${resolvedUsername}`)
      .get();
    if (known) {
      resolvedId = known.tgId;
      resolvedUsername = known.username?.toLowerCase() ?? resolvedUsername;
      firstName = known.firstName?.trim() || null;
    }
  } catch (error) {
    logError('Could not look up a whisper recipient first name:', error);
  }
  if (!firstName && (resolvedId || resolvedUsername)) {
    try {
      const chat = await api.getChat({
        chat_id: resolvedId ?? `@${resolvedUsername}`,
      });
      if (chat?.type === 'private') {
        resolvedId = chat.id ?? resolvedId;
        resolvedUsername = chat.username?.toLowerCase() ?? resolvedUsername;
        firstName = chat.first_name?.trim() || null;
      }
    } catch (error) {
      logError('Could not read a whisper recipient first name from Telegram:', error);
    }
  }
  return { id: resolvedId, username: resolvedUsername, firstName };
}

// Remember who a sender last whispered to, for the recent-users
// list in inline results. Best effort: if the table is not
// migrated yet, whispers still work and recents fall back to
// deriving from past sent whispers.
async function recordRecentWhisperRecipient(senderId, recipient) {
  const recipientKey = recentRecipientKey(recipient);
  if (!recipientKey ||
      (recipient.id && String(recipient.id) === String(senderId))) {
    return;
  }
  const values = {
    senderId,
    recipientKey,
    recipientId: recipient.id ?? null,
    recipientUsername: recipient.username?.toLowerCase() ?? null,
    recipientName: recipient.name ?? null,
    lastSentAt: Math.floor(Date.now() / 1000),
  };
  try {
    await db.insert(whisperRecentRecipients)
      .values(values)
      .onConflictDoNothing({
        target: [
          whisperRecentRecipients.senderId,
          whisperRecentRecipients.recipientKey,
        ],
      })
      .run();
    await db.update(whisperRecentRecipients)
      .set({
        recipientId: values.recipientId,
        recipientUsername: values.recipientUsername,
        recipientName: values.recipientName,
        lastSentAt: values.lastSentAt,
      })
      .where(and(
        eq(whisperRecentRecipients.senderId, senderId),
        eq(whisperRecentRecipients.recipientKey, recipientKey),
      ))
      .run();
  } catch (error) {
    logError('Could not record a recent whisper recipient:', error);
  }
}

async function getRecentWhisperRecipients(senderId) {
  try {
    const rows = await db.select()
      .from(whisperRecentRecipients)
      .where(eq(whisperRecentRecipients.senderId, senderId))
      .orderBy(desc(whisperRecentRecipients.lastSentAt))
      .limit(20)
      .all();
    const recents = dedupeRecentRecipients(rows, senderId, 5);
    if (recents.length) return enrichRecentRecipientNames(recents);
  } catch (error) {
    logError('Could not load recent whisper recipients:', error);
  }
  // Fallback: derive from past sent whispers, so recents show up
  // immediately for existing users and before migration.
  try {
    const rows = await db.select({
      recipientId: whispers.recipientId,
      recipientUsername: whispers.recipientUsername,
      recipientName: whispers.recipientName,
    })
      .from(whispers)
      .where(and(
        eq(whispers.senderId, senderId),
        eq(whispers.everyone, false),
        inArray(whispers.mode, ['inline', 'ephemeral', 'guest_ready']),
      ))
      .orderBy(desc(whispers.createdAt))
      .limit(50)
      .all();
    return enrichRecentRecipientNames(
      dedupeRecentRecipients(rows, senderId, 5),
    );
  } catch (error) {
    logError('Could not derive recent whisper recipients:', error);
    return [];
  }
}

async function enrichRecentRecipientNames(recents) {
  const enriched = [];
  for (const recent of recents) {
    if (!isGenericRecipientName(recent.name)) {
      enriched.push(recent);
      continue;
    }
    const looked = await lookupRecipientFirstName(recent);
    enriched.push({
      id: looked.id ?? recent.id,
      username: looked.username ?? recent.username,
      name: looked.firstName || recent.name,
    });
  }
  return enriched;
}

async function cleanupExpiredWhispers() {
  const cutoff = Math.floor(Date.now() / 1000) - WHISPER_TTL_SECONDS;
  await db.delete(whispers)
    .where(and(
      eq(whispers.mode, 'ephemeral'),
      lt(whispers.createdAt, cutoff),
    ))
    .run();
  await db.delete(whispers)
    .where(and(
      eq(whispers.mode, 'inline_pending'),
      lt(whispers.createdAt, cutoff),
    ))
    .run();
  await db.delete(whispers)
    .where(and(
      eq(whispers.mode, 'guest_composing'),
      lt(whispers.createdAt, cutoff),
    ))
    .run();
  await db.delete(whispers)
    .where(and(
      eq(whispers.mode, 'guest_ready'),
      lt(whispers.createdAt, cutoff),
    ))
    .run();
  await db.delete(whisperCreationState)
    .where(lt(whisperCreationState.updatedAt, cutoff))
    .run();
}

async function replyToMessage(message, text, entities) {
  await api.sendMessage({
    chat_id: message.chat.id,
    text,
    ...(entities ? { entities } : {}),
  });
}

async function answerGuestText(guestQueryId, text) {
  await api.answerGuestQuery({
    guest_query_id: guestQueryId,
    result: {
      type: 'article',
      id: 'guest-response',
      title: 'Private whisper',
      input_message_content: { message_text: text },
    },
  });
}

async function editGuestWhisperMessage(whisper, text, replyMarkup, entities) {
  if (!whisper.inlineMessageId) {
    throw new Error('The guest whisper message has no inline message identifier.');
  }
  try {
    await api.editMessageText({
      inline_message_id: whisper.inlineMessageId,
      text,
      ...(entities ? { entities } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (error) {
    if (error?.code === 400 &&
        /message is not modified/i.test(String(error?.description ?? error?.message ?? ''))) {
      return;
    }
    throw error;
  }
}

async function editGuestWhisperRichMessage(whisper, blocks) {
  if (!whisper.inlineMessageId) {
    throw new Error('The guest whisper message has no inline message identifier.');
  }
  try {
    await api.editMessageText({
      inline_message_id: whisper.inlineMessageId,
      rich_message: { blocks },
    });
  } catch (error) {
    if (error?.code === 400 &&
        /message is not modified/i.test(String(error?.description ?? error?.message ?? ''))) {
      return;
    }
    throw error;
  }
}

async function editGuestWhisperStatus(whisper, text) {
  await editGuestWhisperRichMessage(whisper, [{
    type: 'paragraph',
    text,
  }]);
}

function getWhisperReaderName(user) {
  const name = [user.first_name, user.last_name]
    .filter(Boolean)
    .join(' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return name || (user.username ? `@${user.username}` : `User ${user.id}`);
}

async function showOpenWhisperToSender(callbackQuery, messageText, ephemeral) {
  if (!ephemeral) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: messageText,
      show_alert: true,
    });
    return;
  }

  try {
    await api.sendMessage({
      text: messageText,
      ephemeral_message_parameters: {
        callback_query_id: callbackQuery.id,
      },
    });
  } catch (error) {
    logError('Could not privately show an open whisper to its sender:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not show it privately. It stays unread.',
      show_alert: true,
    });
    return;
  }

  await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
}

function getWhisperReadNoticeBlocks(userId, readerName) {
  const name = readerName || `User ${userId}`;
  return [{
    type: 'paragraph',
    text: [
      '✅ Whisper read by ',
      {
        type: 'text_mention',
        text: name,
        user: {
          id: userId,
          is_bot: false,
          first_name: name,
        },
      },
      '.',
    ],
  }];
}

async function editWhisperReadNotice(callbackQuery, userId, readerName) {
  const messageTarget = callbackQuery.inline_message_id
    ? { inline_message_id: callbackQuery.inline_message_id }
    : callbackQuery.message?.chat?.id && callbackQuery.message?.message_id
      ? {
        chat_id: callbackQuery.message.chat.id,
        message_id: callbackQuery.message.message_id,
      }
      : null;
  if (!messageTarget) {
    throw new Error('The whisper callback has no editable source message.');
  }
  await api.editMessageText({
    ...messageTarget,
    rich_message: {
      blocks: getWhisperReadNoticeBlocks(userId, readerName),
    },
  });
}

async function resolveGuestRecipient(message, botUsername) {
  const text = message.text?.trim() ?? '';
  let recipientText = text.replace(
    new RegExp(`^@${botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b\\s*`, 'i'),
    '',
  ).trim();
  recipientText = recipientText.replace(/^\/?whisper(?:@\w+)?(?:\s+|$)/i, '').trim();
  if (!recipientText) {
    return {
      everyone: true,
      userId: null,
      username: null,
      name: null,
    };
  }

  const start = text.indexOf(recipientText);
  const selectedMention = message.entities?.find((entity) =>
    entity.type === 'text_mention' &&
    entity.offset === start &&
    entity.length === recipientText.length &&
    entity.user &&
    !entity.user.is_bot,
  );
  if (selectedMention) {
    return {
      userId: selectedMention.user.id,
      username: selectedMention.user.username?.toLowerCase() ?? null,
      name: selectedMention.user.first_name?.trim() || 'the recipient',
    };
  }

  if (/^[1-9]\d{0,15}$/.test(recipientText) &&
      Number.isSafeInteger(Number(recipientText))) {
    const userId = Number(recipientText);
    const looked = await lookupRecipientFirstName({ id: userId });
    return {
      userId,
      username: looked.username,
      name: looked.firstName || `user ${userId}`,
    };
  }

  const usernameMatch = /^@?([A-Za-z][A-Za-z0-9_]{4,31})$/.exec(recipientText);
  if (!usernameMatch) return null;
  const username = usernameMatch[1].toLowerCase();
  const knownUser = await db.select({
    tgId: users.tgId,
    username: users.username,
    firstName: users.firstName,
  })
    .from(users)
    .where(sql`lower(${users.username}) = ${username}`)
    .get();
  if (!knownUser) return null;
  const looked = knownUser.firstName?.trim()
    ? null
    : await lookupRecipientFirstName({ id: knownUser.tgId, username });
  return {
    userId: knownUser.tgId,
    username,
    name: knownUser.firstName?.trim() || looked?.firstName || `@${username}`,
  };
}

export async function handleGuestWhisperMessage(message) {
  const guestQueryId = message?.guest_query_id;
  if (!guestQueryId || !message?.from?.id || message.from.is_bot) return;

  if (!isGroupChat(message.chat)) {
    await answerGuestText(
      guestQueryId,
      '🔒 Group whispers only.\n\n• Mention me: “whisper @username” or “whisper user_id”\n• No recipient: first person to open it reads it\n• Never put the secret in the group message',
    );
    return;
  }

  let recipient;
  let bot;
  try {
    bot = await api.getMe();
    if (!bot.username) {
      await answerGuestText(guestQueryId, '❌ No bot username is set, so I cannot create the private link.');
      return;
    }
    recipient = await resolveGuestRecipient(message, bot.username ?? '');
  } catch (error) {
    logError('Could not resolve a Guest Mode whisper recipient:', error);
    await answerGuestText(
      guestQueryId,
      '❌ Recipient not found.\n\n• Use a user ID, a selected mention, or a known @username\n• Never put the secret in the group message',
    );
    return;
  }

  const everyone = recipient?.everyone === true;
  if (!everyone && (
    !Number.isSafeInteger(Number(recipient?.userId)) ||
    String(recipient.userId) === String(message.from.id)
  )) {
    await answerGuestText(
      guestQueryId,
      String(recipient?.userId) === String(message.from.id)
        ? '❌ Choose someone else. Never put the secret in the group message.'
        : '❌ Recipient not found.\n\n• “whisper @username” or “whisper user_id”\n• No recipient: first person to open it reads it\n• Never put the secret in the group message',
    );
    return;
  }

  let existingState;
  try {
    existingState = await db.select()
      .from(whisperCreationState)
      .where(eq(whisperCreationState.userId, message.from.id))
      .get();
  } catch (error) {
    logError('Could not check the sender’s active whisper session:', error);
    await answerGuestText(guestQueryId, '❌ Could not start the whisper. Try again later.');
    return;
  }
  if (existingState) {
    await answerGuestText(
      guestQueryId,
      '⚠️ A whisper is already in progress.\n\nFinish it, or send /cancel privately.',
    );
    return;
  }

  let whisperId;
  let whisper;
  try {
    await cleanupExpiredWhispers();
    whisperId = await getSecureId();
    whisper = {
      id: whisperId,
      mode: 'guest_composing',
      chatId: message.chat.id,
      senderId: message.from.id,
      recipientId: everyone ? null : recipient.userId,
      recipientUsername: everyone ? null : recipient.username,
      recipientName: everyone ? null : recipient.name,
      inlineMessageId: null,
      everyone,
      messageText: null,
      mediaType: null,
      fileId: null,
      caption: null,
      advanced: true,
      opened: false,
      createdAt: Math.floor(Date.now() / 1000),
      openedAt: null,
    };
    await db.insert(whispers).values(whisper).run();
    await setCreationState(
      message.from.id,
      'guest_private_content',
      message.chat.id,
      everyone ? null : recipient.userId,
      whisperId,
      everyone,
    );
  } catch (error) {
    logError('Could not prepare a Guest Mode whisper:', error);
    if (whisperId) {
      try {
        await db.delete(whispers).where(eq(whispers.id, whisperId)).run();
      } catch (cleanupError) {
        logError('Could not clean up an incomplete Guest Mode whisper:', cleanupError);
      }
      try {
        await clearCreationState(message.from.id);
      } catch (cleanupError) {
        logError('Could not clear the incomplete Guest Mode whisper state:', cleanupError);
      }
    }
    await answerGuestText(guestQueryId, '❌ Could not start the whisper. Try again later.');
    return;
  }

  let sent;
  try {
    sent = await api.answerGuestQuery({
      guest_query_id: guestQueryId,
      result: {
        type: 'article',
        id: whisperId,
        title: 'Create a private whisper',
        input_message_content: {
          rich_message: createRichMessageWithButtons(
            {
              blocks: [{
                type: 'paragraph',
                text: '🔒 Preparing private whisper…',
              }],
            },
            {
              inline_keyboard: [[{
                text: 'Continue privately',
                url: `https://t.me/${bot.username}?start=wg_${whisperId}`,
              }]],
            },
          ),
        },
      },
    });
    if (!sent?.inline_message_id) {
      throw new Error('answerGuestQuery did not return an inline message identifier.');
    }
    const tracked = await db.update(whispers)
      .set({ inlineMessageId: sent.inline_message_id })
      .where(and(
        eq(whispers.id, whisperId),
        eq(whispers.senderId, message.from.id),
        eq(whispers.mode, 'guest_composing'),
      ))
      .run();
    if (tracked.rowsAffected !== 1) {
      // Orphaned group message: fall into the cleanup below, which
      // deletes the row and edits the posted message to a dead-end
      // notice. The whisper must never become ready without a
      // persisted inline message ID.
      throw new Error('Guest Mode whisper row was not updated with its inline message identifier.');
    }
  } catch (error) {
    logError('Could not post or track the Guest Mode whisper message:', error);
    try {
      await db.delete(whispers).where(eq(whispers.id, whisperId)).run();
    } catch (cleanupError) {
      logError('Could not delete a Guest Mode whisper whose group post failed:', cleanupError);
    }
    try {
      await clearCreationState(message.from.id);
    } catch (cleanupError) {
      logError('Could not clean up a failed Guest Mode whisper post:', cleanupError);
    }
    if (sent?.inline_message_id) {
      try {
        await api.editMessageText({
          inline_message_id: sent.inline_message_id,
          text: '❌ This whisper could not be started.',
          reply_markup: { inline_keyboard: [] },
        });
      } catch (editError) {
        logError('Could not mark a failed Guest Mode message:', editError);
      }
    }
  }
}

function getGuestWhisperNotice(whisper) {
  if (whisper.everyone) {
    return {
      blocks: [
        {
          type: 'paragraph',
          text: '🔒 A whisper for anyone.',
        },
        {
          type: 'paragraph',
          text: 'First person to tap Read opens it once.',
        },
        {
          type: 'buttons',
          buttons: [{
            text: '🔓 Read',
            style: 'primary',
            callback_data: `whisper:g:${whisper.id}`,
          }],
        },
      ],
    };
  }

  const recipientName = whisper.recipientName?.trim() || 'the recipient';
  return {
    blocks: [
      {
        type: 'paragraph',
        text: [
          '🔒 A whisper for ',
          {
            type: 'text_mention',
            text: recipientName,
            user: {
              id: whisper.recipientId,
              is_bot: false,
              first_name: recipientName,
            },
          },
          '.',
        ],
      },
      {
        type: 'paragraph',
        text: 'Only they can open it.',
      },
      {
        type: 'buttons',
        buttons: [{
          text: '🔓 Read',
          style: 'primary',
          callback_data: `whisper:g:${whisper.id}`,
        }],
      },
    ],
  };
}

async function publishGuestWhisper(whisper) {
  const notice = getGuestWhisperNotice(whisper);
  await editGuestWhisperRichMessage(whisper, notice.blocks);
}

async function handleGuestWhisperCompositionMessage(message, state, content) {
  let whisper;
  try {
    whisper = await db.select()
      .from(whispers)
      .where(and(
        eq(whispers.id, state.whisperId),
        eq(whispers.senderId, message.from.id),
      ))
      .get();
  } catch (error) {
    logError('Could not retrieve the pending Guest Mode whisper:', error);
    await replyToMessage(message, '❌ Could not continue. Try again later.');
    return true;
  }

  if (
    !whisper ||
    !['guest_composing', 'guest_ready'].includes(whisper.mode) ||
    String(whisper.senderId) !== String(message.from.id) ||
    String(whisper.recipientId) !== String(state.recipientId) ||
    Boolean(whisper.everyone) !== Boolean(state.everyone) ||
    Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
  ) {
    try {
      await clearCreationState(message.from.id);
    } catch (error) {
      logError('Could not clear an invalid or expired Guest Mode whisper session:', error);
    }
    await replyToMessage(message, '❌ Session expired. Start a new group whisper.');
    return true;
  }

  if (whisper.mode === 'guest_ready') {
    await replyToMessage(
      message,
      '✅ Text saved. Open the original link again to retry the group button.',
    );
    return true;
  }

  try {
    await editGuestWhisperMessage(
      whisper,
      '🔒 Preparing…',
      { inline_keyboard: [] },
    );
  } catch (error) {
    logError('Could not update Guest Mode whisper creation progress:', error);
    await replyToMessage(message, '❌ Could not update the group message. Text not saved.');
    return true;
  }

  let update;
  try {
    update = await db.update(whispers)
      .set({ mode: 'guest_ready', messageText: content })
      .where(and(
        eq(whispers.id, whisper.id),
        eq(whispers.senderId, message.from.id),
        eq(whispers.mode, 'guest_composing'),
      ))
      .run();
  } catch (error) {
    logError('Could not save private Guest Mode whisper content:', error);
    await replyToMessage(message, '❌ Whisper not saved. No Read button was created.');
    return true;
  }

  if (update.rowsAffected !== 1) {
    await replyToMessage(message, '❌ Session already completed or unavailable.');
    return true;
  }

  whisper.mode = 'guest_ready';
  whisper.messageText = content;
  try {
    await publishGuestWhisper(whisper);
    await recordRecentWhisperRecipient(message.from.id, {
      id: whisper.recipientId,
      username: whisper.recipientUsername,
      name: whisper.recipientName,
    });
  } catch (error) {
    logError('The Guest Mode whisper was saved, but its group notice could not be finalized:', error);
    await replyToMessage(message, '⚠️ Text saved, but the group button failed. Open the original link to retry.');
    return true;
  }

  try {
    await clearCreationState(message.from.id);
  } catch (error) {
    logError('The Guest Mode whisper was published, but its creation state could not be cleared:', error);
    await replyToMessage(message, '✅ Whisper ready in the group.\n\n⚠️ Send /cancel before starting another.');
    return true;
  }

  await replyToMessage(message, '✅ Whisper ready in the group.');
  return true;
}

async function showWhisperHelp(message) {
  try {
    const bot = await api.getMe();
    if (bot.supports_inline_queries) {
      await replyToMessage(
        message,
        [
          '🔒 Whisper Messages',
          '',
          'Group whisper',
          `• Mention @${bot.username}: “whisper @username” or “whisper user_id”`,
          '• No recipient: first person other than you to tap Read opens it once',
          '• Compose the secret in the private bot chat',
          '• Needs Guest Mode in @BotFather; the bot need not join the group',
          '',
          'Admin group whisper',
          `• Reply to a user and tag @${bot.username} with the text`,
          `• Or tag @${bot.username}, then text, then @username or user ID`,
          '• Posted in the group; only that user can open it',
          '• No text: compose it in the private bot chat',
          '',
          'Inline whisper',
          `• Type @${bot.username} your message in any chat`,
          '• Pick a recent user, or add @recipient / user ID after the text',
          '• Max 200 characters; drafts expire in 24 hours',
          '• Needs Inline Mode in @BotFather',
          '',
          'Regular messages here still go to support.',
        ].join('\n'),
      );
      return;
    }

    await replyToMessage(
      message,
      [
        '🔒 Whisper Messages',
        '',
        'Group whisper',
        `• Mention @${bot.username}: “whisper @username” or “whisper user_id”`,
        '• No recipient: first person other than you to open it reads it',
        '• Compose the secret privately',
        '• Needs Guest Mode in @BotFather',
        '',
        'Admin group whisper',
        `• Reply to a user and tag @${bot.username} with the text`,
        `• Or tag @${bot.username}, then text, then @username or user ID`,
        '• Posted in the group; only that user can open it',
        '',
        'Inline Mode is off. Enable it with /setinline in @BotFather.',
      ].join('\n'),
    );
  } catch (error) {
    logError('Could not check inline-mode configuration for whisper help:', error);
    await replyToMessage(
      message,
      [
        '🔒 Whisper Messages',
        '',
        '• Group: mention the bot with a recipient, compose privately',
        '• Admin: tag me in a reply, or add @username / user ID after the text',
        '• Needs Guest Mode in @BotFather',
      ].join('\n'),
    );
  }
}

let cachedBotIdentity = null;
async function getBotIdentity() {
  if (!cachedBotIdentity) {
    cachedBotIdentity = await api.getMe();
  }
  return cachedBotIdentity;
}

// Notify the admin about a group whisper. DM first; the group
// fallback is content-free and only used when the admin cannot
// be DM'd.
async function notifyGroupWhisperAdmin(message, text) {
  try {
    await api.sendMessage({ chat_id: message.from.id, text });
  } catch (error) {
    logError('Could not DM the admin about a group whisper:', error);
    await api.sendMessage({ chat_id: message.chat.id, text });
  }
}

// Admin = the bot admin, or an administrator/creator of this group.
// Fails closed when membership cannot be verified.
async function isGroupWhisperAdmin(message) {
  if (String(message.from.id) === String(ADMIN_USER_ID)) return true;
  try {
    const member = await api.getChatMember({
      chat_id: message.chat.id,
      user_id: message.from.id,
    });
    return isGroupAdministrator(member);
  } catch (error) {
    logError('Could not verify group admin status for a group whisper:', error);
    return false;
  }
}

// The recipient opens the whisper in the group via an ephemeral
// reveal, which needs the bot to be a group administrator.
async function isBotGroupAdministrator(chatId) {
  try {
    const bot = await getBotIdentity();
    const member = await api.getChatMember({
      chat_id: chatId,
      user_id: bot.id,
    });
    return isGroupAdministrator(member);
  } catch (error) {
    logError('Could not verify bot admin status for a group whisper:', error);
    return false;
  }
}

async function enrichGroupWhisperRecipient(recipient) {
  if (recipient.id && !isGenericRecipientName(recipient.name)) {
    return recipient;
  }
  const looked = await lookupRecipientFirstName(recipient);
  return {
    id: looked.id ?? recipient.id,
    username: looked.username ?? recipient.username,
    name: looked.firstName || recipient.name ||
      (recipient.username ? `@${recipient.username}` : `User ${recipient.id}`),
  };
}

// Store the whisper and post its group notice. The secret text is
// only in the database row; the group message has no content.
// On post failure the row is removed so no orphan can be opened.
async function createAndPostGroupWhisper({ chatId, senderId, recipient, content }) {
  const whisperId = await getSecureId();
  await db.insert(whispers).values({
    id: whisperId,
    mode: 'ephemeral',
    chatId,
    senderId,
    recipientId: recipient.id ?? null,
    recipientUsername: recipient.username ?? null,
    recipientName: recipient.name ?? null,
    inlineMessageId: null,
    everyone: false,
    messageText: content,
    mediaType: null,
    fileId: null,
    caption: null,
    advanced: false,
    opened: false,
    createdAt: Math.floor(Date.now() / 1000),
    openedAt: null,
  }).run();
  try {
    await postGroupWhisperNotice(api, {
      chatId,
      whisperId,
      recipientId: recipient.id,
      recipientUsername: recipient.username,
      recipientName: recipient.name,
    });
  } catch (error) {
    try {
      await db.delete(whispers).where(eq(whispers.id, whisperId)).run();
    } catch (cleanupError) {
      logError('Could not remove a group whisper whose notice failed:', cleanupError);
    }
    throw error;
  }
  await recordRecentWhisperRecipient(senderId, recipient);
  return whisperId;
}

function deleteWarning(deleted) {
  return deleted
    ? ''
    : '\n\n⚠️ I could not delete your message in the group.';
}

// Admin group whisper. The notice is posted in the group and only
// the recipient can open it:
// - tag the bot (or /whisper) while replying to a user, or
// - tag the bot, then text, then @username / user ID.
// With no text, the admin composes privately and the notice is
// posted in the group afterwards. Nothing is DM'd to the recipient.
async function handleGroupWhisperMessage(message, parsed) {
  if (!(await isGroupWhisperAdmin(message))) {
    // Explicit /whisper gets a short error; a plain mention from a
    // non-admin is normal chat and stays silent.
    if (parsed.trigger === 'command') {
      await replyToMessage(message, '❌ Admins only.');
      return true;
    }
    return false;
  }

  let recipient = null;
  if (message.reply_to_message) {
    const resolved = resolveReplyWhisperRecipient(message);
    if (!resolved.ok) {
      const deleted = await deleteWhisperTriggerMessage(api, message, logError);
      await notifyGroupWhisperAdmin(
        message,
        (resolved.reason === 'self'
          ? '❌ Whisper not posted.\n\n• Reply to someone else’s message.'
          : '❌ Whisper not posted.\n\n• I could not identify the original sender.') +
          deleteWarning(deleted),
      );
      return true;
    }
    recipient = resolved;
  } else if (parsed.recipient) {
    recipient = await enrichGroupWhisperRecipient(parsed.recipient);
  }

  const isSelf = recipient && (
    (recipient.id && String(recipient.id) === String(message.from.id)) ||
    (recipient.username &&
      recipient.username === message.from.username?.toLowerCase())
  );
  if (!recipient || parsed.invalidRecipient || isSelf) {
    const deleted = await deleteWhisperTriggerMessage(api, message, logError);
    await notifyGroupWhisperAdmin(
      message,
      (isSelf
        ? '❌ Whisper not posted.\n\n• Choose someone else as the recipient.'
        : '❌ Whisper not posted.\n\n' +
          '• Reply to a user and tag me, or\n' +
          '• Put @username or a user ID after the text') +
        deleteWarning(deleted),
    );
    return true;
  }

  if (!parsed.content) {
    return startGroupWhisperCompose(message, recipient);
  }

  const deleted = await deleteWhisperTriggerMessage(api, message, logError);
  if (!buildPrivateWhisperMessage(parsed.content)) {
    await notifyGroupWhisperAdmin(
      message,
      `❌ Whisper not posted.\n\n• Keep it under ${TELEGRAM_TEXT_LIMIT} characters.` +
        deleteWarning(deleted),
    );
    return true;
  }
  if (!(await isBotGroupAdministrator(message.chat.id))) {
    await notifyGroupWhisperAdmin(
      message,
      '❌ Whisper not posted.\n\n• Make me a group admin so only the recipient can open it.' +
        deleteWarning(deleted),
    );
    return true;
  }

  try {
    await createAndPostGroupWhisper({
      chatId: message.chat.id,
      senderId: message.from.id,
      recipient,
      content: parsed.content,
    });
  } catch (error) {
    logError('Could not post a group whisper:', error);
    await notifyGroupWhisperAdmin(
      message,
      '❌ Whisper not posted. Try again later.' + deleteWarning(deleted),
    );
    return true;
  }

  try {
    await api.sendMessage({
      chat_id: message.from.id,
      text: `✅ Whisper posted in the group.\n\nOnly ${recipient.name} can open it.` +
        deleteWarning(deleted),
    });
  } catch (error) {
    // The group notice is already visible; no fallback needed.
    logError('Group whisper posted, but the admin confirmation failed:', error);
  }
  return true;
}

async function startGroupWhisperCompose(message, recipient) {
  let existingState;
  try {
    existingState = await db.select()
      .from(whisperCreationState)
      .where(eq(whisperCreationState.userId, message.from.id))
      .get();
  } catch (error) {
    logError('Could not check the admin’s active whisper session:', error);
    const deleted = await deleteWhisperTriggerMessage(api, message, logError);
    await notifyGroupWhisperAdmin(
      message,
      '❌ Could not start the whisper. Try again later.' + deleteWarning(deleted),
    );
    return true;
  }
  if (existingState) {
    const deleted = await deleteWhisperTriggerMessage(api, message, logError);
    await notifyGroupWhisperAdmin(
      message,
      '⚠️ A whisper is already in progress.\n\nFinish it, or send /cancel privately.' +
        deleteWarning(deleted),
    );
    return true;
  }

  try {
    await setCreationState(
      message.from.id,
      GROUP_WHISPER_STAGE,
      message.chat.id,
      recipient.id,
      null,
      false,
      recipient.username,
    );
  } catch (error) {
    logError('Could not start a group whisper session:', error);
    const deleted = await deleteWhisperTriggerMessage(api, message, logError);
    await notifyGroupWhisperAdmin(
      message,
      '❌ Could not start the whisper. Try again later.' + deleteWarning(deleted),
    );
    return true;
  }

  const deleted = await deleteWhisperTriggerMessage(api, message, logError);
  try {
    await api.sendMessage({
      chat_id: message.from.id,
      text: [
        '🔒 Group Whisper',
        '',
        `• Recipient: ${recipient.name}`,
        '• Send the message here',
        '• /cancel to stop',
        '',
        'It will be posted in the group. Only they can open it.' +
          deleteWarning(deleted),
      ].join('\n'),
    });
  } catch (error) {
    logError('Could not DM the admin to compose a group whisper:', error);
    try {
      await clearCreationState(message.from.id);
    } catch (clearError) {
      logError('Could not clear a group whisper session after DM failure:', clearError);
    }
    await replyToMessage(
      message,
      '❌ I could not DM you.\n\nStart the bot privately, then try again.',
    );
  }
  return true;
}

// The admin's next private message is the whisper text. The notice
// is posted in the group for the stored recipient; the text itself
// is never sent to the group or DM'd to the recipient.
async function handleGroupWhisperCompositionMessage(message, state) {
  if (
    message.chat.type !== 'private' ||
    String(message.chat.id) !== String(message.from.id)
  ) return false;

  const expired =
    Math.floor(Date.now() / 1000) - Number(state.updatedAt) >= WHISPER_TTL_SECONDS;
  const hasRecipient = (Number.isSafeInteger(state.recipientId) &&
    state.recipientId > 0) || state.recipientUsername;
  if (expired || !state.chatId || !hasRecipient ||
      String(state.recipientId) === String(message.from.id)) {
    try {
      await clearCreationState(message.from.id);
    } catch (error) {
      logError('Could not clear an expired group whisper session:', error);
    }
    await replyToMessage(
      message,
      '❌ Session expired.\n\nTag me in the group to start again.',
    );
    return true;
  }

  const content = message.text;
  if (typeof content !== 'string' || !content.trim()) {
    await replyToMessage(message, 'Send the whisper as text.\n\n• /cancel to stop');
    return true;
  }
  if (!buildPrivateWhisperMessage(content)) {
    await replyToMessage(
      message,
      `❌ Too long.\n\n• Keep it under ${TELEGRAM_TEXT_LIMIT} characters\n• /cancel to stop`,
    );
    return true;
  }
  if (!(await isBotGroupAdministrator(state.chatId))) {
    await replyToMessage(
      message,
      '❌ Not posted.\n\n• Make me a group admin so only the recipient can open it\n• Then send the text again, or /cancel',
    );
    return true;
  }

  const recipient = await enrichGroupWhisperRecipient({
    id: state.recipientId,
    username: state.recipientUsername,
    name: null,
  });
  try {
    await createAndPostGroupWhisper({
      chatId: state.chatId,
      senderId: message.from.id,
      recipient,
      content: content.trim(),
    });
  } catch (error) {
    logError('Could not post a composed group whisper:', error);
    await replyToMessage(
      message,
      '❌ Whisper not posted.\n\n• Send the text again to retry\n• /cancel to stop',
    );
    return true;
  }

  try {
    await clearCreationState(message.from.id);
  } catch (error) {
    logError('Group whisper posted, but its session could not be cleared:', error);
    await replyToMessage(message, '⚠️ Send /cancel before your next message.');
    return true;
  }
  await replyToMessage(
    message,
    `✅ Whisper posted in the group.\n\nOnly ${recipient.name} can open it.`,
  );
  return true;
}

async function handleWhisperCreationMessage(message, state) {
  if (state.stage === GROUP_WHISPER_STAGE) {
    return handleGroupWhisperCompositionMessage(message, state);
  }
  if (state.stage !== 'guest_private_content') {
    await clearCreationState(message.from.id);
    await replyToMessage(
      message,
      '❌ Old session. Start a new whisper by mentioning the bot in a group.',
    );
    return true;
  }

  if (
    message.chat.type !== 'private' ||
    String(message.chat.id) !== String(message.from.id)
  ) return false;

  const content = message.text;
  if (typeof content !== 'string' || content.trim().length === 0 || content.length > TELEGRAM_TEXT_LIMIT) {
    await replyToMessage(
      message,
      `Send text only, up to ${TELEGRAM_TEXT_LIMIT} characters.`,
    );
    return true;
  }

  return handleGuestWhisperCompositionMessage(message, state, content);
}

export async function handleWhisperMessage(message) {
  if (!message?.chat?.id || !message.from?.id || message.from.is_bot) return false;
  try {
    await cleanupExpiredWhispers();
  } catch (error) {
    logError('Could not clean up expired whisper data:', error);
  }

  const { command, args } = getCommand(message.text ?? '');

  // Admin group whisper: tag the bot (or /whisper) in a reply, or
  // put @username / a user ID after the text. Posted in the group;
  // only the recipient can open it. Plain /whisper shows help.
  if (isGroupChat(message.chat) && typeof message.text === 'string' &&
      (command === '/whisper' || message.text.includes('@'))) {
    let parsed = null;
    try {
      parsed = parseGroupWhisperMessage(message, await getBotIdentity());
    } catch (error) {
      logError('Could not check for a group whisper trigger:', error);
    }
    if (parsed?.attempt &&
        (parsed.content || parsed.recipient || parsed.invalidRecipient ||
          message.reply_to_message)) {
      return handleGroupWhisperMessage(message, parsed);
    }
  }

  if (command === '/whisper') {
    await showWhisperHelp(message);
    return true;
  }

  if (command === '/help') {
    await showWhisperHelp(message);
    return true;
  }

  if (command === '/create') {
    await replyToMessage(
      message,
      '❌ /create is gone.\n\n• Mention me in the group: “whisper @username”\n• Compose the secret privately\n• Never put the secret in the group message',
    );
    return true;
  }

  if (command === '/start' && args[0]?.startsWith('wc_')) {
    await replyToMessage(
      message,
      '❌ Old session. Start a new whisper by mentioning the bot in a group.',
    );
    return true;
  }

  if (command === '/cancel') {
    let state;
    try {
      state = await db.select()
        .from(whisperCreationState)
        .where(eq(whisperCreationState.userId, message.from.id))
        .get();
      if (state?.whisperId) {
        const whisper = await db.select()
          .from(whispers)
          .where(and(
            eq(whispers.id, state.whisperId),
            eq(whispers.senderId, message.from.id),
          ))
          .get();
        await db.delete(whispers)
          .where(and(
            eq(whispers.id, state.whisperId),
            eq(whispers.senderId, message.from.id),
            inArray(whispers.mode, ['guest_composing', 'guest_ready']),
          ))
          .run();
        if (whisper?.inlineMessageId) {
          try {
            await editGuestWhisperStatus(whisper, 'Whisper cancelled.');
          } catch (editError) {
            logError('Could not mark a cancelled Guest Mode whisper:', editError);
          }
        }
      }
      await clearCreationState(message.from.id);
    } catch (error) {
      logError('Could not cancel whisper creation:', error);
      await replyToMessage(message, '❌ Could not cancel. Try again.');
      return true;
    }
    await replyToMessage(message, '✅ Cancelled.');
    return true;
  }

  if (command === '/start' && args[0]?.startsWith('wg_')) {
    const whisperId = args[0].slice(3);
    if (
      !/^[a-f0-9]{32}$/.test(whisperId) ||
      message.chat.type !== 'private' ||
      String(message.chat.id) !== String(message.from.id)
    ) {
      await replyToMessage(message, '❌ Invalid whisper link.');
      return true;
    }

    let state;
    let whisper;
    try {
      state = await db.select()
        .from(whisperCreationState)
        .where(eq(whisperCreationState.userId, message.from.id))
        .get();
      whisper = await db.select()
        .from(whispers)
        .where(and(
          eq(whispers.id, whisperId),
          eq(whispers.senderId, message.from.id),
        ))
        .get();
    } catch (error) {
      logError('Could not verify the Guest Mode whisper continuation:', error);
      await replyToMessage(message, '❌ Could not verify the session. Try again later.');
      return true;
    }

    if (
      !state ||
      state.stage !== 'guest_private_content' ||
      state.whisperId !== whisperId ||
      !whisper ||
      !['guest_composing', 'guest_ready'].includes(whisper.mode) ||
      Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
    ) {
      await replyToMessage(message, '❌ Session unavailable or expired.');
      return true;
    }

    if (whisper.mode === 'guest_composing') {
      try {
        await editGuestWhisperMessage(
          whisper,
          '🔒 Preparing…',
          { inline_keyboard: [] },
        );
      } catch (error) {
        logError('Could not update Guest Mode recipient access progress:', error);
        await replyToMessage(message, '❌ Could not update the group message. Try again later.');
        return true;
      }
    } else {
      try {
        await publishGuestWhisper(whisper);
      } catch (error) {
        logError('Could not retry publishing a Guest Mode whisper:', error);
        await replyToMessage(message, '⚠️ Text saved, but the group button failed. Try again.');
        return true;
      }
      try {
        await clearCreationState(message.from.id);
      } catch (error) {
        logError('The Guest Mode whisper was published, but its creation state could not be cleared:', error);
        await replyToMessage(message, '✅ Whisper ready in the group.\n\n⚠️ Send /cancel before starting another.');
        return true;
      }
      await replyToMessage(message, '✅ Whisper ready in the group.');
      return true;
    }

    await replyToMessage(
      message,
      '🔒 Send the whisper text here.\n\n• Max 4096 characters\n• The group sees only a notice and Read button\n• /cancel to stop',
    );
    return true;
  }

  if (command === '/start' && args[0]?.startsWith('we_')) {
    const whisperId = args[0].slice(3);
    if (
      !/^[a-f0-9]{32}$/.test(whisperId) ||
      message.chat.type !== 'private' ||
      String(message.chat.id) !== String(message.from.id)
    ) {
      await replyToMessage(message, '❌ Invalid whisper link.');
      return true;
    }

    let whisper;
    try {
      whisper = await db.select()
        .from(whispers)
        .where(eq(whispers.id, whisperId))
        .get();
    } catch (error) {
      logError('Could not retrieve a private group whisper:', error);
      await replyToMessage(message, '❌ Could not load this whisper. Try again later.');
      return true;
    }

    if (
      !whisper ||
      whisper.mode !== 'ephemeral' ||
      String(whisper.recipientId) !== String(message.from.id)
    ) {
      await replyToMessage(message, '❌ Unavailable, or not addressed to you.');
      return true;
    }

    if (
      Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS ||
      whisper.opened ||
      !whisper.messageText
    ) {
      await replyToMessage(message, '❌ Expired, or already read.');
      return true;
    }

    await api.sendRichMessage(withRichMessageButtons({
      chat_id: message.chat.id,
      text: '🔒 Private Whisper\n\nTap Read to view it once.',
      reply_markup: {
        inline_keyboard: [[{
          text: 'Read whisper',
          callback_data: `whisper:e:${whisperId}`,
        }]],
      },
    }));
    return true;
  }

  if (command === '/start' && args[0]?.startsWith('w_')) {
    const whisperId = args[0].slice(2);
    if (!/^[a-f0-9]{32}$/.test(whisperId) || message.chat.type !== 'private') {
      await replyToMessage(message, '❌ Invalid link, or not a private chat.');
      return true;
    }

    let whisper;
    try {
      whisper = await db.select().from(whispers).where(eq(whispers.id, whisperId)).get();
    } catch (error) {
      logError('Could not retrieve a non-ephemeral whisper:', error);
      await replyToMessage(message, '❌ Could not load this whisper. Try again later.');
      return true;
    }

    if (!whisper || !['inline', 'inline_pending'].includes(whisper.mode) ||
        String(whisper.recipientId) !== String(message.from.id) ||
        String(message.chat.id) !== String(message.from.id)) {
      await replyToMessage(message, '❌ Unavailable, or not addressed to you.');
      return true;
    }

    if (whisper.mode === 'inline_pending') {
      if (
        Number.isFinite(Number(whisper.createdAt)) &&
        Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
      ) {
        try {
          await db.delete(whispers).where(eq(whispers.id, whisper.id)).run();
        } catch (error) {
          logError('Could not delete an expired inline whisper draft:', error);
        }
        await replyToMessage(message, '❌ Link expired. Ask the sender to share it again.');
        return true;
      }

      try {
        const result = await db.update(whispers)
          .set({ mode: 'inline' })
          .where(and(
            eq(whispers.id, whisper.id),
            eq(whispers.senderId, whisper.senderId),
            eq(whispers.mode, 'inline_pending'),
          ))
          .run();
        if (result.rowsAffected !== 1) {
          whisper = await db.select()
            .from(whispers)
            .where(eq(whispers.id, whisper.id))
            .get();
          if (!whisper || whisper.mode !== 'inline') {
            await replyToMessage(message, '❌ Unavailable. Ask the sender to share it again.');
            return true;
          }
        } else {
          whisper.mode = 'inline';
        }
      } catch (error) {
        logError('Could not preserve a selected non-ephemeral whisper:', error);
        await replyToMessage(message, '❌ Could not save this whisper. Ask the sender to share it again.');
        return true;
      }
    }

    const revealed = buildPrivateWhisperMessage(
      whisper.messageText ?? '',
      `From user ${whisper.senderId}.`,
    );
    await replyToMessage(
      message,
      revealed?.text ?? '❌ This whisper is empty.',
      revealed?.entities,
    );
    return true;
  }

  if (command.startsWith('/')) return false;

  let state;
  try {
    state = await db.select()
      .from(whisperCreationState)
      .where(eq(whisperCreationState.userId, message.from.id))
      .get();
  } catch (error) {
    logError('Could not check whisper creation state:', error);
    await replyToMessage(message, '❌ Could not check your session. Message not processed.');
    return true;
  }

  if (!state) return false;
  return handleWhisperCreationMessage(message, state);
}

export async function handleWhisperPrivateContinuation(message) {
  if (
    message?.chat?.type !== 'private' ||
    !message.chat.id ||
    !message.from?.id ||
    message.from.is_bot
  ) return false;

  const { command, args } = getCommand(message.text ?? '');
  if (
    command === '/start' &&
    (args[0]?.startsWith('we_') ||
      args[0]?.startsWith('wg_'))
  ) {
    return handleWhisperMessage(message);
  }
  if (command.startsWith('/') && command !== '/cancel') return false;

  const state = await db.select()
    .from(whisperCreationState)
    .where(eq(whisperCreationState.userId, message.from.id))
    .get();
  if (!['guest_private_content', GROUP_WHISPER_STAGE].includes(state?.stage)) return false;

  return handleWhisperMessage(message);
}

function createInstructionResult() {
  return {
    type: 'article',
    id: 'whisper-help',
    title: 'Create an inline whisper',
    description: 'Message (max 200 chars). Recipient optional.',
    input_message_content: {
      message_text: '🔒 Inline whisper\n\n• @YourBotUsername your message\n• Add @username or a user ID to restrict it\n• No recipient: first person to tap Read opens it once',
    },
  };
}

async function getInlineWhisperRecipientName(recipientUsername, recipientId) {
  const looked = await lookupRecipientFirstName({
    id: recipientId,
    username: recipientUsername,
  });
  return {
    userId: looked.id ?? recipientId,
    firstName: looked.firstName,
    displayName: looked.firstName ||
      (recipientUsername ? `@${recipientUsername}` : `User ${recipientId}`),
  };
}

export async function handleWhisperInlineQuery(query) {
  if (!query?.id || !query.from?.id || query.from.is_bot) return;

  const queryText = query.query?.trim() ?? '';
  if (queryText.length > INLINE_QUERY_LIMIT) {
    await api.answerInlineQuery({
      inline_query_id: query.id,
      results: [],
      cache_time: 0,
      is_personal: true,
    });
    return;
  }

  const match = /^([\s\S]*\S)\s+(?:@([A-Za-z][A-Za-z0-9_]{4,31})|([1-9]\d{0,15}))$/.exec(queryText);
  const isOpenWhisper = !match;
  const messageText = (match?.[1] ?? queryText).trim();
  const recipientId = match?.[3] && Number.isSafeInteger(Number(match[3]))
    ? Number(match[3])
    : null;
  const recipientUsername = match?.[2]?.toLowerCase() ?? null;
  if (!messageText || [...messageText].length > CALLBACK_ALERT_TEXT_LIMIT ||
      (!isOpenWhisper && !recipientUsername && recipientId === null)) {
    await api.answerInlineQuery({
      inline_query_id: query.id,
      results: [createInstructionResult()],
      cache_time: 0,
      is_personal: true,
    });
    return;
  }

  let bot;
  const resultRows = [];
  try {
    bot = await api.getMe();
    if (bot.supports_inline_queries !== true || !bot.username) {
      await api.answerInlineQuery({
        inline_query_id: query.id,
        results: [createInstructionResult()],
        cache_time: 0,
        is_personal: true,
      });
      return;
    }

    let recipient = { userId: recipientId, firstName: null, displayName: null };
    if (!isOpenWhisper) {
      recipient = await getInlineWhisperRecipientName(recipientUsername, recipientId);
    }
    await cleanupExpiredWhispers();

    // First result: anyone (open) or the typed @recipient / ID.
    // When no recipient is typed, recent recipients follow, like
    // PsstRobot: pick one and only they can open the whisper.
    const targets = [{
      recipientId: isOpenWhisper || recipientUsername ? null : recipientId,
      recipientUsername,
      recipientName: isOpenWhisper ? null : recipient.displayName,
      displayId: recipient.userId,
      callbackRecipientId: recipientId,
      everyone: isOpenWhisper,
    }];
    if (isOpenWhisper) {
      for (const recent of await getRecentWhisperRecipients(query.from.id)) {
        targets.push({
          recipientId: recent.id,
          recipientUsername: recent.id ? null : recent.username,
          recipientName: recent.name,
          displayId: recent.id,
          callbackRecipientId: recent.id,
          everyone: false,
        });
      }
    }

    for (const target of targets) {
      const whisperId = await getSecureId();
      await db.insert(whispers).values({
        id: whisperId,
        mode: 'inline_pending',
        senderId: query.from.id,
        recipientId: target.recipientId,
        recipientUsername: target.recipientUsername,
        recipientName: target.recipientName,
        everyone: target.everyone,
        messageText,
        mediaType: null,
        fileId: null,
        caption: null,
        advanced: false,
        opened: false,
        createdAt: Math.floor(Date.now() / 1000),
        openedAt: null,
        chatId: null,
      }).run();
      resultRows.push({ whisperId, ...target });
    }
  } catch (error) {
    logError('Could not prepare inline whisper results:', error);
    await api.answerInlineQuery({
      inline_query_id: query.id,
      results: [],
      cache_time: 0,
      is_personal: true,
    });
    return;
  }

  const results = resultRows.map((row) => {
    const name = row.recipientName ?? 'the recipient';
    const html = row.everyone
      ? '<p>🔒 A whisper to anyone.</p><p>First person other than the sender to tap Read opens it once.</p>'
      : `<p>🔒 A whisper for ${row.displayId
        ? `<a href="tg://user?id=${escapeRichMessageHtml(row.displayId)}">${escapeRichMessageHtml(name)}</a>`
        : escapeRichMessageHtml(name)}.</p><p>Only they can open it.</p>`;
    return {
      type: 'article',
      id: row.whisperId,
      title: row.everyone ? 'A whisper to anyone' : `A whisper to ${name}`,
      description: row.everyone
        ? 'First person other than you to tap Read opens it once.'
        : `Only ${name} can open this whisper.`,
      input_message_content: {
        rich_message: createRichMessageWithButtons(
          { html },
          {
            inline_keyboard: [[{
              text: '🔒 Read',
              callback_data: row.callbackRecipientId
                ? `whisper:i:${row.whisperId}:${row.callbackRecipientId}`
                : `whisper:i:${row.whisperId}`,
            }]],
          },
        ),
      },
    };
  });

  try {
    await api.answerInlineQuery({
      inline_query_id: query.id,
      results,
      cache_time: 0,
      is_personal: true,
    });
  } catch (error) {
    logError('Could not answer the inline whisper query:', error);
    for (const row of resultRows) {
      try {
        await db.delete(whispers).where(eq(whispers.id, row.whisperId)).run();
      } catch (cleanupError) {
        logError('Could not remove a whisper whose inline result was not delivered:', cleanupError);
      }
    }
    throw error;
  }
}

export async function handleWhisperChosenInlineResult(chosenResult) {
  const whisperId = chosenResult?.result_id;
  const senderId = chosenResult?.from?.id;
  if (!/^[a-f0-9]{32}$/.test(whisperId ?? '') || !senderId) return;

  try {
    await cleanupExpiredWhispers();
    const whisper = await db.select()
      .from(whispers)
      .where(and(
        eq(whispers.id, whisperId),
        eq(whispers.senderId, senderId),
      ))
      .get();
    const update = await db.update(whispers)
      .set({ mode: 'inline' })
      .where(and(
        eq(whispers.id, whisperId),
        eq(whispers.senderId, senderId),
        eq(whispers.mode, 'inline_pending'),
      ))
      .run();
    if (update.rowsAffected === 1 && whisper && !whisper.everyone) {
      await recordRecentWhisperRecipient(senderId, {
        id: whisper.recipientId,
        username: whisper.recipientUsername,
        name: whisper.recipientName,
      });
    }
  } catch (error) {
    logError('Could not preserve a selected non-ephemeral whisper:', error);
  }
}

export async function handleInlineWhisperCallback(callbackQuery) {
  const match = /^whisper:i:([a-f0-9]{32})(?::([1-9]\d{0,15}))?$/.exec(callbackQuery.data ?? '');
  if (!match || !callbackQuery.from?.id) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Invalid Read button.',
      show_alert: true,
    });
    return;
  }

  let whisper;
  try {
    whisper = await db.select()
      .from(whispers)
      .where(eq(whispers.id, match[1]))
      .get();
  } catch (error) {
    logError('Could not retrieve a non-ephemeral whisper:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not load this whisper. Try again later.',
      show_alert: true,
    });
    return;
  }

  if (!whisper || !['inline', 'inline_pending'].includes(whisper.mode)) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'This whisper is unavailable.',
      show_alert: true,
    });
    return;
  }

  const isOpenWhisper = Boolean(whisper.everyone);
  const isSenderPreview = isOpenWhisper &&
    String(whisper.senderId) === String(callbackQuery.from.id);
  if ((whisper.opened || !whisper.messageText) && !isSenderPreview) {
    if (whisper.opened && whisper.recipientId !== null && callbackQuery.inline_message_id) {
      try {
        await api.editMessageText({
          inline_message_id: callbackQuery.inline_message_id,
          rich_message: {
            blocks: getWhisperReadNoticeBlocks(
              whisper.recipientId,
              whisper.recipientName,
            ),
          },
        });
      } catch (error) {
        logError('Could not update the inline whisper with its reader:', error);
      }
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already opened.',
      show_alert: true,
    });
    return;
  }

  if (
    Number.isFinite(Number(whisper.createdAt)) &&
    Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
  ) {
    try {
      await db.delete(whispers)
        .where(and(
          eq(whispers.id, whisper.id),
          eq(whispers.mode, whisper.mode),
        ))
        .run();
    } catch (error) {
      logError('Could not delete an expired non-ephemeral whisper:', error);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'This whisper has expired.',
      show_alert: true,
    });
    return;
  }

  const targetId = match[2];
  const isIntendedRecipient = isOpenWhisper
    ? targetId === undefined &&
      whisper.recipientUsername === null &&
      (whisper.recipientId === null || isSenderPreview)
    : whisper.recipientUsername
      ? targetId === undefined &&
        callbackQuery.from.username?.toLowerCase() === whisper.recipientUsername.toLowerCase()
        : targetId !== undefined &&
          String(callbackQuery.from.id) === targetId &&
          (whisper.recipientId === null || String(whisper.recipientId) === targetId);
  if (!isIntendedRecipient) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Not addressed to you.',
      show_alert: true,
    });
    return;
  }

  if (!whisper.messageText) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already opened.',
      show_alert: true,
    });
    return;
  }

  if ([...whisper.messageText].length > CALLBACK_ALERT_TEXT_LIMIT) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Too long for a read popup.',
      show_alert: true,
    });
    return;
  }

  if (isSenderPreview) {
    await showOpenWhisperToSender(callbackQuery, whisper.messageText, false);
    return;
  }

  if (whisper.mode === 'inline_pending') {
    try {
      const result = await db.update(whispers)
        .set({ mode: 'inline' })
        .where(and(
          eq(whispers.id, whisper.id),
          eq(whispers.mode, 'inline_pending'),
        ))
        .run();
      if (result.rowsAffected !== 1) {
        const current = await db.select()
          .from(whispers)
          .where(eq(whispers.id, whisper.id))
          .get();
        if (!current || current.mode !== 'inline') {
          await api.answerCallbackQuery({
            callback_query_id: callbackQuery.id,
            text: 'This whisper is unavailable.',
            show_alert: true,
          });
          return;
        }
      }
    } catch (error) {
      logError('Could not preserve a read non-ephemeral whisper:', error);
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'Could not load this whisper. Try again later.',
        show_alert: true,
      });
      return;
    }
  }

  const previousRecipientId = whisper.recipientId;
  const previousRecipientName = whisper.recipientName;
  const readerName = getWhisperReaderName(callbackQuery.from);
  let claim;
  const claimConditions = [
    eq(whispers.id, whisper.id),
    eq(whispers.mode, 'inline'),
    eq(whispers.opened, false),
  ];
  if (isOpenWhisper) {
    claimConditions.push(eq(whispers.everyone, true), isNull(whispers.recipientId));
  } else {
    claimConditions.push(eq(whispers.everyone, false));
    if (whisper.recipientId !== null) {
      claimConditions.push(eq(whispers.recipientId, callbackQuery.from.id));
    } else if (whisper.recipientUsername !== null) {
      claimConditions.push(eq(whispers.recipientUsername, whisper.recipientUsername));
    } else {
      claimConditions.push(isNull(whispers.recipientId), isNull(whispers.recipientUsername));
    }
  }
  try {
    claim = await db.update(whispers)
      .set({
        opened: true,
        openedAt: Math.floor(Date.now() / 1000),
        recipientId: callbackQuery.from.id,
        recipientName: readerName,
      })
      .where(and(...claimConditions))
      .run();
  } catch (error) {
    logError('Could not claim a non-ephemeral whisper for one-time reading:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not load this whisper. Try again later.',
      show_alert: true,
    });
    return;
  }

  if (claim.rowsAffected !== 1) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already opened.',
      show_alert: true,
    });
    return;
  }

  whisper.recipientId = callbackQuery.from.id;
  whisper.recipientName = readerName;
  try {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: whisper.messageText,
      show_alert: true,
    });
  } catch (error) {
    logError('Could not display a non-ephemeral whisper read popup:', error);
    try {
      const resetConditions = [
        eq(whispers.id, whisper.id),
        eq(whispers.opened, true),
        eq(whispers.recipientId, callbackQuery.from.id),
      ];
      if (isOpenWhisper) {
        resetConditions.push(
          eq(whispers.everyone, true),
          eq(whispers.recipientId, callbackQuery.from.id),
        );
      }
      await db.update(whispers)
        .set({
          opened: false,
          openedAt: null,
          recipientId: previousRecipientId,
          recipientName: previousRecipientName,
        })
        .where(and(...resetConditions))
        .run();
    } catch (resetError) {
      logError('Could not reset an undelivered non-ephemeral whisper claim:', resetError);
    }
    return;
  }

  if (callbackQuery.inline_message_id) {
    try {
      await api.editMessageText({
        inline_message_id: callbackQuery.inline_message_id,
        rich_message: {
          blocks: getWhisperReadNoticeBlocks(callbackQuery.from.id, readerName),
        },
      });
    } catch (error) {
      logError('The whisper was read, but its reader could not be shown in the inline message:', error);
    }
  }

  try {
    await db.update(whispers)
      .set({ messageText: null })
      .where(and(
        eq(whispers.id, whisper.id),
        eq(whispers.opened, true),
      ))
      .run();
  } catch (error) {
    logError('The non-ephemeral whisper was shown, but its stored text could not be cleared:', error);
  }
}

export async function handleEphemeralWhisperCallback(callbackQuery) {
  const match = /^whisper:e:([a-f0-9]{32})$/.exec(callbackQuery.data ?? '');
  if (!match || !callbackQuery.from?.id || !callbackQuery.message?.chat?.id) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Invalid whisper button.',
      show_alert: true,
    });
    return;
  }

  let whisper;
  try {
    whisper = await db.select()
      .from(whispers)
      .where(eq(whispers.id, match[1]))
      .get();
  } catch (error) {
    logError('Could not retrieve an ephemeral whisper:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not load this whisper. Try again later.',
      show_alert: true,
    });
    return;
  }

  // Only the intended recipient can open it: by user ID, or by
  // username when the whisper was addressed by tag. The sender
  // can never open their own whisper.
  const isRecipient = whisper &&
    String(whisper.senderId) !== String(callbackQuery.from.id) &&
    (whisper.recipientId !== null
      ? String(whisper.recipientId) === String(callbackQuery.from.id)
      : Boolean(whisper.recipientUsername) &&
        callbackQuery.from.username?.toLowerCase() ===
          whisper.recipientUsername.toLowerCase());
  if (
    !whisper ||
    whisper.mode !== 'ephemeral' ||
    !isRecipient ||
    !(
      (isGroupChat(callbackQuery.message.chat) &&
        String(whisper.chatId) === String(callbackQuery.message.chat.id)) ||
      (callbackQuery.message.chat.type === 'private' &&
        String(callbackQuery.message.chat.id) === String(callbackQuery.from.id))
    )
  ) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Unavailable, or not addressed to you.',
      show_alert: true,
    });
    return;
  }

  if (
    Number.isFinite(Number(whisper.createdAt)) &&
    Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
  ) {
    try {
      await db.delete(whispers).where(eq(whispers.id, whisper.id)).run();
    } catch (error) {
      logError('Could not delete an expired ephemeral whisper:', error);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'This whisper has expired.',
      show_alert: true,
    });
    return;
  }

  if (whisper.opened || !whisper.messageText) {
    if (whisper.opened && whisper.recipientId !== null) {
      try {
        await editWhisperReadNotice(
          callbackQuery,
          whisper.recipientId,
          whisper.recipientName,
        );
      } catch (error) {
        logError('Could not update the ephemeral whisper with its reader:', error);
      }
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already revealed.',
      show_alert: true,
    });
    return;
  }

  let bot;
  try {
    bot = await api.getMe();
    const membership = await api.getChatMember({
      chat_id: whisper.chatId,
      user_id: bot.id,
    });
    if (!isGroupAdministrator(membership)) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'The bot must stay a group admin to reveal this.',
        show_alert: true,
      });
      return;
    }
  } catch (error) {
    logError('Could not verify bot permissions before revealing an ephemeral whisper:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not verify permissions. Not revealed.',
      show_alert: true,
    });
    return;
  }

  const previousRecipientId = whisper.recipientId;
  const previousRecipientName = whisper.recipientName;
  const readerName = getWhisperReaderName(callbackQuery.from);
  const claimConditions = [
    eq(whispers.id, whisper.id),
    eq(whispers.mode, 'ephemeral'),
    eq(whispers.opened, false),
  ];
  if (whisper.recipientId !== null) {
    claimConditions.push(eq(whispers.recipientId, callbackQuery.from.id));
  } else {
    claimConditions.push(
      isNull(whispers.recipientId),
      eq(whispers.recipientUsername, whisper.recipientUsername),
    );
  }
  let claim;
  try {
    claim = await db.update(whispers)
      .set({
        opened: true,
        openedAt: Math.floor(Date.now() / 1000),
        recipientId: callbackQuery.from.id,
        recipientName: readerName,
      })
      .where(and(...claimConditions))
      .run();
  } catch (error) {
    logError('Could not claim an ephemeral whisper for one-time reveal:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not reveal. Try again later.',
      show_alert: true,
    });
    return;
  }

  if (claim.rowsAffected !== 1) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already revealed.',
      show_alert: true,
    });
    return;
  }

  const revealed = buildPrivateWhisperMessage(whisper.messageText);
  try {
    await api.sendMessage({
      chat_id: callbackQuery.message.chat.id,
      text: revealed?.text ?? whisper.messageText,
      ...(revealed?.entities ? { entities: revealed.entities } : {}),
      ephemeral_message_parameters: {
        callback_query_id: callbackQuery.id,
      },
    });
  } catch (error) {
    logError('Could not send the ephemeral group whisper reveal:', error);
    try {
      await db.update(whispers)
        .set({
          opened: false,
          openedAt: null,
          recipientId: previousRecipientId,
          recipientName: previousRecipientName,
        })
        .where(and(
          eq(whispers.id, whisper.id),
          eq(whispers.recipientId, callbackQuery.from.id),
          eq(whispers.opened, true),
        ))
        .run();
    } catch (resetError) {
      logError('Could not reset an undelivered ephemeral whisper claim:', resetError);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not deliver privately. Nothing was posted publicly.',
      show_alert: true,
    });
    return;
  }

  try {
    await db.update(whispers)
      .set({ messageText: null })
      .where(and(
        eq(whispers.id, whisper.id),
        eq(whispers.opened, true),
      ))
      .run();
  } catch (error) {
    logError('The ephemeral whisper was revealed, but its stored text could not be cleared:', error);
  }

  try {
    await editWhisperReadNotice(
      callbackQuery,
      callbackQuery.from.id,
      readerName,
    );
  } catch (error) {
    logError('The ephemeral whisper was revealed, but its reader could not be shown:', error);
  }

  try {
    await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
  } catch (error) {
    logError('Ephemeral group whisper was revealed, but the callback could not be acknowledged:', error);
  }
}

export async function handleGuestWhisperCallback(callbackQuery) {
  const match = /^whisper:g:([a-f0-9]{32})$/.exec(callbackQuery.data ?? '');
  if (
    !match ||
    !callbackQuery.from?.id ||
    callbackQuery.from.is_bot ||
    !callbackQuery.inline_message_id ||
    callbackQuery.message
  ) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Invalid or forwarded Read button.',
      show_alert: true,
    });
    return;
  }

  let whisper;
  try {
    whisper = await db.select()
      .from(whispers)
      .where(eq(whispers.id, match[1]))
      .get();
  } catch (error) {
    logError('Could not retrieve a Guest Mode whisper:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not load this whisper. Try again later.',
      show_alert: true,
    });
    return;
  }

  const isFirstOpenerWhisper = Boolean(whisper?.everyone);
  // The sender can never reveal their own whisper, including
  // first-opener whispers. Recipient verification below is kept as
  // the second, independent condition on every reveal.
  const isSender = whisper &&
    String(whisper.senderId) === String(callbackQuery.from.id);
  const canOpenForRecipient = !isSender && (isFirstOpenerWhisper
    ? whisper.recipientId === null
    : String(whisper?.recipientId) === String(callbackQuery.from.id));
  if (
    !whisper ||
    whisper.mode !== 'guest_ready' ||
    !canOpenForRecipient ||
    whisper.inlineMessageId !== callbackQuery.inline_message_id
  ) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Unavailable, or not addressed to you.',
      show_alert: true,
    });
    return;
  }

  if (
    Math.floor(Date.now() / 1000) - Number(whisper.createdAt) >= WHISPER_TTL_SECONDS
  ) {
    try {
      await db.delete(whispers)
        .where(and(
          eq(whispers.id, whisper.id),
          eq(whispers.mode, 'guest_ready'),
        ))
        .run();
    } catch (error) {
      logError('Could not delete an expired Guest Mode whisper:', error);
    }
    try {
      await editGuestWhisperStatus(whisper, 'This whisper has expired.');
    } catch (error) {
      logError('Could not remove the expired Guest Mode whisper button:', error);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'This whisper has expired.',
      show_alert: true,
    });
    return;
  }


  if (whisper.opened || !whisper.messageText) {
    try {
      if (whisper.opened && whisper.recipientId !== null) {
        await editGuestWhisperRichMessage(
          whisper,
          getWhisperReadNoticeBlocks(whisper.recipientId, whisper.recipientName),
        );
      } else {
        await editGuestWhisperStatus(whisper, '✅ Whisper read.');
      }
    } catch (error) {
      logError('Could not remove the already-opened Guest Mode whisper button:', error);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already opened.',
      show_alert: true,
    });
    return;
  }

  let claim;
  const claimConditions = [
    eq(whispers.id, whisper.id),
    eq(whispers.senderId, whisper.senderId),
    eq(whispers.mode, 'guest_ready'),
    eq(whispers.opened, false),
  ];
  if (isFirstOpenerWhisper) {
    claimConditions.push(eq(whispers.everyone, true), isNull(whispers.recipientId));
  } else {
    claimConditions.push(
      eq(whispers.everyone, false),
      eq(whispers.recipientId, callbackQuery.from.id),
    );
  }
  const previousRecipientName = whisper.recipientName;
  const readerName = getWhisperReaderName(callbackQuery.from);
  try {
    claim = await db.update(whispers)
      .set({
        opened: true,
        openedAt: Math.floor(Date.now() / 1000),
        recipientId: callbackQuery.from.id,
        recipientName: readerName,
      })
      .where(and(...claimConditions))
      .run();
  } catch (error) {
    logError('Could not claim a Guest Mode whisper for one-time reveal:', error);
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not reveal. Try again later.',
      show_alert: true,
    });
    return;
  }

  if (claim.rowsAffected !== 1) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Already opened.',
      show_alert: true,
    });
    return;
  }

  whisper.recipientId = callbackQuery.from.id;
  whisper.recipientName = readerName;
  try {
    await api.sendMessage({
      text: whisper.messageText,
      ephemeral_message_parameters: {
        callback_query_id: callbackQuery.id,
      },
    });
  } catch (error) {
    logError('Could not send the private Guest Mode whisper reveal:', error);
    if (!isDefiniteTelegramRejection(error)) {
      // Ambiguous outcome (timeout/network): the reveal may have
      // been delivered. Keep the claim (at-most-once), clear the
      // stored secret, and remove the group button. Never reset.
      try {
        await db.update(whispers)
          .set({ messageText: null })
          .where(and(
            eq(whispers.id, whisper.id),
            eq(whispers.opened, true),
            eq(whispers.recipientId, callbackQuery.from.id),
          ))
          .run();
      } catch (clearError) {
        logError('Could not clear Guest Mode whisper text after ambiguous reveal:', clearError);
      }
      try {
        await editGuestWhisperRichMessage(
          whisper,
          getWhisperReadNoticeBlocks(callbackQuery.from.id, readerName),
        );
      } catch (editError) {
        logError('Could not remove Guest Mode whisper button after ambiguous reveal:', editError);
      }
      try {
        await api.answerCallbackQuery({
          callback_query_id: callbackQuery.id,
          text: 'Delivery unconfirmed. It cannot be opened again.',
          show_alert: true,
        });
      } catch (answerError) {
        logError('Could not acknowledge ambiguous Guest Mode reveal:', answerError);
      }
      return;
    }
    try {
      const resetConditions = [
        eq(whispers.id, whisper.id),
        eq(whispers.opened, true),
        eq(whispers.recipientId, callbackQuery.from.id),
      ];
      if (isFirstOpenerWhisper) {
        resetConditions.push(eq(whispers.everyone, true));
      }
      await db.update(whispers)
        .set({
          opened: false,
          openedAt: null,
          ...(isFirstOpenerWhisper ? { recipientId: null } : {}),
          recipientName: previousRecipientName,
        })
        .where(and(...resetConditions))
        .run();
    } catch (resetError) {
      logError('Could not reset an undelivered Guest Mode whisper claim:', resetError);
    }
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Could not deliver privately. Nothing was posted in the group.',
      show_alert: true,
    });
    return;
  }

  try {
    await db.update(whispers)
      .set({ messageText: null })
      .where(and(
        eq(whispers.id, whisper.id),
        eq(whispers.opened, true),
      ))
      .run();
  } catch (error) {
    logError('The Guest Mode whisper was revealed, but its stored text could not be cleared:', error);
  }

  try {
    await editGuestWhisperRichMessage(
      whisper,
      getWhisperReadNoticeBlocks(callbackQuery.from.id, readerName),
    );
  } catch (error) {
    logError('The Guest Mode whisper was revealed, but its group button could not be removed:', error);
  }

  try {
    await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
  } catch (error) {
    logError('The Guest Mode whisper was revealed, but its callback could not be acknowledged:', error);
  }
}
