import { api } from 'sdk';

import {
  createAdminPanelKeyboard,
  getActiveUserId,
  isSameTelegramUserId,
  saveActiveUserId,
} from '../lib/admin-panel.js';
import { ADMIN_CHAT_ID, ADMIN_USER_ID } from '../lib/config.js';
import {
  DONATION_MESSAGE,
  DONATION_MESSAGE_OPTIONS,
  DONATION_WIDGET_HTML,
} from '../lib/donation.js';
import { getStatisticsRichMessage } from '../lib/statistics.js';
import { withRichMessageButtons } from '../lib/rich-buttons.js';
import {
  claimBroadcastJobForDelivery,
  cancelBroadcast,
  createBroadcastJobKeyboard,
  formatBroadcastJobStatus,
  getBroadcastJobDeliveryCounts,
  prepareBroadcastJob,
  processBroadcastJob,
  startBroadcastCapture,
} from '../lib/broadcast.js';
import {
  buildUsersPage,
  formatUserDisplayName,
  escapeMarkdown,
  getRegisteredUser,
  parseUserSelectionCallback,
  parseUsersPageCallback,
} from '../lib/user-management.js';
import {
  handleEphemeralWhisperCallback,
  handleGuestWhisperCallback,
  handleInlineWhisperCallback,
} from '../lib/whisper.js';

const ADMIN_HELP_TEXT = [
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
  'In a group, tag the bot in a reply, or add @username / user ID after the text. Only that user can open the whisper.',
].join('\n');

function logError(message, error) {
  const details = error?.description ?? error?.message ?? String(error);
  const safeDetails = String(details).replace(
    /\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi,
    '[redacted]',
  ).slice(0, 1000);

  console.error(message, {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: safeDetails,
  });
}

function getBotApiErrorDescription(error) {
  return String(error?.description ?? error?.message ?? '');
}

function isMessageNotModifiedError(error) {
  return error?.code === 400 &&
    /message is not modified/i.test(getBotApiErrorDescription(error));
}

function isMessageEditUnavailableError(error) {
  return [400, 403].includes(error?.code) &&
    /message to edit not found|message (?:can't|cannot) be edited|message is not accessible|not enough rights to edit/i
      .test(getBotApiErrorDescription(error));
}

async function sendAdminMessage(params) {
  const richParams = withRichMessageButtons(params);
  return richParams.rich_message
    ? api.sendRichMessage(richParams)
    : api.sendMessage(params);
}

async function editAdminMessage(callbackQuery, text, replyMarkup, options = {}) {
  try {
    const params = withRichMessageButtons({
      chat_id: callbackQuery.message.chat.id,
      message_id: callbackQuery.message.message_id,
      reply_markup: replyMarkup,
      ...options,
      ...(text != null ? { text } : {}),
    });
    await api.editMessageText(params);
    return true;
  } catch (error) {
    if (isMessageNotModifiedError(error)) return true;
    logError('Failed to update the admin panel message:', error);
    if (!isMessageEditUnavailableError(error)) return false;

    try {
      const params = withRichMessageButtons({
        chat_id: ADMIN_CHAT_ID,
        reply_markup: replyMarkup,
        ...options,
        ...(text != null ? { text } : {}),
      });
      if (params.rich_message) {
        await api.sendRichMessage(params);
      } else {
        await api.sendMessage({ ...params, text });
      }
      return true;
    } catch (replacementError) {
      logError('Failed to send a replacement admin panel message:', replacementError);
      return false;
    }
  }
}

function createAdminPanelBackKeyboard() {
  return {
    inline_keyboard: [[{ text: 'Back', callback_data: 'admin:panel' }]],
  };
}

async function showAdminPanel(callbackQuery) {
  let activeUserText = 'Active user: none';
  try {
    const activeUserId = await getActiveUserId();
    if (activeUserId != null) {
      const activeUser = await getRegisteredUser(activeUserId);
      activeUserText = activeUser
        ? `Active user: ${formatUserDisplayName(activeUser)} · ID ${activeUserId}`
        : `Active user: ID ${activeUserId} (not registered)`;
    }
  } catch (error) {
    logError('Failed to load the active user for the admin panel:', error);
    activeUserText = 'Active user: unavailable';
  }

  let richMessage;
  try {
    richMessage = await getStatisticsRichMessage('EchoPortal Admin', activeUserText);
  } catch (error) {
    logError('Failed to load the admin dashboard overview:', error);
    richMessage = {
      html: '<h1>EchoPortal Admin</h1><p>Statistics unavailable. Check the logs.</p>',
    };
  }

  await editAdminMessage(
    callbackQuery,
    undefined,
    createAdminPanelKeyboard(),
    { rich_message: richMessage },
  );
}

async function editUsersPage(callbackQuery, page) {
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
    await editAdminMessage(
      callbackQuery,
      undefined,
      usersPage.reply_markup,
      {
        rich_message: {
          markdown: `${activeStatus}\n\n${usersPage.rich_message.markdown}`,
        },
      },
    );
  } catch (error) {
    logError('Failed to display the registered-user list:', error);
    await editAdminMessage(
      callbackQuery,
      '❌ Could not load users. Check the logs.',
      createAdminPanelBackKeyboard(),
    );
  }
}

