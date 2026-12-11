export const SET_MESSAGE_MODE_ENDPOINT = 'bot.message-mode.set';

/**
 * Steering is the shipped default: a plain message sent while the bot is busy
 * joins the running turn without asking for the "/steer" prefix. Queueing is
 * the opt-in exception, so only an explicit 'queue' is persisted per bot.
 */
export const DEFAULT_BUSY_MESSAGE_MODE = 'steer';

export function normalizeBusyMessageMode(value) {
  return value === 'queue' ? 'queue' : DEFAULT_BUSY_MESSAGE_MODE;
}

export function validateBusyMessageMode(value) {
  if (value !== 'queue' && value !== 'steer') {
    throw new TypeError('Message mode must be queue or steer');
  }
  return value;
}

export function validMessageModePayload(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    && Object.keys(payload).length === 2
    && typeof payload.botId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload.botId)
    && (payload.busyMessageMode === 'queue' || payload.busyMessageMode === 'steer');
}
