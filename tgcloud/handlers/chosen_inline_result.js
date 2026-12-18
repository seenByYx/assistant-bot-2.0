import { handleWhisperChosenInlineResult } from '../lib/whisper.js';

export default async function (chosenResult) {
  if (!chosenResult?.result_id || !chosenResult?.from?.id) return;
  await handleWhisperChosenInlineResult(chosenResult);
}
