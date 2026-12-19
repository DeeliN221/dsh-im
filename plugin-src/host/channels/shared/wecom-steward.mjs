import { isWecomIndividual } from '../../../../src/channels/shared/wecom-recipient.mjs';
import { createStewardClient } from '../../steward.mjs';
import { stewardAccountFingerprint } from '../../../../src/channels/shared/steward-account.mjs';
import { evaluateInboundAccess } from '../../../../src/channels/shared/inbound-access.mjs';

/** Register the running account only. A replacement must not inherit its predecessor's route. */
export function wecomStewardFactory(steward, channel, store, config) {
  if (!steward) return undefined;
  const { botId, corpId, agentId, remoteBotId } = config;
  const fields = channel === 'wecom' ? [botId, remoteBotId] : [botId, corpId, agentId];
  if (!fields.every(value => typeof value === 'string' && value.trim())) return undefined;
  const account = stewardAccountFingerprint(channel, config);
  const exists = () => {
    const current = store.get(botId);
    return Boolean(current && stewardAccountFingerprint(channel, current) === account);
  };
  return (runtime, policy) => createStewardClient(steward, steward.register({
    channel, botId, exists,
    account: () => account,
    cachedAccount: () => account,
    connected: () => runtime.status.ready,
    canAccess: (senderIds) => Boolean(policy) && isWecomIndividual(senderIds) && evaluateInboundAccess(policy, {
      conversationType: 'direct', senderIds, isCommand: true,
    }).allowed,
    send: (chatId, text, options) => runtime.sendProactiveText({ kind: 'user', route: { chatId } }, text, { ...options, format: 'markdown' }),
  }));
}
