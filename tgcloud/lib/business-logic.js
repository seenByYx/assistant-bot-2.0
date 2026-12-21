// Pure helpers for Telegram Business (Chat Automation) features.
// No SDK imports: unit-tested directly.

export const AWAY_COOLDOWN_SECONDS = 60 * 60;
export const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

export const DEFAULT_SETTINGS = {
  awayEnabled: false,
  awayMessage: 'I am away right now. I will reply soon.',
  welcomeEnabled: false,
  welcomeMessage: 'Hi! Thanks for messaging. I will reply soon.',
  keywords: {},
};

// Parse an owner command typed in a business chat, e.g. ".away on".
// Returns { name, rest } or null when the text is not a command.
export function parseOwnerCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^\.([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  return { name: match[1].toLowerCase(), rest: (match[2] ?? '').trim() };
}

// ".keyword price = It costs 100" -> { word: 'price', reply: '...' }
export function parseKeywordRule(rest) {
  const match = /^(\S+)\s*=\s*([\s\S]+)$/.exec(rest ?? '');
  if (!match) return null;
  const word = match[1].toLowerCase();
  const reply = match[2].trim();
  if (!word || !reply) return null;
  return { word, reply };
}

// First keyword (whole word, case-insensitive) found in the text.
export function matchKeyword(text, keywords) {
  if (typeof text !== 'string' || !keywords) return null;
  const words = new Set(
    text.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean),
  );
  for (const [word, reply] of Object.entries(keywords)) {
    if (words.has(word.toLowerCase())) return { word, reply };
  }
  return null;
}

// Decide the single auto-reply for an incoming message, if any.
// Priority: welcome (first contact) > keyword > away.
export function decideAutoReply({ settings, text, isFirstContact, lastAwayReplyAt, now }) {
  const s = { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
  if (s.welcomeEnabled && isFirstContact) {
    return { kind: 'welcome', text: s.welcomeMessage };
  }
  const keyword = matchKeyword(text, s.keywords);
  if (keyword) return { kind: 'keyword', text: keyword.reply };
  if (
    s.awayEnabled &&
    (!lastAwayReplyAt || now - lastAwayReplyAt >= AWAY_COOLDOWN_SECONDS)
  ) {
    return { kind: 'away', text: s.awayMessage };
  }
  return null;
}

export function displayName(user) {
  if (!user) return 'Unknown';
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ');
  if (name) return name;
  return user.username ? `@${user.username}` : `User ${user.id}`;
}

export function truncate(text, limit = 1000) {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export const OWNER_COMMANDS = new Set([
  'away', 'awaymsg', 'welcome', 'welcomemsg', 'keyword', 'delkeyword',
  'keywords', 'whisper', 'bio', 'name', 'status', 'help',
]);
