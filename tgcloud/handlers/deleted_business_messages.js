import { handleDeletedBusinessMessages } from '../lib/business.js';

export default async function (input) {
  try {
    await handleDeletedBusinessMessages(input);
  } catch (error) {
    console.error('Could not handle deleted_business_messages:', {
      name: error?.name,
      code: error?.code,
      message: String(error?.description ?? error?.message ?? error).slice(0, 800),
    });
  }
}
