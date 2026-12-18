import { handleGuestWhisperMessage } from '../lib/whisper.js';

function logError(error) {
  const details = String(error?.description ?? error?.message ?? error)
    .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
    .slice(0, 800);
  console.error('Could not handle a Guest Mode message:', {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: details,
  });
}

export default async function (message) {
  try {
    await handleGuestWhisperMessage(message);
  } catch (error) {
    logError(error);
  }
}
