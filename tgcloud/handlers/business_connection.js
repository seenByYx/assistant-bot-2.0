import { handleBusinessConnection } from '../lib/business.js';

export default async function (input) {
  try {
    await handleBusinessConnection(input);
  } catch (error) {
    console.error('Could not handle business_connection:', {
      name: error?.name,
      code: error?.code,
      message: String(error?.description ?? error?.message ?? error).slice(0, 800),
    });
  }
}
