import { api, db } from 'sdk';
import { eq, inArray, sql } from 'sdk/db';

import {
  users,
  messageLinks,
} from '../schema.js';

import {
  ADMIN_CHAT_ID,
  ADMIN_USER_ID,
  USER_RATE_LIMIT_SECONDS,
  MAX_MESSAGE_LINKS,
} from '../lib/config.js';
import {
  DONATION_MESSAGE,
  DONATION_MESSAGE_OPTIONS,
  DONATION_WIDGET_HTML,
} from '../lib/donation.js';
import {
  createAdminPanelKeyboard,
  getActiveUserId,
  isSameTelegramUserId,
  saveActiveUserId,
} from '../lib/admin-panel.js';
import {
  buildUsersPage,
  escapeMarkdown,
  formatUserDisplayName,
  getRegisteredUser,
  parseUsersPageArg,
} from '../lib/user-management.js';
import { withRichMessageButtons } from '../lib/rich-buttons.js';
import {
  cancelBroadcast,
  createBroadcastJobKeyboard,
  extractBroadcastPayload,
  formatBroadcastJobStatus,
  formatBroadcastPreview,
  getBroadcastJobDeliveryCounts,
  getBroadcastState,
  getRegisteredRecipientCount,
  prepareBroadcastJob,
  saveBroadcastPayload,
  startBroadcastCapture,
} from '../lib/broadcast.js';
import { handleOwnerBotDmCommand } from '../lib/business.js';
import {
  handleWhisperMessage,
  handleWhisperPrivateContinuation,
} from '../lib/whisper.js';

const ADMIN_COMMANDS = new Set([
  '/admincmd',
  '/setactive',
  '/clearactive',
  '/remove_test_users',
  '/users',
  '/broadcast',
  '/confirm_broadcast',
  '/cancel_broadcast',
  '/donate',
]);

const TEST_USER_IDS_TO_REMOVE = [
  -2071908163367,
  -1003932884812,
  123456789,
  7912983651,
];

function getCommand(text) {
  const [command, ...args] = text.trim().split(/\s+/);
  return {
    command: command?.split('@')[0] ?? '',
    args,
  };
}

function getTimestamp() {
  return Math.floor(Date.now() / 1000);
}

function isGroupChat(chat) {
  return chat?.type === 'group' || chat?.type === 'supergroup';
}

function getUserName(from) {
  if (!from) return null;

  const parts = [from.first_name, from.last_name].filter(Boolean);

  return parts.join(' ') || null;
}

function logError(message, error) {
  const details = error?.description ?? error?.message ?? String(error);
  const safeDetails = String(details).replace(
    /\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi,
    '[redacted]',
  );

  console.error(message, {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: safeDetails,
  });
}

async function getAdminPanelText() {
  let activeUserId;
  try {
    activeUserId = await getActiveUserId();
  } catch (error) {
    logError('Failed to load the active user for the admin panel:', error);
    return 'Admin panel\n• Active user: unavailable';
  }

  if (activeUserId == null) return 'Admin panel\n• Active user: none';

  try {
    const activeUser = await getRegisteredUser(activeUserId);
    return activeUser
      ? `Admin panel\n• Active user: ${formatUserDisplayName(activeUser)} · ID ${activeUserId}`
      : `Admin panel\n• Active user: ID ${activeUserId} (not registered)`;
  } catch (error) {
    logError('Failed to load the active user profile for the admin panel:', error);
    return `Admin panel\n• Active user: ID ${activeUserId}`;
  }
}

async function registerUser(message) {
  const chatId = message.chat.id;
  const from = message.from;
  const now = getTimestamp();

  const existing = await db
    .select()
    .from(users)
    .where(eq(users.tgId, chatId))
    .get();

  await db
    .insert(users)
    .values({
      tgId: chatId,
      username: from?.username ?? null,
      firstName: from?.first_name ?? null,
      lastName: from?.last_name ?? null,
      registeredAt: now,
      lastMessageAt: null,
    })
    .onConflictDoUpdate({
      target: users.tgId,
      set: {
        username: from?.username ?? null,
        firstName: from?.first_name ?? null,
        lastName: from?.last_name ?? null,
      },
    })
    .run();

  return existing;
}