async function showStatistics(callbackQuery) {
  let richMessage;
  try {
    richMessage = await getStatisticsRichMessage();
  } catch (error) {
    logError('Failed to load admin statistics:', error);
    await editAdminMessage(
      callbackQuery,
      '❌ Could not load statistics. Check the logs.',
      createAdminPanelBackKeyboard(),
    );
    return;
  }

  await editAdminMessage(
    callbackQuery,
    undefined,
    createAdminPanelBackKeyboard(),
    { rich_message: richMessage },
  );
}

async function confirmBroadcast(callbackQuery) {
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

  await sendAdminMessage({
    chat_id: ADMIN_CHAT_ID,
    text: formatBroadcastJobStatus(job, deliveryCounts),
    reply_markup: createBroadcastJobKeyboard(job, deliveryCounts),
  });
}

async function sendBroadcast(callbackQuery, jobId) {
  let claim;
  try {
    claim = await claimBroadcastJobForDelivery(jobId);
  } catch (error) {
    logError('Could not accept the broadcast send request:', error);
    await api.sendMessage({
      chat_id: ADMIN_CHAT_ID,
      text: `❌ Broadcast not started.\n\n• ${String(error?.message ?? 'unexpected error')
        .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
        .slice(0, 700)}\n• Nothing was sent`,
    });
    return;
  }

  if (!claim.claimed) {
    const job = claim.job;
    if (job) {
      try {
        const deliveryCounts = await getBroadcastJobDeliveryCounts(job.id);
        await sendAdminMessage({
          chat_id: ADMIN_CHAT_ID,
          text: formatBroadcastJobStatus(job, deliveryCounts),
          reply_markup: createBroadcastJobKeyboard(job, deliveryCounts),
        });
        return;
      } catch (error) {
        logError('Could not report the current broadcast job status:', error);
      }
    }
    await api.sendMessage({
      chat_id: ADMIN_CHAT_ID,
      text: '⚠️ Broadcast not started. Its status changed.\n\nCheck the job status, then retry.',
    });
    return;
  }

  try {
    await api.deleteMessage({
      chat_id: ADMIN_CHAT_ID,
      message_id: callbackQuery.message.message_id,
    });
  } catch (error) {
    logError('Could not delete the broadcast confirmation message; delivery will continue:', error);
  }

  let result;
  try {
    result = await processBroadcastJob(jobId);
  } catch (error) {
    logError('Broadcast delivery stopped before a final report could be produced:', error);
    await api.sendMessage({
      chat_id: ADMIN_CHAT_ID,
      text: '❌ Broadcast stopped.\n\n• Not marked completed\n• Check job status and unresolved recipients first',
    });
    return;
  }

  const report = formatBroadcastJobStatus(result.job, result.deliveryCounts);
  try {
    await sendAdminMessage({
      chat_id: ADMIN_CHAT_ID,
      text: result.processingError
        ? `${report}\n\n⚠️ Delivery stopped after a save error. Unknown outcomes are not retried.`
        : report,
      reply_markup: createBroadcastJobKeyboard(result.job, result.deliveryCounts),
    });
  } catch (error) {
    logError('Broadcast processing finished, but the admin report could not be sent:', error);
  }
}

