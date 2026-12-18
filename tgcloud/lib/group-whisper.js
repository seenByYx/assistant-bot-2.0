// Group whispers.
//
// The whisper is posted in the group as a notice with a Read
// button. Only the intended recipient can open it; the secret text
// is never in the group message and never DM'd.
//
// Recipient forms (admin, in a group):
// - Tag the bot while replying to a user's message:
//     (reply) @Bot secret text
//   Only the replied-to user can open it.
// - Tag the bot and put a tag or user ID after the text:
//     @Bot secret text @username
//     @Bot secret text 123456789
//   Only that user can open it.
// - /whisper works the same way as tagging the bot.
// - With no secret text, the admin composes it in the private bot
//   chat and the notice is then posted in the group.
//
// This module is pure/injectable (no SDK import) so parsing,
// recipient resolution and notice posting can be unit-tested
// outside Telegram's runtime.

export const GROUP_WHISPER_STAGE = 'group_private_content';

const TELEGRAM_TEXT_LIMIT = 4096;
const HEADER = '🔒 Private Whisper';
const DEFAULT_INTRO = 'You received a message from an admin.';

function isGroupChat(chat) {
  return chat?.type === 'group' || chat?.type === 'supergroup';
}

function getRecipientName(sender) {
  const name = [sender.first_name, sender.last_name]
    .filter(Boolean)
    .join(' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const display = name || (sender.username ? `@${sender.username}` : `User ${sender.id}`);
  return [...display].slice(0, 64).join('');
}

// Resolve the recipient from the replied-to message only.
// Rejects messages with no valid human sender: service messages,
// anonymous-admin / channel posts (sender_chat set, or a bot
// sender), and replies to the admin's own message.
export function resolveReplyWhisperRecipient(message) {
  const original = message?.reply_to_message;
  const sender = original?.from;
  if (
    !original ||
    original.sender_chat ||
    !sender ||
    sender.is_bot ||
    !Number.isSafeInteger(sender.id) ||
    sender.id <= 0
  ) {
    return { ok: false, reason: 'no_sender' };
  }
  if (String(sender.id) === String(message?.from?.id)) {
    return { ok: false, reason: 'self' };
  }
  return {
    ok: true,
    id: sender.id,
    username: sender.username?.toLowerCase() ?? null,
    name: getRecipientName(sender),
  };
}

function removeSpans(text, spans) {
  let result = text;
  for (const [start, end] of [...spans].sort((a, b) => b[0] - a[0])) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

// Parse a possible group whisper trigger. `bot` is { id, username }.
// Returns null when the message is not addressed to this bot.
// Otherwise returns:
//   {
//     trigger: 'command' | 'mention',
//     attempt: boolean,   // looks like a whisper, not normal chat
//     content: string,    // secret text, '' when composing privately
//     recipient: { id, username, name } | null,
//     invalidRecipient: boolean,
//   }
// recipient is null when it must come from the replied-to message
// (reply takes precedence over a trailing tag/ID, which then stays
// part of the content) or when none was given.
export function parseGroupWhisperMessage(message, bot) {
  if (!isGroupChat(message?.chat) || typeof message.text !== 'string') {
    return null;
  }
  if (!bot?.username) return null;
  const text = message.text;
  const botUsername = bot.username.toLowerCase();
  const spans = [];
  let trigger = null;

  const commandMatch = /^\s*\/whisper(?:@(\w+))?(?=\s|$)/i.exec(text);
  if (commandMatch) {
    if (commandMatch[1] && commandMatch[1].toLowerCase() !== botUsername) {
      return null; // command for another bot
    }
    trigger = 'command';
    spans.push([commandMatch.index, commandMatch.index + commandMatch[0].length]);
  } else {
    const mentionEntity = message.entities?.find((entity) =>
      (entity.type === 'mention' &&
        text.slice(entity.offset, entity.offset + entity.length)
          .toLowerCase() === `@${botUsername}`) ||
      (entity.type === 'text_mention' && entity.user?.id === bot.id));
    if (mentionEntity) {
      trigger = 'mention';
      spans.push([
        mentionEntity.offset,
        mentionEntity.offset + mentionEntity.length,
      ]);
    } else {
      const mentionMatch = new RegExp(
        `@${botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
        'i',
      ).exec(text);
      if (!mentionMatch) return null;
      trigger = 'mention';
      spans.push([
        mentionMatch.index,
        mentionMatch.index + mentionMatch[0].length,
      ]);
    }
  }

  const hasReply = Boolean(message.reply_to_message);
  let recipient = null;
  let invalidRecipient = false;

  // Trailing recipient: a selected user mention, @username, or ID
  // after the text. Skipped when replying: the replied-to user is
  // the recipient and the trailing text stays in the content.
  if (!hasReply) {
    const trimmedEnd = text.trimEnd().length;
    const mentionRecipient = message.entities?.find((entity) =>
      entity.type === 'text_mention' &&
      entity.offset + entity.length === trimmedEnd &&
      entity.user &&
      entity.user.id !== bot.id);
    if (mentionRecipient) {
      recipient = {
        id: mentionRecipient.user.id,
        username: mentionRecipient.user.username?.toLowerCase() ?? null,
        name: getRecipientName(mentionRecipient.user),
      };
      spans.push([
        mentionRecipient.offset,
        mentionRecipient.offset + mentionRecipient.length,
      ]);
    } else {
      const trailing = /\s(?:@([A-Za-z][A-Za-z0-9_]{4,31})|([1-9]\d{0,15}))\s*$/
        .exec(text);
      if (trailing) {
        const tokenStart = trailing.index + 1;
        const overlapsTrigger = tokenStart < spans[0][1] &&
          tokenStart + trailing[0].trim().length > spans[0][0];
        // A trailing tag of the bot itself is the trigger mention,
        // not a recipient.
        const isBotTag = trailing[1]?.toLowerCase() === botUsername;
        if (!overlapsTrigger && !isBotTag) {
          if (trailing[1]) {
            const username = trailing[1].toLowerCase();
            recipient = { id: null, username, name: `@${username}` };
          } else {
            const id = Number(trailing[2]);
            if (!Number.isSafeInteger(id) || id === bot.id) {
              invalidRecipient = true;
            } else {
              recipient = { id, username: null, name: null };
            }
          }
          spans.push([trailing.index, text.length]);
        }
      }
    }
  }

  let content = removeSpans(text, spans).trim();
  let usedWhisperKeyword = false;
  if (trigger === 'mention' && /^whisper(?:\s+|$)/i.test(content)) {
    usedWhisperKeyword = true;
    content = content.replace(/^whisper(?:\s+|$)/i, '').trim();
  }

  const attempt = trigger === 'command' ||
    hasReply ||
    recipient !== null ||
    invalidRecipient ||
    usedWhisperKeyword;
  return { trigger, attempt, content, recipient, invalidRecipient };
}

// The public group notice. Contains no secret text; only the
// recipient can open it with the Read button.
export function buildGroupWhisperNotice({ recipientId, recipientUsername, recipientName }) {
  const name = recipientName ||
    (recipientUsername ? `@${recipientUsername}` : `User ${recipientId}`);
  const prefix = '🔒 A whisper for ';
  return {
    text: `${prefix}${name}.\nOnly they can open it.`,
    entities: recipientId
      ? [{
        type: 'text_mention',
        offset: prefix.length,
        length: name.length,
        user: { id: recipientId, is_bot: false, first_name: name },
      }]
      : undefined,
  };
}

export async function postGroupWhisperNotice(api, {
  chatId,
  whisperId,
  recipientId,
  recipientUsername,
  recipientName,
}) {
  const notice = buildGroupWhisperNotice({
    recipientId,
    recipientUsername,
    recipientName,
  });
  await api.sendMessage({
    chat_id: chatId,
    text: notice.text,
    ...(notice.entities ? { entities: notice.entities } : {}),
    reply_markup: {
      inline_keyboard: [[{
        text: '🔓 Read',
        callback_data: `whisper:e:${whisperId}`,
      }]],
    },
  });
}

// What the recipient sees when they open the whisper in the group.
// Plain text plus entities, so the content is shown verbatim and
// can never break message parsing. Returns null for empty content
// or content that would exceed Telegram's text limit.
export function buildPrivateWhisperMessage(content, intro = DEFAULT_INTRO) {
  const body = typeof content === 'string' ? content.trim() : '';
  if (!body) return null;

  const text = `${HEADER}\n\n${intro}\n\n${body}`;
  if (text.length > TELEGRAM_TEXT_LIMIT) return null;

  return {
    text,
    entities: [
      {
        type: 'bold',
        offset: HEADER.indexOf('Private Whisper'),
        length: 'Private Whisper'.length,
      },
      {
        type: 'blockquote',
        offset: text.length - body.length,
        length: body.length,
      },
    ],
  };
}

// Delete the admin's group trigger message, best effort, so the
// secret text typed in the group does not stay visible.
// Returns true when deleted, false when Telegram refused.
export async function deleteWhisperTriggerMessage(api, message, logError = () => {}) {
  if (!message?.chat?.id || !message?.message_id) return false;
  try {
    await api.deleteMessage({
      chat_id: message.chat.id,
      message_id: message.message_id,
    });
    return true;
  } catch (error) {
    logError('Could not delete the group whisper trigger message:', error);
    return false;
  }
}

// Recent whisper recipients, shown in inline results like
// PsstRobot: "A whisper to <name> / Only <name> can open this
// whisper." Rows may come from the recent-recipients table or be
// derived from past sent whispers; both shapes are accepted.
export function recentRecipientKey(recipient) {
  if (recipient?.id) return `id:${recipient.id}`;
  if (recipient?.username) return `username:${recipient.username.toLowerCase()}`;
  return null;
}

export function dedupeRecentRecipients(rows, senderId, limit = 5) {
  const seen = new Set();
  const recents = [];
  for (const row of rows ?? []) {
    const recipient = {
      id: row.recipientId ?? row.id ?? null,
      username: row.recipientUsername ?? row.username ?? null,
      name: row.recipientName ?? row.name ?? null,
    };
    if (!recipient.id && !recipient.username) continue;
    if (recipient.id && String(recipient.id) === String(senderId)) continue;
    const key = recentRecipientKey(recipient);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    recents.push({
      ...recipient,
      username: recipient.username?.toLowerCase() ?? null,
      name: recipient.name ||
        (recipient.username ? `@${recipient.username}` : `User ${recipient.id}`),
    });
    if (recents.length >= limit) break;
  }
  return recents;
}
