import { db } from 'sdk';
import { asc, eq } from 'sdk/db';

import { users } from '../schema.js';

export const USERS_PAGE_SIZE = 8;

export function parseUsersPageArg(args) {
  if (args.length === 0) return 1;
  if (args.length !== 1 || !/^\d+$/.test(args[0])) return null;

  const page = Number(args[0]);
  return Number.isSafeInteger(page) && page >= 1 ? page : null;
}

export function parseUsersPageCallback(data) {
  const match = /^u:p:(\d+)$/.exec(data ?? '');
  if (!match) return null;

  const page = Number(match[1]);
  return Number.isSafeInteger(page) && page >= 1 ? page : null;
}

export function parseUserSelectionCallback(data) {
  const match = /^u:s:([1-9]\d{0,15})$/.exec(data ?? '');
  if (!match) return null;

  const userId = Number(match[1]);
  return Number.isSafeInteger(userId) ? userId : null;
}

function createUsersPageCallback(page) {
  return `u:p:${page}`;
}

function displayName(user) {
  const name = [user.firstName, user.lastName]
    .filter(Boolean)
    .join(' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return name || `User ${user.tgId}`;
}

function formatLastActivity(timestamp, now) {
  if (timestamp == null || !Number.isFinite(Number(timestamp))) return 'activity unknown';
  const elapsedSeconds = Math.max(0, now - Number(timestamp));
  if (elapsedSeconds < 60) return 'active just now';
  if (elapsedSeconds < 3600) return `active ${Math.floor(elapsedSeconds / 60)}m ago`;
  if (elapsedSeconds < 86400) return `active ${Math.floor(elapsedSeconds / 3600)}h ago`;
  return `active ${Math.floor(elapsedSeconds / 86400)}d ago`;
}

function truncate(value, maxLength) {
  const characters = [...value];
  return characters.length <= maxLength
    ? value
    : `${characters.slice(0, maxLength - 1).join('')}…`;
}

export function escapeMarkdown(value) {
  return String(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\`*_{}\[\]()#+.!|>~-])/g, '\\$1');
}

function createUsersKeyboard(userRows, page, totalPages) {
  const rows = userRows.map((user) => [{
    text: `Select ${truncate(displayName(user), 22)} · ${user.tgId}`,
    callback_data: `u:s:${user.tgId}`,
  }]);

  const navigation = [];
  if (page > 1) {
    navigation.push({
      text: '‹ Previous',
      callback_data: createUsersPageCallback(page - 1),
    });
  }
  if (page < totalPages) {
    navigation.push({
      text: 'Next ›',
      callback_data: createUsersPageCallback(page + 1),
    });
  }
  if (navigation.length) rows.push(navigation);

  rows.push([{ text: 'Back', callback_data: 'admin:panel' }]);
  return { inline_keyboard: rows };
}

export async function buildUsersPage(requestedPage, activeUserId = null) {
  const total = await db.$count(users);
  const totalPages = Math.max(1, Math.ceil(total / USERS_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const projection = {
    tgId: users.tgId,
    username: users.username,
    firstName: users.firstName,
    lastName: users.lastName,
    lastMessageAt: users.lastMessageAt,
  };

  async function getPageRows(pageNumber) {
    return db.select(projection)
      .from(users)
      .orderBy(asc(users.tgId))
      .limit(USERS_PAGE_SIZE)
      .offset((pageNumber - 1) * USERS_PAGE_SIZE)
      .all();
  }

  let userRows = await getPageRows(page);

  let resolvedPage = page;
  let resolvedTotal = total;
  let resolvedTotalPages = totalPages;
  if (total > 0 && userRows.length === 0) {
    resolvedTotal = await db.$count(users);
    resolvedTotalPages = Math.max(1, Math.ceil(resolvedTotal / USERS_PAGE_SIZE));
    resolvedPage = Math.min(page, resolvedTotalPages);
    userRows = await getPageRows(resolvedPage);
  }

  let text;
  const now = Math.floor(Date.now() / 1000);
  if (resolvedTotal === 0) {
    text = 'No registered users yet.';
  } else if (userRows.length === 0) {
    text = 'No users on this page. Refresh the list.';
  } else {
    const lines = [
      `• Total: ${resolvedTotal}`,
      `• Page: ${resolvedPage}/${resolvedTotalPages}`,
      '',
      ...userRows.map((user) => {
        const username = user.username ? ` · @${user.username}` : '';
        return `${displayName(user)}${username} · ID ${user.tgId} · ${formatLastActivity(user.lastMessageAt, now)}`;
      }),
    ];
    text = lines.join('\n');
  }

  const markdown = resolvedTotal === 0 || userRows.length === 0
    ? `# Registered Users\n\n${escapeMarkdown(text)}`
    : [
      '# Registered Users',
      '',
      `**Total:** ${resolvedTotal} · **Page:** ${resolvedPage}/${resolvedTotalPages}`,
      '',
      '| Status | Name | Telegram ID | Username | Last activity |',
      '| --- | --- | --- | --- | --- |',
      ...userRows.map((user) => [
        activeUserId != null && String(user.tgId) === String(activeUserId) ? '🟢' : '🟥',
        escapeMarkdown(displayName(user)),
        user.tgId,
        user.username ? `@${escapeMarkdown(user.username)}` : '—',
        escapeMarkdown(formatLastActivity(user.lastMessageAt, now)),
      ].join(' | ')),
    ].join('\n');

  return {
    text,
    rich_message: { markdown },
    reply_markup: createUsersKeyboard(userRows, resolvedPage, resolvedTotalPages),
  };
}

export async function getRegisteredUser(userId) {
  return db
    .select({
      tgId: users.tgId,
      username: users.username,
      firstName: users.firstName,
      lastName: users.lastName,
    })
    .from(users)
    .where(eq(users.tgId, userId))
    .get();
}

export function formatUserDisplayName(user) {
  return displayName(user);
}