async function trimMessageLinks() {
  // Keep the newest mappings to limit database growth.
  await db.run(sql`
    DELETE FROM message_links
     WHERE forwarded_message_id NOT IN (
       SELECT forwarded_message_id
       FROM message_links
       ORDER BY created_at DESC
       LIMIT ${MAX_MESSAGE_LINKS}
     )
  `);
}

async function forwardUserMessage(message) {
  const chatId = message.chat.id;

  let forwarded;

  try {
    forwarded = await api.forwardMessage({
      chat_id: ADMIN_CHAT_ID,
      from_chat_id: chatId,
      message_id: message.message_id,
    });
  } catch (error) {
    // Protected content cannot be forwarded. Copy it instead.
    if (
      !String(error?.description ?? error?.message ?? '')
        .toLowerCase()
        .match(/protected content|can't be forwarded|cannot be forwarded/)
    ) {
      throw error;
    }

    forwarded = await api.copyMessage({
      chat_id: ADMIN_CHAT_ID,
      from_chat_id: chatId,
      message_id: message.message_id,
    });
  }

  return forwarded.message_id;
}

async function findOriginalUserLink(message) {
  const repliedMessageId = message.reply_to_message?.message_id;

  if (!repliedMessageId) {
    return null;
  }

  return db
    .select()
    .from(messageLinks)
    .where(eq(messageLinks.forwardedMessageId, repliedMessageId))
    .get();
}

function isReplyParameterError(error) {
  return error?.code === 400 &&
    /reply_parameters|reply message|message to be replied|can't be replied|cannot be replied|reply target/i
      .test(String(error?.description ?? error?.message ?? ''));
}

async function copyAdminMessageToUser(message, userId, originalMessageId) {
  const params = {
    chat_id: userId,
    from_chat_id: ADMIN_CHAT_ID,
    message_id: message.message_id,
  };
  const hasOriginalMessageId = Number.isSafeInteger(originalMessageId) &&
    originalMessageId > 0;

  if (!hasOriginalMessageId) {
    return api.copyMessage(params);
  }

  try {
    return await api.copyMessage({
      ...params,
      reply_parameters: {
        chat_id: userId,
        message_id: originalMessageId,
      },
    });
  } catch (error) {
    if (!isReplyParameterError(error)) throw error;

    logError('Could not attach reply context; retrying without reply parameters:', error);
    return api.copyMessage(params);
  }
}

export default async function (message, ctx) {
  console.info('Message handler started');
  if (!message?.chat?.id) return;

  const chatId = message.chat.id;
  const text = message.text ?? '';
  console.log('Incoming message metadata:', {
    chatId,
    messageId: message.message_id,
    hasText: typeof message.text === 'string',
  });

  if (chatId === ADMIN_CHAT_ID) {
    try {
      if (await handleWhisperPrivateContinuation(message)) return;
    } catch (error) {
      logError('Could not handle the private ephemeral whisper continuation:', error);
      await api.sendMessage({
        chat_id: chatId,
        text: '❌ Could not continue the whisper.\n\nYour message was not sent anywhere.',
      });
      return;
    }
  }

  // Admin messages are handled separately from user messages.
  if (chatId === ADMIN_CHAT_ID) {
    const { command, args } = getCommand(text);
    if (message.from?.id !== ADMIN_USER_ID) {
      if (ADMIN_COMMANDS.has(command)) {
        await api.sendMessage({
          chat_id: chatId,
          text: '❌ Admins only.',
        });
      }
      return;
    }

    // Chat Automation ".commands" must never be forwarded to the
    // last active user.
    try {
      if (await handleOwnerBotDmCommand(message)) return;
    } catch (error) {
      logError('Could not handle a business command in the bot DM:', error);
      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: '❌ Business command failed. Your message was not sent anywhere.',
      });
      return;
    }

    if (command === '/donate') {
      try {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: DONATION_MESSAGE,
          ...DONATION_MESSAGE_OPTIONS,
        });
      } catch (error) {
        logError('Failed to send the donation information:', error);
      }
      return;
    }

    if (command === '/whisper') {
      try {
        await handleWhisperMessage(message);
      } catch (error) {
        logError('Could not show whisper help to the admin:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not load whisper help. Check the logs.',
        });
      }
      return;
    }

    if (command === '/admincmd') {
      await api.sendRichMessage(withRichMessageButtons({
        chat_id: ADMIN_CHAT_ID,
        text: await getAdminPanelText(),
        reply_markup: createAdminPanelKeyboard(),
      }));
      return;
    }

    if (command === '/broadcast') {
      try {
        await startBroadcastCapture();
      } catch (error) {
        logError('Failed to start broadcast content capture:', error);
        if (error?.code === 'BROADCAST_ALREADY_QUEUED') {
          await api.sendRichMessage(withRichMessageButtons({
            chat_id: ADMIN_CHAT_ID,
            text: error.message,
            reply_markup: {
              inline_keyboard: [
                [{ text: 'Review queued broadcast', callback_data: 'admin:confirm_broadcast' }],
                [{ text: 'Cancel queued broadcast', callback_data: 'admin:cancel_broadcast' }],
              ],
            },
          }));
        } else {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Could not start the broadcast. Check the logs.',
          });
        }
        return;
      }

      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: '📣 Send the broadcast content.\n\n• Text, photo, video, document, voice, or sticker\n• /cancel_broadcast to abort',
      });
      return;
    }

    if (command === '/cancel_broadcast') {
      try {
        await cancelBroadcast();
      } catch (error) {
        logError('Failed to cancel broadcast composition:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not cancel the broadcast. Check the logs.',
        });
        return;
      }

      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: '✅ Broadcast cancelled.',
      });
      return;
    }

    if (command === '/confirm_broadcast') {
      let job;
      let deliveryCounts;
      try {
        job = await prepareBroadcastJob();
        deliveryCounts = await getBroadcastJobDeliveryCounts(job.id);
      } catch (error) {
        logError('Failed to prepare or inspect the broadcast job:', error);
        const reason = String(error?.message ?? 'An unexpected error occurred.')
          .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
          .slice(0, 700);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: error?.code === 'BROADCAST_RECIPIENT_LIMIT'
            ? `${error.message}\n\nQueued content kept. Nothing was sent.`
            : `❌ Could not prepare the broadcast.\n\n• ${reason}\n• Queued content kept\n• Nothing was sent`,
        });
        return;
      }

      await api.sendRichMessage(withRichMessageButtons({
        chat_id: ADMIN_CHAT_ID,
        text: formatBroadcastJobStatus(job, deliveryCounts),
        reply_markup: createBroadcastJobKeyboard(job, deliveryCounts),
      }));
      return;
    }

    if (command === '/users') {
      const page = parseUsersPageArg(args);
      if (page === null) {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: 'Use /users or /users <page>.',
        });
        return;
      }

      try {
        let activeUserId = null;
        let activeStatus = '**Active conversation:** None';
        try {
          activeUserId = await getActiveUserId();
          if (activeUserId != null) {
            const activeUser = await getRegisteredUser(activeUserId);
            const activeName = activeUser
              ? formatUserDisplayName(activeUser)
              : `User ${activeUserId}`;
            activeStatus = `**Active conversation:** ${escapeMarkdown(activeName)} · ID ${activeUserId}`;
          }
        } catch (error) {
          logError('Failed to load the active user for the registered-user list:', error);
          activeStatus = '**Active conversation:** Unavailable';
        }
        const usersPage = await buildUsersPage(page, activeUserId);
        await api.sendRichMessage(withRichMessageButtons({
          chat_id: ADMIN_CHAT_ID,
          rich_message: {
            markdown: [
              activeStatus,
              '',
              usersPage.rich_message.markdown,
            ].join('\n'),
          },
          reply_markup: usersPage.reply_markup,
        }));
      } catch (error) {
        logError('Failed to load the registered-user list:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not load users. Check the logs.',
        });
      }
      return;
    }

    if (command === '/setactive') {
      const userIdText = args[0];
      const userId = Number(userIdText);
      if (!userIdText || !/^-?\d+$/.test(userIdText) || !Number.isSafeInteger(userId) || userId <= 0) {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: 'Usage: /setactive <user_id>',
        });
        return;
      }

      let activeUserChanged;
      try {
        const user = await getRegisteredUser(userId);
        if (!user) {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ User not registered. Pick one from /users.',
          });
          return;
        }
        const previousActiveUserId = await getActiveUserId();
        activeUserChanged = !isSameTelegramUserId(previousActiveUserId, userId);
        await saveActiveUserId(userId);
      } catch (error) {
        logError('Failed to set the active conversation:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not save the active conversation. Check the logs.',
        });
        return;
      }

      if (activeUserChanged) {
        try {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: `✅ Active conversation: ${userId}`,
          });
        } catch (noticeError) {
          logError('Active-user change was saved, but its confirmation could not be sent:', noticeError);
        }
      } else {
        try {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: `✅ Active conversation unchanged: ${userId}`,
          });
        } catch (noticeError) {
          logError('Active conversation was set, but its confirmation could not be sent:', noticeError);
        }
      }
      return;
    }

    if (command === '/clearactive') {
      try {
        await saveActiveUserId(null);
      } catch (error) {
        logError('Failed to clear the active conversation:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not clear the active conversation. Check the logs.',
        });
        return;
      }

      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: '✅ Active conversation cleared.',
      });
      return;
    }

    if (command === '/remove_test_users') {
      try {
        const messageLinksResult = await db
          .delete(messageLinks)
          .where(inArray(messageLinks.userId, TEST_USER_IDS_TO_REMOVE))
          .run();
        const usersResult = await db
          .delete(users)
          .where(inArray(users.tgId, TEST_USER_IDS_TO_REMOVE))
          .run();

        const activeUserId = await getActiveUserId();
        const activeUserWasRemoved = activeUserId != null &&
          TEST_USER_IDS_TO_REMOVE.includes(Number(activeUserId));
        if (activeUserWasRemoved) {
          await saveActiveUserId(null);
        }

        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: [
            '✅ Test-user cleanup done.',
            '',
            `• Registrations removed: ${usersResult.rowsAffected}`,
            `• Message mappings removed: ${messageLinksResult.rowsAffected}`,
            activeUserWasRemoved ? '• Active user cleared' : '',
            '• No broadcast started',
          ].filter(Boolean).join('\n'),
        });
      } catch (error) {
        logError('Test-user cleanup failed; earlier database deletions may already have succeeded:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Cleanup incomplete.\n\n• Some rows may already be removed\n• Run /remove_test_users again to retry\n• No broadcast started',
        });
      }
      return;
    }

    if (command === '/start') {
      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: 'Admin panel active.\n\n• Reply to a forwarded message to respond\n• /admincmd for the panel',
      });
      return;
    }

    if (command === '/help') {
      await api.sendMessage({
        chat_id: ADMIN_CHAT_ID,
        text: [
          'Admin commands',
          '',
          '• /admincmd — panel',
          '• /users [page] — registered users',
          '• /setactive <user_id> — set active conversation',
          '• /clearactive — clear active conversation',
          '• /broadcast — compose broadcast',
          '• /confirm_broadcast — preview queued broadcast',
          '• /cancel_broadcast — cancel broadcast',
          '• /remove_test_users — remove test users',
          '• /whisper — whisper help',
          '• /donate — donation options',
          '• /help — this help',
          '',
          'Reply to a forwarded message to respond to that user.',
          'In a group, tag the bot in a reply, or add @username / user ID after the text. Only that user can open the whisper.',
        ].join('\n'),
      });
      return;
    }

    if (command.startsWith('/')) {
      return;
    }

    let mappedLink = null;
    if (message.reply_to_message) {
      try {
        mappedLink = await findOriginalUserLink(message);
      } catch (error) {
        logError('Failed to look up the original user for the admin reply:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not find the original user. Reply not sent.',
        });
        return;
      }
    }

    let broadcastState = null;
    if (!mappedLink) {
      try {
        broadcastState = await getBroadcastState();
      } catch (error) {
        logError('Failed to read broadcast composition state with getBroadcastState():', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not check broadcast state. Message not routed.',
        });
        return;
      }
    }

    if (broadcastState?.waitingForContent) {
      if (message.reply_to_message && !mappedLink) {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '⚠️ Broadcast is waiting for content.\n\n• Send it without replying\n• Or cancel first',
        });
        return;
      }

      if (!message.reply_to_message) {
        const payload = extractBroadcastPayload(message);
        if (!payload) {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Unsupported content.\n\n• Text, photo, video, document, voice, or sticker\n• Still waiting for content',
          });
          return;
        }

        try {
          await saveBroadcastPayload(payload, `${chatId}:${message.message_id}`);
        } catch (error) {
          logError('Failed to save queued broadcast content:', error);
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Could not save the broadcast. Check the logs.',
          });
          return;
        }

        let recipientCount = null;
        try {
          recipientCount = await getRegisteredRecipientCount();
        } catch (error) {
          logError('Broadcast content was queued, but recipient count failed:', error);
        }

        await api.sendRichMessage(withRichMessageButtons({
          chat_id: ADMIN_CHAT_ID,
          text: `✅ Broadcast queued.\n\n${formatBroadcastPreview(payload, recipientCount)}`,
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Confirm Broadcast', callback_data: 'admin:confirm_broadcast' }],
              [{ text: 'Cancel Broadcast', callback_data: 'admin:cancel_broadcast' }],
              [{ text: 'Admin Panel', callback_data: 'admin:panel' }],
            ],
          },
        }));
        return;
      }
    }

    try {
      if (mappedLink) {
        try {
          await copyAdminMessageToUser(
            message,
            mappedLink.userId,
            mappedLink.userMessageId,
          );
        } catch (error) {
          logError('Failed to deliver the admin reply to the mapped user:', error);
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Reply not delivered. Check the logs.',
          });
          return;
        }

        let previousActiveUserId;
        let previousActiveUserKnown = true;
        try {
          previousActiveUserId = await getActiveUserId();
        } catch (error) {
          previousActiveUserKnown = false;
          logError('Could not read the previous active user before routing the reply:', error);
        }

        let activeUserSaved = true;
        try {
          await saveActiveUserId(mappedLink.userId);
        } catch (error) {
          activeUserSaved = false;
          logError('Admin reply was delivered, but the active user could not be saved:', error);
        }

        let replyConfirmation;
        if (!activeUserSaved) {
          replyConfirmation = '✅ Reply sent.\n\n⚠️ Active conversation not saved. Check the logs.';
        } else if (!previousActiveUserKnown) {
          replyConfirmation = '✅ Reply sent.';
        } else if (!isSameTelegramUserId(previousActiveUserId, mappedLink.userId)) {
          replyConfirmation = '✅ Reply sent. This user is now active.';
        } else {
          replyConfirmation = '✅ Reply sent.';
        }

        try {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: replyConfirmation,
          });
        } catch (noticeError) {
          logError('Admin reply was delivered, but its confirmation could not be sent:', noticeError);
        }
        return;
      }

      let activeUserId;
      try {
        activeUserId = await getActiveUserId();
      } catch (error) {
        logError('Failed to look up the active conversation:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not find the active user. Message not sent.',
        });
        return;
      }

      if (activeUserId == null) {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '⚠️ No active user.\n\n• Pick one from Users\n• Or reply to a forwarded message',
        });
        return;
      }

      let activeUser;
      try {
        activeUser = await getRegisteredUser(activeUserId);
      } catch (error) {
        logError('Failed to verify the active user:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not verify the active user. Message not sent.',
        });
        return;
      }
      if (!activeUser) {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Active user no longer registered. Pick another user.',
        });
        return;
      }

      try {
        await api.copyMessage({
          chat_id: activeUserId,
          from_chat_id: ADMIN_CHAT_ID,
          message_id: message.message_id,
        });
      } catch (error) {
        logError('Failed to deliver the admin message to the active user:', error);
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Message not delivered. Check the logs.',
        });
        return;
      }

      try {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '✅ Message sent.',
        });
      } catch (noticeError) {
        logError('Active-user message was delivered, but its confirmation could not be sent:', noticeError);
      }
    } catch (error) {
      logError('Unexpected error while handling an admin message:', error);

      try {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '❌ Could not handle that message. Check the logs.',
        });
      } catch (noticeError) {
        logError('Failed to notify the admin about the reply error:', noticeError);
      }
    }

    return;
  }

  try {
    if (await handleWhisperMessage(message)) return;
  } catch (error) {
    logError('Could not handle a whisper message:', error);
    try {
      await api.sendMessage({
        chat_id: chatId,
        text: '❌ Could not process the whisper. Try again later.',
      });
    } catch (noticeError) {
      logError('Could not notify the user about a whisper processing error:', noticeError);
    }
    return;
  }

  const { command } = getCommand(text);
  if (command === '/donate') {
    if (message.chat.type !== 'private') {
      try {
        await api.sendMessage({
          chat_id: chatId,
          text: `Open a private chat with me for the donation widget.\n\n${DONATION_MESSAGE}`,
          ...DONATION_MESSAGE_OPTIONS,
        });
      } catch (error) {
        logError('Failed to send the private-chat donation instructions:', error);
      }
      return;
    }

    try {
      await api.sendWidget({
        chat_id: chatId,
        html: DONATION_WIDGET_HTML,
      });
    } catch (error) {
      logError('Failed to send the donation widget; falling back to text:', error);
      try {
        await api.sendMessage({
          chat_id: chatId,
          text: DONATION_MESSAGE,
          ...DONATION_MESSAGE_OPTIONS,
        });
      } catch (fallbackError) {
        logError('Failed to send the donation text fallback:', fallbackError);
      }
    }
    return;
  }

  if (ADMIN_COMMANDS.has(command)) {
    await api.sendMessage({
      chat_id: chatId,
      text: '❌ Admins only.',
    });
    return;
  }

  // Handle the user's start command.
  if (command === '/start') {
    if (isGroupChat(message.chat)) {
      await api.sendMessage({
        chat_id: chatId,
        text: 'Message me privately to contact the admin.',
      });
      return;
    }

    await registerUser(message);

    await api.sendMessage({
      chat_id: chatId,
      text: 'Welcome!\n\nSend a message here. It goes to the admin.',
    });

    return;
  }

  if (command === '/help') {
    await api.sendMessage({
      chat_id: chatId,
      text: isGroupChat(message.chat)
        ? 'Group messages are not forwarded.\n\nMessage me privately to contact the admin.'
        : 'Send a message here. It goes to the admin.\n\n• /whisper — private whispers\n• /donate — support the bot',
    });

    return;
  }

  if (isGroupChat(message.chat)) return;

  // Update the user's profile without changing the timestamp used for rate limiting.
  let existing;
  try {
    existing = await registerUser(message);
  } catch (error) {
    logError('Failed to register or update user profile:', error);

    try {
      await api.sendMessage({
        chat_id: chatId,
        text: '❌ Could not process your message. Try again later.',
      });
    } catch (noticeError) {
      logError('Failed to notify the user about the processing error:', noticeError);
    }

    return;
  }

  const now = getTimestamp();

  // Only successful, non-rate-limited relays update lastMessageAt.
  if (
    existing?.lastMessageAt != null &&
    now - existing.lastMessageAt < USER_RATE_LIMIT_SECONDS
  ) {
    return;
  }

  let forwardedMessageId;
  try {
    forwardedMessageId = await forwardUserMessage(message);
  } catch (error) {
    logError('Failed to forward user message:', error);

    try {
      await api.sendMessage({
        chat_id: chatId,
        text: '❌ Could not deliver your message. Try again later.',
      });
    } catch (noticeError) {
      logError('Failed to notify the user about the delivery error:', noticeError);
    }

    return;
  }

  const relayedAt = getTimestamp();
  let mappingSaved = true;
  try {
    await db
      .insert(messageLinks)
      .values({
        forwardedMessageId,
        userId: chatId,
        userMessageId: message.message_id,
        createdAt: relayedAt,
      })
      .onConflictDoUpdate({
        target: messageLinks.forwardedMessageId,
        set: {
          userId: chatId,
          userMessageId: message.message_id,
          createdAt: relayedAt,
        },
      })
      .run();
  } catch (error) {
    mappingSaved = false;
    logError('Message was delivered, but its reply mapping could not be saved:', error);
  }

  let rateLimitSaved = true;
  try {
    await db
      .update(users)
      .set({ lastMessageAt: relayedAt })
      .where(eq(users.tgId, chatId))
      .run();
  } catch (error) {
    rateLimitSaved = false;
    logError('Message was delivered, but its rate-limit timestamp could not be saved:', error);
  }

  try {
    await trimMessageLinks();
  } catch (error) {
    logError('Failed to trim old message reply mappings:', error);
  }

  if (!mappingSaved || !rateLimitSaved) {
    if (!mappingSaved) {
      try {
        await api.sendMessage({
          chat_id: ADMIN_CHAT_ID,
          text: '⚠️ A user message arrived, but its reply mapping was not saved. Replying to it may not work.',
        });
      } catch (noticeError) {
        logError('Failed to notify the admin about the missing reply mapping:', noticeError);
      }
    }

    try {
      await api.sendMessage({
        chat_id: chatId,
        text: mappingSaved
          ? '✅ Message sent to the admin.'
          : '✅ Message sent to the admin.\n\n⚠️ Replies may not work yet.',
      });
    } catch (noticeError) {
      logError('Failed to notify the user about the relay persistence error:', noticeError);
    }
  }
}