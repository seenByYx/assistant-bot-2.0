import { table, integer, text, boolean, json, primaryKey } from 'sdk/db';

// Registered Telegram users.
export const users = table('users', {
  tgId: integer('tg_id').primaryKey(),
  username: text('username'),
  firstName: text('first_name'),
  lastName: text('last_name'),
  registeredAt: integer('registered_at').notNull(),
  lastMessageAt: integer('last_message_at'),
});

// Tracks the currently selected admin conversation.
export const activeConversation = table('active_conversation', {
  id: integer('id').primaryKey(),
  userId: integer('user_id'),
  updatedAt: integer('updated_at').notNull(),
});

// Maps messages forwarded to the admin back to their original users.
export const messageLinks = table('message_links', {
  forwardedMessageId: integer('forwarded_message_id').primaryKey(),
  userId: integer('user_id').notNull(),
  userMessageId: integer('user_message_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

// Persistent bot settings, including night mode.
export const botSettings = table('bot_settings', {
  key: text('key').primaryKey(),
  value: json('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// Stores the current broadcast composition state.
export const broadcastState = table('broadcast_state', {
  id: integer('id').primaryKey(),
  waitingForContent: boolean('waiting_for_content').notNull(),
  pendingPayload: json('pending_payload'),
  pendingJobId: integer('pending_job_id'),
  pendingCompositionKey: text('pending_composition_key'),
  updatedAt: integer('updated_at').notNull(),
});

// Immutable payload and recipient snapshot for each broadcast attempt.
export const broadcastJobs = table('broadcast_jobs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  compositionKey: text('composition_key').notNull().unique(),
  payload: json('payload').notNull(),
  status: text('status').notNull(),
  recipientSnapshot: json('recipient_snapshot').notNull(),
  recipientCount: integer('recipient_count').notNull(),
  snapshotAt: integer('snapshot_at').notNull(),
  createdAt: integer('created_at').notNull(),
  startedAt: integer('started_at'),
  updatedAt: integer('updated_at').notNull(),
  completedAt: integer('completed_at'),
});

// Per-recipient outcomes; "unknown" outcomes must not be retried automatically.
export const broadcastJobDeliveries = table('broadcast_job_deliveries', {
  jobId: integer('job_id').notNull(),
  userId: integer('user_id').notNull(),
  status: text('status').notNull(),
  attemptCount: integer('attempt_count').notNull(),
  lastAttemptAt: integer('last_attempt_at'),
  messageId: integer('message_id'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  retryAt: integer('retry_at'),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  jobRecipient: primaryKey({ columns: [t.jobId, t.userId] }),
}));

// Stores the most recent broadcast's delivery message IDs.
export const broadcastDeliveries = table('broadcast_deliveries', {
  userId: integer('user_id').primaryKey(),
  messageId: integer('message_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

// Persistent whisper messages.
export const whispers = table('whispers', {
  id: text('id').primaryKey(),
  mode: text('mode'),
  chatId: integer('chat_id'),
  senderId: integer('sender_id').notNull(),
  recipientId: integer('recipient_id'),
  recipientUsername: text('recipient_username'),
  recipientName: text('recipient_name'),
  inlineMessageId: text('inline_message_id'),
  everyone: boolean('everyone').notNull(),
  messageText: text('message_text'),
  mediaType: text('media_type'),
  fileId: text('file_id'),
  caption: text('caption'),
  advanced: boolean('advanced').notNull(),
  opened: boolean('opened').notNull(),
  createdAt: integer('created_at').notNull(),
  openedAt: integer('opened_at'),
});

// Tracks users who are in the middle of creating a whisper.
export const whisperCreationState = table('whisper_creation_state', {
  userId: integer('user_id').primaryKey(),
  stage: text('stage').notNull(),
  chatId: integer('chat_id'),
  recipientId: integer('recipient_id'),
  recipientUsername: text('recipient_username'),
  whisperId: text('whisper_id'),
  everyone: boolean('everyone').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// Last whisper recipients per sender, shown as recent users in
// inline results (like PsstRobot). One row per sender/recipient.
export const whisperRecentRecipients = table('whisper_recent_recipients', {
  senderId: integer('sender_id').notNull(),
  recipientKey: text('recipient_key').notNull(),
  recipientId: integer('recipient_id'),
  recipientUsername: text('recipient_username'),
  recipientName: text('recipient_name'),
  lastSentAt: integer('last_sent_at').notNull(),
}, (t) => ({
  senderRecipient: primaryKey({ columns: [t.senderId, t.recipientKey] }),
}));

// Tracks which users have received the night-mode auto-reply.
export const nightModeReplies = table('night_mode_replies', {
  userId: integer('user_id').primaryKey(),
  repliedAt: integer('replied_at').notNull(),
});
// Telegram Business (Chat Automation) connection for the owner.
export const businessConnections = table('business_connections', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  isEnabled: boolean('is_enabled').notNull(),
  rights: json('rights'),
  updatedAt: integer('updated_at').notNull(),
});

// Chats seen through the business connection (welcome / away cooldown).
export const businessChats = table('business_chats', {
  connectionId: text('connection_id').notNull(),
  chatId: integer('chat_id').notNull(),
  firstSeenAt: integer('first_seen_at').notNull(),
  lastAwayReplyAt: integer('last_away_reply_at'),
}, (t) => ({
  connectionChat: primaryKey({ columns: [t.connectionId, t.chatId] }),
}));

// Recent business-chat messages, so deleted/edited ones can be reported
// to the owner. Pruned after 7 days.
export const businessMessageCache = table('business_message_cache', {
  connectionId: text('connection_id').notNull(),
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  senderId: integer('sender_id'),
  senderName: text('sender_name'),
  text: text('text'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  connectionChatMessage: primaryKey({
    columns: [t.connectionId, t.chatId, t.messageId],
  }),
}));
