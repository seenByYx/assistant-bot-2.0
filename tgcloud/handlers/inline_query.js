import { api } from 'sdk';

import { handleWhisperInlineQuery } from '../lib/whisper.js';

function logError(error) {
  const details = String(error?.description ?? error?.message ?? error)
    .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
    .slice(0, 800);
  console.error('Could not handle a whisper inline query:', {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: details,
  });
}

export default async function (inlineQuery) {
  if (!inlineQuery?.id) return;

  try {
    await handleWhisperInlineQuery(inlineQuery);
  } catch (error) {
    logError(error);
    try {
      await api.answerInlineQuery({
        inline_query_id: inlineQuery.id,
        results: [],
        cache_time: 0,
        is_personal: true,
      });
    } catch (answerError) {
      logError(answerError);
    }
  }
}
