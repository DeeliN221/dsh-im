import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isWecomIndividual } from '../../src/channels/shared/wecom-recipient.mjs';

const CHANNELS = new Set(['weixin', 'wecom', 'wecomApp', 'feishu']);
const HEX64 = /^[a-f0-9]{64}$/;
const TRUST_TTL_MS = 30 * 60 * 1000;
const TRUST_LIMIT = 10_000;
const NOT_STARTED_CODES = new Set([
  'bot-not-connected', 'capability-unavailable', 'aborted', 'bad-request',
  'unknown-bot', 'account-changed', 'access-denied',
]);

function codedError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function digestRoute(route) {
  return createHash('sha256').update(JSON.stringify([
    route.version,
    route.channel,
    route.botId,
    route.account,
    route.chatType,
    route.senderId,
    route.chatId,
    route.conversationKey,
    route.target,
  ])).digest('hex');
}

function externalChannel(channel) {
  return channel === 'wecom-app' ? 'wecomApp' : channel;
}

function conversationKey(channel, senderId) {
  if (channel === 'weixin' || channel === 'wecomApp' || channel === 'feishu') {
    return `p2p:${senderId}`;
  }
  return `direct:${senderId}`;
}

function privatePair(channel, senderId, chatId) {
  if (channel === 'feishu') return true; // Feishu authenticates the p2p chat at intake.
  if (chatId !== senderId) return false;
  if (channel === 'weixin') return !/[\s\p{Cc}]|@chatroom$/iu.test(senderId);
  return isWecomIndividual(senderId);
}

function targetFor(channel, senderId, chatId) {
  if (channel === 'weixin') return { kind: 'user', route: { toUserId: senderId } };
  if (channel === 'wecom' || channel === 'wecomApp') return { kind: 'user', route: { chatId } };
  return { kind: 'user', route: { openId: senderId } };
}

function routeFor(channel, botId, account, senderId, chatId) {
  const body = {
    version: 1,
    channel,
    botId,
    account,
    chatType: 'direct',
    senderId,
    chatId,
    conversationKey: conversationKey(channel, senderId),
    target: targetFor(channel, senderId, chatId),
  };
  return { ...body, digest: digestRoute(body) };
}

function checkRoute(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route)
    || route.version !== 1 || !CHANNELS.has(route.channel)
    || typeof route.botId !== 'string' || !route.botId
    || typeof route.senderId !== 'string' || !route.senderId
    || typeof route.chatId !== 'string' || !route.chatId
    || typeof route.account !== 'string' || !HEX64.test(route.account)) {
    throw codedError('bad-request', 'Invalid steward route');
  }
  if (route.chatType !== 'direct' || !privatePair(route.channel, route.senderId, route.chatId)) {
    throw codedError('not-private', 'Only direct chats are supported');
  }
  const expected = routeFor(route.channel, route.botId, route.account, route.senderId, route.chatId);
  if (route.conversationKey !== expected.conversationKey || route.digest !== expected.digest
    || !isDeepStrictEqual(route.target, expected.target)) {
    throw codedError('route-changed', 'Steward route no longer matches');
  }
}

function normalizeMessageIds(value) {
  const raw = Array.isArray(value) ? value : [value];
  return raw.filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean);
}

function normalizeMessageIdsFromResult(result) {
  if (!result || typeof result !== 'object') return [];
  if (Array.isArray(result.messageIds)) return normalizeMessageIds(result.messageIds);
  if (typeof result.messageId === 'string') return normalizeMessageIds(result.messageId);
  return [];
}

function normalizeReplyTo(replyTo) {
  if (!replyTo || typeof replyTo !== 'object' || Array.isArray(replyTo)) return undefined;
  const normalized = {};
  if (typeof replyTo.messageId === 'string' && replyTo.messageId.trim()) {
    normalized.messageId = replyTo.messageId.trim();
  }
  if (typeof replyTo.content === 'string' && replyTo.content) normalized.content = replyTo.content;
  if (Array.isArray(replyTo.attachments)) {
    normalized.attachments = replyTo.attachments.map((item) => ({ ...item }));
  }
  if (Array.isArray(replyTo.images)) {
    normalized.images = replyTo.images.map((item) => ({ ...item, kind: 'image' }));
  }
  if (Array.isArray(replyTo.files)) {
    normalized.files = replyTo.files.map((item) => ({ ...item, kind: 'file' }));
  }
  if (typeof replyTo.unavailableReason === 'string') {
    normalized.unavailableReason = replyTo.unavailableReason;
  }
  if (typeof replyTo.load === 'function') normalized.load = replyTo.load;
  return Object.keys(normalized).length ? normalized : undefined;
}