async function handleUserSelection(callbackQuery, userId) {
  let user;
  try {
    user = await getRegisteredUser(userId);
  } catch (error) {
    logError('Failed to look up the selected registered user:', error);
    await editAdminMessage(
      callbackQuery,
      '❌ Could not verify that user. Active conversation unchanged.',
      createAdminPanelBackKeyboard(),
    );
    return;
  }

  if (!user) {
    await editAdminMessage(
      callbackQuery,
      '❌ User no longer registered. Refresh the list.',
      createAdminPanelBackKeyboard(),
    );
    return;
  }

  let activeUserChanged;
  try {
    const previousActiveUserId = await getActiveUserId();
    activeUserChanged = !isSameTelegramUserId(previousActiveUserId, userId);
    await saveActiveUserId(userId);
  } catch (error) {
    logError('Failed to read or save the selected active conversation:', error);
    await editAdminMessage(
      callbackQuery,
      '❌ Could not save the active conversation. Selection not confirmed.',
      createAdminPanelBackKeyboard(),
    );
    return;
  }

  await editAdminMessage(
    callbackQuery,
    `✅ Active user: ${formatUserDisplayName(user)} · ID ${userId}\n\n${activeUserChanged ? 'This user is now active.\n\n' : ''}Message them from the panel.`,
    createAdminPanelKeyboard(),
  );
}

