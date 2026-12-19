import { createStewardClient } from '../../steward.mjs';
import { stewardAccountFingerprint } from '../../../../src/channels/shared/steward-account.mjs';
import { evaluateInboundAccess } from '../../../../src/channels/shared/inbound-access.mjs';

function codedError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** Fingerprint the configured account, or report that its identity is not available yet. */
export function stewardAccountFor(channel, config) {
  try {
    return stewardAccountFingerprint(channel, config);
  } catch (cause) {
    throw codedError('bot-not-connected', 'Account fingerprint unavailable', cause);
  }
}

/**
 * Register a running account with the shared steward service for channels whose
 * delivery and authorization are channel-agnostic except for the proactive target.
 */
export function channelStewardFactory(steward, channel, {
  botId,
  exists,
  account,
  cachedAccount,
  connected,
  send,
}) {
  if (!steward) return undefined;
  return (runtime, policy) => createStewardClient(steward, steward.register({
    channel,
    botId,
    exists,
    account,
    cachedAccount,
    connected: () => {
      if (typeof connected === 'function') return connected(runtime);
      return runtime.status?.ready === true;
    },
    canAccess: (senderIds) => {
      try {
        return Boolean(policy)
          && evaluateInboundAccess(policy, {
            conversationType: 'direct', senderIds, isCommand: true,
          }).allowed === true;
      } catch {
        return false;
      }
    },
    send: (chatId, text, options) => send(runtime, chatId, text, options),
  }));
}
