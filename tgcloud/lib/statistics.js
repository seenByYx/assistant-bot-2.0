import { db } from 'sdk';

import { messageLinks, users } from '../schema.js';
import { USER_RATE_LIMIT_SECONDS } from './config.js';
import { getActiveUserId, getBroadcastStatistics } from './admin-panel.js';

function escapeMarkdown(value) {
  return String(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\`*_{}\[\]()#+.!|>~-])/g, '\\$1');
}

export async function getStatisticsRichMessage(title = 'Statistics', activeUserLabel = null) {
  const [userCount, activeUserId, trackedLinkCount, broadcast] = await Promise.all([
    db.$count(users),
    getActiveUserId(),
    db.$count(messageLinks),
    getBroadcastStatistics(),
  ]);

  const activeUser = activeUserLabel ??
    (activeUserId == null ? 'None' : `ID ${activeUserId}`);
  const broadcastStatus = broadcast
    ? `waiting: ${broadcast.waitingForContent ? 'yes' : 'no'} · queued: ${broadcast.pendingPayload ? 'yes' : 'no'}`
    : 'not set up';

  return {
    markdown: [
      `# ${escapeMarkdown(title)}`,
      '',
      '| Metric | Value |',
      '| --- | --- |',
      `| Registered users | ${userCount} |`,
      `| Active conversation | ${escapeMarkdown(activeUser)} |`,
      `| Tracked messages | ${trackedLinkCount} |`,
      `| Broadcast | ${escapeMarkdown(broadcastStatus)} |`,
      `| User rate limit | ${USER_RATE_LIMIT_SECONDS}s |`,
      '',
      '*Saved state only, not live delivery.*',
    ].join('\n'),
  };
}