export default async function (callbackQuery) {
  if (!callbackQuery?.id) return;

  if (callbackQuery.data?.startsWith('whisper:')) {
    try {
      if (callbackQuery.data.startsWith('whisper:i:')) {
        await handleInlineWhisperCallback(callbackQuery);
      } else if (callbackQuery.data.startsWith('whisper:g:')) {
        await handleGuestWhisperCallback(callbackQuery);
      } else {
        await handleEphemeralWhisperCallback(callbackQuery);
      }
    } catch (error) {
      logError('Could not handle a whisper reveal:', error);
      try {
        await api.answerCallbackQuery({
          callback_query_id: callbackQuery.id,
          text: 'Could not reveal. Try again later.',
          show_alert: true,
        });
      } catch (answerError) {
        logError('Could not notify the user about a whisper reveal error:', answerError);
      }
    }
    return;
  }

  if (
    callbackQuery.from?.id !== ADMIN_USER_ID ||
    callbackQuery.message?.chat?.id !== ADMIN_CHAT_ID
  ) {
    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: 'Unauthorized',
      show_alert: true,
    });
    return;
  }

  await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });

  switch (callbackQuery.data) {
    case 'admin:panel':
      await showAdminPanel(callbackQuery);
      return;

    case 'admin:setactive':
      await editAdminMessage(
        callbackQuery,
        'Use /setactive <user_id>.',
        createAdminPanelBackKeyboard(),
      );
      return;

    case 'admin:clearactive':
      try {
        await saveActiveUserId(null);
      } catch (error) {
        logError('Failed to clear the active conversation from the admin panel:', error);
        await editAdminMessage(
          callbackQuery,
          '❌ Could not clear the active conversation. Check the logs.',
          createAdminPanelBackKeyboard(),
        );
        return;
      }

      await showAdminPanel(callbackQuery);
      return;

    case 'admin:help':
      await editAdminMessage(
        callbackQuery,
        ADMIN_HELP_TEXT,
        createAdminPanelBackKeyboard(),
      );
      return;

    case 'admin:donate':
      if (callbackQuery.message.chat.type === 'private') {
        try {
          await api.sendWidget({
            chat_id: callbackQuery.message.chat.id,
            html: DONATION_WIDGET_HTML,
          });
          await editAdminMessage(
            callbackQuery,
            '✅ Donation widget sent below.',
            createAdminPanelBackKeyboard(),
          );
          return;
        } catch (error) {
          logError('Failed to send the donation widget; falling back to text:', error);
        }
      }
      await editAdminMessage(
        callbackQuery,
        DONATION_MESSAGE,
        createAdminPanelBackKeyboard(),
        DONATION_MESSAGE_OPTIONS,
      );
      return;

    case 'admin:users':
      await editUsersPage(callbackQuery, 1);
      return;

    case 'admin:stats':
      await showStatistics(callbackQuery);
      return;

    case 'admin:confirm_broadcast':
      await confirmBroadcast(callbackQuery);
      return;

    case 'admin:broadcast':
      try {
        await startBroadcastCapture();
      } catch (error) {
        logError('Failed to start broadcast content capture from the admin panel:', error);
        if (error?.code === 'BROADCAST_ALREADY_QUEUED') {
          await sendAdminMessage({
            chat_id: ADMIN_CHAT_ID,
            text: error.message,
            reply_markup: {
              inline_keyboard: [
                [{ text: 'Review queued broadcast', callback_data: 'admin:confirm_broadcast' }],
                [{ text: 'Cancel queued broadcast', callback_data: 'admin:cancel_broadcast' }],
                [{ text: 'Admin Panel', callback_data: 'admin:panel' }],
              ],
            },
          });
        } else {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Could not start the broadcast. Check the logs.',
          });
        }
        return;
      }

      await sendAdminMessage({
        chat_id: ADMIN_CHAT_ID,
        text: '📣 Send the broadcast content.\n\n• Text, photo, video, document, voice, or sticker\n• Cancel Broadcast to abort',
        reply_markup: {
          inline_keyboard: [[{ text: 'Cancel Broadcast', callback_data: 'admin:cancel_broadcast' }]],
        },
      });
      return;

    case 'admin:cancel_broadcast':
      try {
        await cancelBroadcast();
      } catch (error) {
        logError('Failed to cancel broadcast composition from the admin panel:', error);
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

    default:
      if (callbackQuery.data?.startsWith('admin:send_broadcast:')) {
        const match = /^admin:send_broadcast:([1-9]\d*)$/.exec(callbackQuery.data);
        const jobId = match ? Number(match[1]) : null;
        if (!Number.isSafeInteger(jobId)) {
          await api.sendMessage({
            chat_id: ADMIN_CHAT_ID,
            text: '❌ Invalid send request. Reopen the broadcast confirmation.',
          });
          return;
        }
        await sendBroadcast(callbackQuery, jobId);
        return;
      }

      if (callbackQuery.data?.startsWith('u:p:')) {
        const page = parseUsersPageCallback(callbackQuery.data);
        if (page === null) {
          await editAdminMessage(
            callbackQuery,
            '❌ Invalid request. Open Users again.',
            createAdminPanelBackKeyboard(),
          );
          return;
        }
        await editUsersPage(callbackQuery, page);
        return;
      }

      if (callbackQuery.data?.startsWith('u:s:')) {
        const userId = parseUserSelectionCallback(callbackQuery.data);
        if (userId === null) {
          await editAdminMessage(
            callbackQuery,
            '❌ Invalid selection. Open Users again.',
            createAdminPanelBackKeyboard(),
          );
          return;
        }
        await handleUserSelection(callbackQuery, userId);
        return;
      }
  }
}
