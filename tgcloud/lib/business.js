import { api, db } from 'sdk';
import { and, eq, lt, sql } from 'sdk/db';

import {
  botSettings,
  businessChats,
  businessConnections,
  businessMessageCache,
  whispers,
} from '../schema.js';
import { ADMIN_USER_ID } from './config.js';
import {
  CACHE_TTL_SECONDS,
  DEFAULT_SETTINGS,
  OWNER_COMMANDS,
  decideAutoReply,
  displayName,
  parseKeywordRule,
  parseOwnerCommand,
  truncate,
} from './business-logic.js';

const SETTINGS_KEY = 'business';

function logError(message, error) {
  const details = String(error?.description ?? error?.message ?? error)
    .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
    .slice(0, 800);
  console.error(message, { name: error?.name, code: error?.code, details });
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

async function notifyOwner(text) {
  try {
    await api.sendMessage({ chat_id: ADMIN_USER_ID, text });
  } catch (error) {
    logError('Could not notify the owner:', error);
  }
}

async function getSettings() {
  try {
    const row = await db.select()
      .from(botSettings)
      .where(eq(botSettings.key, SETTINGS_KEY))
      .get();
    return { ...DEFAULT_SETTINGS, ...(row?.value ?? {}) };
  } catch (error) {
    logError('Could not load business settings:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings(settings) {
  await db.insert(botSettings)
    .values({ key: SETTINGS_KEY, value: settings, updatedAt: nowSeconds() })
    .onConflictDoUpdate({
      target: botSettings.key,
      set: { value: settings, updatedAt: nowSeconds() },
    })
    .run();
}

async function cacheMessage(message) {
  const text = message.text ?? message.caption ?? null;
  if (!text) return;
  try {
    await cacheMessageInner(message, text);
  } catch (error) {
    // Cache is best-effort (e.g. migration not run yet); it must
    // never block auto-replies or commands.
    logError('Could not cache a business message:', error);
  }
}

async function cacheMessageInner(message, text) {
  await db.insert(businessMessageCache)
    .values({
      connectionId: message.business_connection_id,
      chatId: message.chat.id,
      messageId: message.message_id,
      senderId: message.from?.id ?? null,
      senderName: displayName(message.from),
      text: truncate(text, 4000),
      createdAt: nowSeconds(),
    })
    .onConflictDoUpdate({
      target: [
        businessMessageCache.connectionId,
        businessMessageCache.chatId,
        businessMessageCache.messageId,
      ],
      set: { text: truncate(text, 4000), createdAt: nowSeconds() },
    })
    .run();
  await db.delete(businessMessageCache)
    .where(lt(businessMessageCache.createdAt, nowSeconds() - CACHE_TTL_SECONDS))
    .run();
}

async function deleteTrigger(message) {
  try {
    await api.deleteBusinessMessages({
      business_connection_id: message.business_connection_id,
      message_ids: [message.message_id],
    });
    return true;
  } catch (error) {
    logError('Could not delete a business command message:', error);
    return false;
  }
}

const HELP = [
  'Chat Automation commands (type in any private chat):',
  '',
  '• .away on / .away off — away auto-reply',
  '• .awaymsg <text> — set away message',
  '• .welcome on / .welcome off — first-contact greeting',
  '• .welcomemsg <text> — set welcome message',
  '• .keyword <word> = <reply> — add keyword reply',
  '• .delkeyword <word> — remove keyword reply',
  '• .keywords — list keyword replies',
  '• .whisper <text> — whisper only this chat partner can open',
  '• .bio <text> — set your bio',
  '• .name <first> [last] — set your name',
  '• .status — current settings',
  '• .help — this list',
].join('\n');

async function handleOwnerCommand(message, command, { fromBotDm = false } = {}) {
  const settings = await getSettings();
  const { name, rest } = command;
  let reply = null;

  if (name === 'help') {
    reply = HELP;
  } else if (name === 'status') {
    const keywords = Object.keys(settings.keywords ?? {});
    reply = [
      'Chat Automation status:',
      `• Away reply: ${settings.awayEnabled ? 'on' : 'off'} — “${settings.awayMessage}”`,
      `• Welcome: ${settings.welcomeEnabled ? 'on' : 'off'} — “${settings.welcomeMessage}”`,
      `• Keywords: ${keywords.length ? keywords.join(', ') : 'none'}`,
      '• Deleted/edited alerts: on',
    ].join('\n');
  } else if (name === 'away' && ['on', 'off'].includes(rest.toLowerCase())) {
    settings.awayEnabled = rest.toLowerCase() === 'on';
    await saveSettings(settings);
    reply = `Away reply ${settings.awayEnabled ? 'on' : 'off'}.`;
  } else if (name === 'awaymsg' && rest) {
    settings.awayMessage = rest;
    await saveSettings(settings);
    reply = `Away message set: “${rest}”`;
  } else if (name === 'welcome' && ['on', 'off'].includes(rest.toLowerCase())) {
    settings.welcomeEnabled = rest.toLowerCase() === 'on';
    await saveSettings(settings);
    reply = `Welcome message ${settings.welcomeEnabled ? 'on' : 'off'}.`;
  } else if (name === 'welcomemsg' && rest) {
    settings.welcomeMessage = rest;
    await saveSettings(settings);
    reply = `Welcome message set: “${rest}”`;
  } else if (name === 'keyword') {
    const rule = parseKeywordRule(rest);
    if (!rule) {
      reply = 'Use: .keyword <word> = <reply>';
    } else {
      settings.keywords = { ...(settings.keywords ?? {}), [rule.word]: rule.reply };
      await saveSettings(settings);
      reply = `Keyword “${rule.word}” → “${rule.reply}”`;
    }
  } else if (name === 'delkeyword' && rest) {
    const word = rest.toLowerCase();
    settings.keywords = { ...(settings.keywords ?? {}) };
    delete settings.keywords[word];
    await saveSettings(settings);
    reply = `Keyword “${word}” removed.`;
  } else if (name === 'keywords') {
    const entries = Object.entries(settings.keywords ?? {});
    reply = entries.length
      ? entries.map(([word, text]) => `• ${word} → ${text}`).join('\n')
      : 'No keyword replies set.';
  } else if (name === 'bio') {
    await api.setBusinessAccountBio({
      business_connection_id: message.business_connection_id,
      bio: rest,
    });
    reply = rest ? `Bio set: “${rest}”` : 'Bio cleared.';
  } else if (name === 'name' && rest) {
    const [firstName, ...lastParts] = rest.split(/\s+/);
    await api.setBusinessAccountName({
      business_connection_id: message.business_connection_id,
      first_name: firstName,
      last_name: lastParts.join(' '),
    });
    reply = `Name set: ${rest}`;
  } else if (name === 'whisper') {
    return handleBusinessWhisper(message, rest);
  } else {
    reply = `Unknown command .${name}. Send .help in a private chat.`;
  }

  if (fromBotDm) {
    await notifyOwner(reply);
    return;
  }
  const deleted = await deleteTrigger(message);
  await notifyOwner(
    deleted ? reply : `${reply}\n\n⚠️ Could not delete the .${name} message — delete permission may be off.`,
  );
}

async function handleBusinessWhisper(message, secret) {
  if (!secret) {
    await deleteTrigger(message);
    await notifyOwner('Use: .whisper <text>');
    return;
  }
  if (secret.length > 200) {
    await deleteTrigger(message);
    await notifyOwner('Whisper too long for a read popup (max 200 characters).');
    return;
  }
  const recipientId = message.chat.id;
  const recipientName = displayName(message.chat);
  const row = await db.get(sql`SELECT lower(hex(randomblob(16))) AS id`);
  const whisperId = row?.id;
  await db.insert(whispers).values({
    id: whisperId,
    mode: 'inline',
    chatId: message.chat.id,
    senderId: ADMIN_USER_ID,
    recipientId,
    recipientUsername: null,
    recipientName,
    inlineMessageId: null,
    everyone: false,
    messageText: secret,
    mediaType: null,
    fileId: null,
    caption: null,
    advanced: false,
    opened: false,
    createdAt: nowSeconds(),
    openedAt: null,
  }).run();
  await api.sendMessage({
    business_connection_id: message.business_connection_id,
    chat_id: message.chat.id,
    text: `🔒 A whisper for ${recipientName}.`,
    reply_markup: {
      inline_keyboard: [[{
        text: '🔒 Read',
        callback_data: `whisper:i:${whisperId}:${recipientId}`,
      }]],
    },
  });
  const deleted = await deleteTrigger(message);
  if (!deleted) {
    await notifyOwner(
      '⚠️ Whisper posted, but your .whisper message could not be deleted — the secret is still visible in that chat. Delete it manually and enable the delete permission.',
    );
  }
}

export async function handleBusinessConnection(connection) {
  if (!connection?.id || connection.user?.id !== ADMIN_USER_ID) return;
  await db.insert(businessConnections)
    .values({
      id: connection.id,
      userId: connection.user.id,
      isEnabled: Boolean(connection.is_enabled),
      rights: connection.rights ?? null,
      updatedAt: nowSeconds(),
    })
    .onConflictDoUpdate({
      target: businessConnections.id,
      set: {
        isEnabled: Boolean(connection.is_enabled),
        rights: connection.rights ?? null,
        updatedAt: nowSeconds(),
      },
    })
    .run();
  const rights = Object.entries(connection.rights ?? {})
    .filter(([, allowed]) => allowed)
    .map(([right]) => right.replace(/^can_/, '').replaceAll('_', ' '));
  await notifyOwner(
    connection.is_enabled
      ? `Chat Automation connected.\nPermissions: ${rights.length ? rights.join(', ') : 'none'}\nType .help in any private chat.`
      : 'Chat Automation disconnected.',
  );
}

export async function handleBusinessMessage(message) {
  if (!message?.business_connection_id || !message.chat?.id) return;
  const isOwner = message.from?.id === ADMIN_USER_ID;

  if (isOwner) {
    const command = parseOwnerCommand(message.text ?? '');
    if (command) {
      await handleOwnerCommand(message, command);
      return;
    }
    await cacheMessage(message);
    return;
  }

  await cacheMessage(message);

  let existingChat = null;
  try {
    existingChat = await db.select()
    .from(businessChats)
    .where(and(
      eq(businessChats.connectionId, message.business_connection_id),
      eq(businessChats.chatId, message.chat.id),
    ))
      .get();
  } catch (error) {
    logError('Could not load business chat state:', error);
  }
  const isFirstContact = !existingChat;
  if (isFirstContact) {
    try {
      await db.insert(businessChats)
      .values({
        connectionId: message.business_connection_id,
        chatId: message.chat.id,
        firstSeenAt: nowSeconds(),
        lastAwayReplyAt: null,
      })
        .onConflictDoNothing({
          target: [businessChats.connectionId, businessChats.chatId],
        })
        .run();
    } catch (error) {
      logError('Could not record business chat:', error);
    }
  }

  const settings = await getSettings();
  const autoReply = decideAutoReply({
    settings,
    text: message.text ?? message.caption ?? '',
    isFirstContact,
    lastAwayReplyAt: existingChat?.lastAwayReplyAt ?? null,
    now: nowSeconds(),
  });
  if (!autoReply) return;

  try {
    await api.sendMessage({
      business_connection_id: message.business_connection_id,
      chat_id: message.chat.id,
      text: autoReply.text,
    });
  } catch (error) {
    logError('Could not send business auto-reply:', error);
    await notifyOwner(
      `⚠️ Auto-reply failed for ${displayName(message.from)}: ${String(error?.description ?? error?.message ?? error).slice(0, 300)}`,
    );
    return;
  }
  if (autoReply.kind === 'away') {
    await db.update(businessChats)
      .set({ lastAwayReplyAt: nowSeconds() })
      .where(and(
        eq(businessChats.connectionId, message.business_connection_id),
        eq(businessChats.chatId, message.chat.id),
      ))
      .run();
  }
}

export async function handleEditedBusinessMessage(message) {
  if (!message?.business_connection_id || !message.chat?.id) return;
  if (message.from?.id === ADMIN_USER_ID) {
    await cacheMessage(message);
    return;
  }
  const cached = await db.select()
    .from(businessMessageCache)
    .where(and(
      eq(businessMessageCache.connectionId, message.business_connection_id),
      eq(businessMessageCache.chatId, message.chat.id),
      eq(businessMessageCache.messageId, message.message_id),
    ))
    .get();
  const newText = message.text ?? message.caption ?? '';
  if (cached?.text && cached.text !== newText) {
    await notifyOwner(
      `✏️ ${displayName(message.from)} edited a message:\n\nBefore: ${truncate(cached.text)}\nAfter: ${truncate(newText)}`,
    );
  }
  await cacheMessage(message);
}

export async function handleDeletedBusinessMessages(deleted) {
  if (!deleted?.business_connection_id || !deleted.chat?.id) return;
  const lines = [];
  for (const messageId of deleted.message_ids ?? []) {
    const cached = await db.select()
      .from(businessMessageCache)
      .where(and(
        eq(businessMessageCache.connectionId, deleted.business_connection_id),
        eq(businessMessageCache.chatId, deleted.chat.id),
        eq(businessMessageCache.messageId, messageId),
      ))
      .get();
    if (cached?.text && cached.senderId !== ADMIN_USER_ID) {
      lines.push(`• ${cached.senderName ?? 'Unknown'}: ${truncate(cached.text)}`);
    }
    await db.delete(businessMessageCache)
      .where(and(
        eq(businessMessageCache.connectionId, deleted.business_connection_id),
        eq(businessMessageCache.chatId, deleted.chat.id),
        eq(businessMessageCache.messageId, messageId),
      ))
      .run();
  }
  if (lines.length) {
    await notifyOwner(
      `🗑️ Deleted in chat with ${displayName(deleted.chat)}:\n\n${lines.join('\n')}`,
    );
  }
}

// Owner commands typed in the bot DM itself. Without this, the normal
// admin message handler forwards ".away on" etc. to the last active
// user. Returns true when the message was a business command.
export async function handleOwnerBotDmCommand(message) {
  const command = parseOwnerCommand(message.text ?? '');
  if (!command || !OWNER_COMMANDS.has(command.name)) return false;

  if (command.name === 'whisper') {
    await notifyOwner('.whisper works in the chat partner’s private chat, not here.');
    return true;
  }

  let connectionId = message.business_connection_id ?? null;
  if (!connectionId && (command.name === 'bio' || command.name === 'name')) {
    const connection = await db.select()
      .from(businessConnections)
      .where(eq(businessConnections.userId, ADMIN_USER_ID))
      .get();
    connectionId = connection?.id ?? null;
    if (!connectionId) {
      await notifyOwner('No Chat Automation connection stored yet. Toggle it in Telegram settings once.');
      return true;
    }
  }

  await handleOwnerCommand(
    { ...message, business_connection_id: connectionId },
    command,
    { fromBotDm: true },
  );
  return true;
}