/** Host-owned steward registry shared with channel bridges and dshImSteward. */
export function createStewardRuntime() {
  const endpoints = new Map();
  const trusted = new Map();
  const accountCache = new Map();
  let service = null;

  const keyOf = (channel, botId) => `${channel}:${botId}`;
  const trustKey = (channel, botId, account, senderId, chatId) => JSON.stringify([
    channel, botId, account, senderId, chatId,
  ]);
  const dropTrustedFor = (channel, botId) => {
    for (const [raw, entry] of trusted) {
      if (entry.channel === channel && entry.botId === botId) trusted.delete(raw);
    }
  };
  const rememberAccount = (channel, botId, account) => {
    if (typeof account === 'string' && account) accountCache.set(keyOf(channel, botId), account);
  };
  const syncAccount = (endpoint, key) => {
    if (typeof endpoint.cachedAccount === 'function') {
      let current;
      try {
        current = endpoint.cachedAccount();
      } catch (cause) {
        throw codedError('bot-not-connected', 'Account fingerprint unavailable', cause);
      }
      if (typeof current !== 'string' || !HEX64.test(current)) {
        throw codedError('bot-not-connected', 'Account fingerprint unavailable');
      }
      return current;
    }
    const current = accountCache.get(key);
    if (typeof current !== 'string' || !HEX64.test(current)) {
      throw codedError('bot-not-connected', 'Account fingerprint not loaded');
    }
    return current;
  };
  const exists = (endpoint) => {
    try {
      return endpoint.exists() === true;
    } catch (cause) {
      throw codedError('bot-not-connected', 'Bot configuration is unavailable', cause);
    }
  };
  const requireConnected = (endpoint) => {
    if (typeof endpoint.connected !== 'function') return;
    let ready;
    try {
      ready = endpoint.connected();
    } catch (cause) {
      throw codedError('bot-not-connected', 'Bot is not connected', cause);
    }
    if (ready !== true) throw codedError('bot-not-connected', 'Bot is not connected');
  };
  const checkAccount = (endpoint, current, expected) => {
    const { channel, botId } = endpoint;
    if (!runtime.isRegistered(endpoint)) {
      throw codedError('bot-not-connected', 'Bot was unregistered while loading its account');
    }
    if (!exists(endpoint)) throw codedError('unknown-bot', `Unknown bot: ${botId}`);
    if (typeof current !== 'string' || !HEX64.test(current)) {
      throw codedError('bot-not-connected', 'Account fingerprint unavailable');
    }
    rememberAccount(channel, botId, current);
    if ((expected !== undefined && current !== expected) || syncAccount(endpoint, keyOf(channel, botId)) !== current) {
      throw codedError('account-changed', 'Account identity changed');
    }
  };
  const canAccess = (endpoint, senderId) => {
    try {
      return endpoint.canAccess(senderId) === true;
    } catch {
      return false;
    }
  };
  const checkSteward = (route) => {
    try {
      checkRoute(route);
    } catch {
      return false;
    }
    if (!service) throw codedError('bot-not-connected', 'Steward service is not available');
    const key = keyOf(route.channel, route.botId);
    const endpoint = endpoints.get(key);
    if (!endpoint) throw codedError('bot-not-connected', 'Bot is not registered');
    if (!exists(endpoint) || !canAccess(endpoint, route.senderId) || syncAccount(endpoint, key) !== route.account) return false;
    requireConnected(endpoint);
    return true;
  };

  const runtime = {
    attach(next) {
      service = next ?? null;
      return () => { if (service === next) service = null; };
    },
    service: () => service,
    noteAccount: rememberAccount,
    register(provider) {
      if (!provider || typeof provider !== 'object') {
        throw new TypeError('steward provider must be an object');
      }
      const { botId } = provider;
      const channel = externalChannel(provider.channel);
      if (!CHANNELS.has(channel)) throw new TypeError(`Unsupported steward channel: ${provider.channel}`);
      if (typeof botId !== 'string' || !botId) throw new TypeError('steward provider needs botId');
      const key = keyOf(channel, botId);
      if (typeof provider.account !== 'function') {
        throw new TypeError('steward provider needs account()');
      }
      if (typeof provider.send !== 'function') {
        throw new TypeError('steward provider needs send()');
      }
      const endpoint = { ...provider, channel };
      endpoints.set(key, endpoint);
      accountCache.delete(key);
      dropTrustedFor(channel, botId);
      const dispose = () => {
        if (endpoints.get(key) !== endpoint) return;
        endpoints.delete(key);
        accountCache.delete(key);
        dropTrustedFor(channel, botId);
      };
      return { endpoint, key, dispose };
    },
    isRegistered(endpoint) {
      return Boolean(endpoint)
        && endpoints.get(keyOf(endpoint.channel, endpoint.botId)) === endpoint;
    },
    noteDirect(channel, botId, account, senderId, chatId) {
      if (!privatePair(channel, senderId, chatId)) return false;
      const now = Date.now();
      const key = trustKey(channel, botId, account, senderId, chatId);
      trusted.delete(key);
      for (const [raw, entry] of trusted) {
        if (now - entry.at <= TRUST_TTL_MS && trusted.size < TRUST_LIMIT) break;
        trusted.delete(raw);
      }
      trusted.set(key, { at: now, channel, botId });
      return true;
    },
    isTrustedDirect(channel, botId, account, senderId, chatId) {
      const raw = trustKey(channel, botId, account, senderId, chatId);
      const entry = trusted.get(raw);
      if (!entry) return false;
      if (Date.now() - entry.at > TRUST_TTL_MS) {
        trusted.delete(raw);
        return false;
      }
      return true;
    },
    async stewardRoute(channel, botId, account, senderId, chatId) {
      if (!CHANNELS.has(channel)) throw codedError('bad-request', 'Unsupported channel');
      if (typeof senderId !== 'string' || !senderId) {
        throw codedError('bad-request', 'Invalid sender id');
      }
      if (typeof chatId !== 'string' || !chatId) throw codedError('bad-request', 'Invalid chat id');
      if (typeof account !== 'string' || !HEX64.test(account)) throw codedError('bad-request', 'Invalid account fingerprint');
      const endpoint = endpoints.get(keyOf(channel, botId));
      if (!endpoint) throw codedError('bot-not-connected', `Bot is not connected: ${botId}`);
      let current;
      try {
        current = await endpoint.account();
      } catch (cause) {
        throw codedError('capability-unavailable', 'Account fingerprint unavailable', cause);
      }
      checkAccount(endpoint, current, account);
      if (channel === 'feishu') {
        if (!runtime.isTrustedDirect(channel, botId, account, senderId, chatId)) {
          throw codedError('not-private', 'Only direct chats can reach the steward');
        }
      } else if (!privatePair(channel, senderId, chatId)) {
        throw codedError('not-private', 'Only direct chats can reach the steward');
      }
      if (!canAccess(endpoint, senderId)) throw codedError('capability-unavailable', 'Sender is not allowed to use the steward');
      requireConnected(endpoint);
      return routeFor(channel, botId, account, senderId, chatId);
    },
    canSteward(route, { strict = false } = {}) {
      if (strict === true) return checkSteward(route);
      try {
        return checkSteward(route);
      } catch {
        return false;
      }
    },
    async stewardEndpoints() {
      const result = [];
      for (const endpoint of [...endpoints.values()]) {
        const { channel, botId } = endpoint;
        try {
          if (!exists(endpoint)) continue;
          const account = await endpoint.account();
          checkAccount(endpoint, account);
          requireConnected(endpoint);
          result.push({ channel, botId, account });
        } catch {
          // Other live accounts are still available to the owner.
        }
      }
      return result;
    },
    async sendSteward(route, text, options = {}) {
      checkRoute(route);
      if (typeof text !== 'string' || !text) throw codedError('bad-request', 'Invalid text');
      const { channel, botId, account, senderId } = route;
      const owner = service;
      if (!owner) throw codedError('bot-not-connected', 'Steward service is not available');
      const endpoint = endpoints.get(keyOf(channel, botId));
      if (!endpoint || !exists(endpoint)) throw codedError('unknown-bot', `Unknown bot: ${botId}`);
      let current;
      try {
        current = await endpoint.account();
      } catch (cause) {
        throw codedError('bot-not-connected', 'Account fingerprint unavailable', cause);
      }
      const checkDelivery = () => {
        if (service !== owner) throw codedError('bot-not-connected', 'Steward service changed');
        checkAccount(endpoint, current, account);
        if (!canAccess(endpoint, senderId)) throw codedError('access-denied', 'Sender is not allowed to use the steward');
        requireConnected(endpoint);
        if (options.signal?.aborted) throw codedError('aborted', 'Steward send aborted');
      };
      checkDelivery();
      const notStartedErrors = new WeakSet();
      const notStarted = (code) => {
        if (!NOT_STARTED_CODES.has(code)) {
          throw new TypeError(`Unsupported steward not-started code: ${String(code)}`);
        }
        const error = codedError(code, 'Steward send did not start');
        notStartedErrors.add(error);
        return error;
      };
      let result;
      try {
        result = await endpoint.send(senderId, text, { ...options, notStarted, checkDelivery });
      } catch (cause) {
        if (notStartedErrors.has(cause)) throw cause;
        throw codedError('send-result-unknown', 'Steward send result is unknown', cause);
      }
      const messageIds = normalizeMessageIdsFromResult(result);
      return messageIds.length ? { status: 'sent', messageIds } : { status: 'sent' };
    },
  };

  return runtime;
}

