import { db } from 'sdk';
import { eq } from 'sdk/db';

import { activeConversation, broadcastState } from '../schema.js';

const ACTIVE_CONVERSATION_ID = 1;
const BROADCAST_STATE_ID = 1;

export function createAdminPanelKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: 'Broadcast', callback_data: 'admin:broadcast' },
        { text: 'Confirm Broadcast', callback_data: 'admin:confirm_broadcast' },
      ],
      [
        { text: 'Cancel Broadcast', callback_data: 'admin:cancel_broadcast' },
        { text: 'Stats', callback_data: 'admin:stats' },
      ],
      [
        { text: 'Clear Active', callback_data: 'admin:clearactive' },
        { text: 'Set Active', callback_data: 'admin:setactive' },
      ],
      [
        { text: 'Donate', callback_data: 'admin:donate' },
        { text: 'Users', callback_data: 'admin:users' },
      ],
      [{ text: 'Help', callback_data: 'admin:help' }],
    ],
  };
}

export async function getActiveUserId() {
  const activeConversationRow = await db
    .select()
    .from(activeConversation)
    .where(eq(activeConversation.id, ACTIVE_CONVERSATION_ID))
    .get();

  return activeConversationRow?.userId ?? null;
}

export function isSameTelegramUserId(firstUserId, secondUserId) {
  if (firstUserId == null || secondUserId == null) {
    return firstUserId == null && secondUserId == null;
  }

  return String(firstUserId) === String(secondUserId);
}

export async function saveActiveUserId(userId) {
  await db
    .insert(activeConversation)
    .values({
      id: ACTIVE_CONVERSATION_ID,
      userId,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .onConflictDoUpdate({
      target: activeConversation.id,
      set: {
        userId,
        updatedAt: Math.floor(Date.now() / 1000),
      },
    })
    .run();
}

export async function getBroadcastStatistics() {
  return db
    .select({
      waitingForContent: broadcastState.waitingForContent,
      pendingPayload: broadcastState.pendingPayload,
    })
    .from(broadcastState)
    .where(eq(broadcastState.id, BROADCAST_STATE_ID))
    .get();
}
