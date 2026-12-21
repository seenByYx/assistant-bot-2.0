import { handleBusinessMessage } from '../lib/business.js';

export default async function (input) {
  try {
    await handleBusinessMessage(input);
  } catch (error) {
    console.error('Could not handle business_message:', {
      name: error?.name,
      code: error?.code,
      message: String(error?.description ?? error?.message ?? error).slice(0, 800),
    });
  }
}
