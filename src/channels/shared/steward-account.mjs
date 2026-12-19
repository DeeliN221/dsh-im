import { createHash } from 'node:crypto';

const CHANNELS = new Set(['weixin', 'wecom', 'wecomApp', 'feishu']);

/**
 * Derive the stable account fingerprint exposed to steward for one bot.
 * @param {string} channel external channel name
 * @param {object} identity channel-specific identity fields
 * @returns {string} 64-character lowercase SHA-256 hex digest
 */
export function stewardAccountFingerprint(channel, identity = {}) {
  if (!CHANNELS.has(channel)) throw new TypeError(`Unsupported steward channel: ${channel}`);
  let payload;
  if (channel === 'feishu') {
    payload = { provider: 'feishu', domain: identity.domain, appId: identity.appId, botOpenId: identity.botOpenId };
  } else if (channel === 'weixin') {
    payload = { version: 1, channel: 'weixin', botId: identity.botId, accountId: identity.accountId, ownerUserId: identity.ownerUserId, baseUrl: identity.baseUrl };
  } else if (channel === 'wecom') {
    payload = { version: 1, channel: 'wecom', botId: identity.botId, remoteBotId: identity.remoteBotId };
  } else {
    payload = { version: 1, channel: 'wecomApp', botId: identity.botId, corpId: identity.corpId, agentId: identity.agentId };
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