/** Create the bridge-facing steward client for one registered endpoint. */
export function createStewardClient(runtime, { endpoint, dispose }) {
  return {
    channel: endpoint.channel,
    botId: endpoint.botId,
    dispose,
    async receive({ senderId, chatId, messageId, text, attachments, replyTo, sessionId, asyncDispatch }) {
      const service = runtime.service();
      const current = () => runtime.service() === service && runtime.isRegistered(endpoint);
      // A stale listener must neither forward the message nor fall back to ordinary chat.
      const dropped = { available: true, handled: true };
      if (!current()) return dropped;
      if (!service) return { available: false, handled: false };
      let account;
      try {
        account = await endpoint.account();
      } catch (cause) {
        if (!current()) return dropped;
        // Feishu verifies its identity on demand. No private input has reached the service yet.
        if (endpoint.channel === 'feishu' && endpoint.exists() && endpoint.connected() && endpoint.canAccess(senderId)) {
          return { available: false, handled: false };
        }
        throw codedError('bot-not-connected', 'Account unavailable', cause);
      }
      if (!current()) return dropped;
      if (typeof account !== 'string' || !HEX64.test(account)) {
        throw codedError('bot-not-connected', 'Account unavailable');
      }
      runtime.noteAccount(endpoint.channel, endpoint.botId, account);
      const localRoute = routeFor(endpoint.channel, endpoint.botId, account, senderId, chatId);
      const canReceive = () => current() && runtime.canSteward(localRoute);
      if (!canReceive()) return dropped;
      // Only the Feishu bridge can associate an inbound private chat with an open id.
      if (endpoint.channel === 'feishu') runtime.noteDirect(endpoint.channel, endpoint.botId, account, senderId, chatId);
      const normalizedReplyTo = normalizeReplyTo(replyTo);
      const payload = {
        channel: endpoint.channel,
        botId: endpoint.botId,
        account,
        senderId,
        chatId,
        messageId,
        text,
        ...(typeof sessionId === 'string' ? { sessionId } : {}),
        ...(Array.isArray(attachments) ? { attachments } : {}),
        ...(normalizedReplyTo ? { replyTo: normalizedReplyTo } : {}),
        asyncDispatch: asyncDispatch === false ? false : undefined,
      };
      let result;
      try {
        result = await service.receive(payload);
      } catch (error) {
        if (!canReceive()) return dropped;
        throw error;
      }
      if (!canReceive()) return dropped;
      if (!result || typeof result.handled !== 'boolean') {
        throw new TypeError('steward returned no result');
      }
      const serviceIsAuthorized = typeof result.isAuthorized === 'function'
        ? result.isAuthorized
        : null;
      const isAuthorized = () => {
        try {
          if (serviceIsAuthorized && serviceIsAuthorized() !== true) return false;
        } catch {
          return false;
        }
        return canReceive();
      };
      const serviceOnSent = typeof result.onSent === 'function' ? result.onSent : null;
      const out = {
        available: true,
        handled: result.handled === true,
        ...(typeof result.reply === 'string' ? { reply: result.reply } : {}),
        isAuthorized,
      };
      if (serviceOnSent) {
        out.onSent = (ids) => serviceOnSent(normalizeMessageIds(ids));
      }
      return out;
    },
  };
}
