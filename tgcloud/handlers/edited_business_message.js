import { handleEditedBusinessMessage } from '../lib/business.js';

export default async function (input) {
  try {
    await handleEditedBusinessMessage(input);
  } catch (error) {
    console.error('Could not handle edited_business_message:', {
      name: error?.name,
      code: error?.code,
      message: String(error?.description ?? error?.message ?? error).slice(0, 800),
    });
  }
}
