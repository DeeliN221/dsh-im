import { providerMessageIdsFor } from '../shared/semantic/delivery.mjs';
import { atConnectionStage } from '../shared/connection-error.mjs';
import {
  WecomAppApi,
  WecomAppError,
  createUserCrypto,
  splitUtf8ByBytes,
} from './wecom-app-api.mjs';
import { WecomAppBridge } from './wecom-app-bridge.mjs';
import { sendRememberedConnectionTest } from '../shared/connection-test.mjs';
import { t } from '../shared/i18n.mjs';

function timeoutError(message) {
  const error = new Error(message);
  error.code = 'connect-timeout';
  return error;
}

export function createWecomAppRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    wecomAppConnectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    messagesReceived: 0,
    messagesReplied: 0,
    lastMessageAt: null,
    lastReplyAt: null,
  };
}

// One runtime per bound self-built application. Unlike the WeCom smart-robot
// channel there is no outbound WebSocket: the runtime registers a callback
// route on the shared WecomAppCallbackServer and replies either passively
// (stream) or through the cgi-bin message/send API.
export class WecomAppRuntime {
  #config;
  #secrets;
  #harness;
  #state;
  #contextEnhancement;
  #accessPolicy;
  #createSteward;
  #steward;
  #logger;
  #callbackServer;
  #replyTimeoutMs;
  #streamEnabled;
  #status = createWecomAppRuntimeStatus();
  #api = null;
  #bridge = null;
  #started = false;
  #controller = new AbortController();

  constructor({
    config,
    secrets,
    harness,
    state,
    contextEnhancement,
    accessPolicy,
    createSteward,
    logger = console,
    callbackServer,
    replyTimeoutMs = 600_000,
  }) {
    if (!config || !secrets || !harness || !state) {
      throw new TypeError('WecomAppRuntime requires config, secrets, Harness, and state');
    }
    if (!callbackServer || typeof callbackServer.registerRoute !== 'function') {
      throw new TypeError('WecomAppRuntime requires the shared WecomAppCallbackServer');
    }
    this.#config = config;
    this.#secrets = secrets;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#accessPolicy = accessPolicy;
    this.#createSteward = createSteward;
    this.#logger = logger;
    this.#callbackServer = callbackServer;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#streamEnabled = config.streamEnabled !== false;
  }

  get status() {
    return structuredClone(this.#status);
  }

  get streamEnabled() {
    return this.#streamEnabled;
  }

  setStreamEnabled(enabled) {
    this.#streamEnabled = enabled === true;
  }

  async start() {
    if (this.#started) return this.status;
    const corpSecret = this.#secrets.corpSecret;
    const token = this.#secrets.token;
    const encodingAESKey = this.#secrets.encodingAESKey;
    if (!corpSecret || !token || !encodingAESKey) {
      this.#status.lastError = 'missing-credentials';
      throw new WecomAppError('missing-credentials', t('企业微信应用凭据不完整，请重新绑定。'));
    }
    this.#status.startedAt = new Date().toISOString();
    this.#status.lastError = null;
    this.#status.wecomAppConnectionState = 'connecting';
    const signal = this.#signal();
    await atConnectionStage('harness.check', () => this.#harness.ensureRunning({ signal }));
    signal.throwIfAborted();
    this.#status.harnessReachable = true;

    this.#api = new WecomAppApi({
      corpId: this.#config.corpId,
      corpSecret,
      agentId: this.#config.agentId,
      apiBaseUrl: this.#config.apiBaseUrl,
      logger: this.#logger,
      signal: undefined,
    });
    try {
      this.#steward = this.#createSteward?.(this, this.#accessPolicy);
      this.#bridge = new WecomAppBridge({
        steward: this.#steward,
        api: this.#api,
        harness: this.#harness,
        state: this.#state,
        status: this.#status,
        contextEnhancement: this.#contextEnhancement,
        accessPolicy: this.#accessPolicy,
        logger: this.#logger,
        replyTimeoutMs: this.#replyTimeoutMs,
        signal,
        streamRegistry: this.#callbackServer,
      });
      const bridge = this.#bridge;
      await this.#callbackServer.registerRoute({
        botId: this.#config.botId,
        callbackSecret: this.#config.callbackSecret,
        cryptoFor: () => createUserCrypto({
          token,
          encodingAESKey,
          corpId: this.#config.corpId,
        }),
        streamEnabled: () => this.#streamEnabled,
        onInbound: async ({ kind, message, stream }) => {
          if (signal.aborted || this.#bridge !== bridge) {
            if (stream) this.#callbackServer.finishStream(stream.streamId);
            return;
          }
          if (kind === 'event') {
            await bridge.acceptEvent(message);
            return;
          }
          if (message.agentId != null && String(message.agentId) !== String(this.#config.agentId)) {
            if (stream) this.#callbackServer.finishStream(stream.streamId);
            return;
          }
          const sink = stream
            ? {
                streamId: stream.streamId,
                append: (chunk, options) => this.#callbackServer.appendStream(stream.streamId, chunk, options),
                finish: (error) => this.#callbackServer.finishStream(stream.streamId, { error }),
                refreshes: () => this.#callbackServer.getStream(stream.streamId)?.refreshes ?? 0,
                finished: () => this.#callbackServer.getStream(stream.streamId)?.finished === true,
              }
            : null;
          await bridge.accept(message, { sink });
        },
      });
      signal.throwIfAborted();
    } catch (error) {
      if (this.#controller.signal === signal) {
        this.#steward?.dispose();
        this.#steward = undefined;
        this.#controller.abort(error);
        await this.#bridge?.close();
        this.#bridge = null;
        this.#api = null;
        this.#status.wecomAppConnectionState = 'failed';
      }
      throw error;
    }
    this.#started = true;
    const now = Date.now();
    this.#status.ready = true;
    this.#status.wecomAppConnectionState = 'connected';
    this.#status.lastCheckedAt = now;
    this.#status.lastConnectedAt = now;
    return this.status;
  }

  async stop() {
    this.#steward?.dispose();
    this.#steward = undefined;
    this.#status.ready = false;
    this.#controller.abort(new DOMException('WecomAppRuntime stopped', 'AbortError'));
    if (this.#bridge) {
      await this.#bridge.close().catch((error) => {
        this.#logger.warn?.('[dsh-im:wecom-app] bridge stop failed:', error);
      });
    }
    this.#bridge = null;
    this.#api = null;
    this.#callbackServer.unregisterRoute(this.#config.botId);
    this.#started = false;
    this.#status.wecomAppConnectionState = 'idle';
    return this.status;
  }

  async sendConnectionTest(text) {
    return sendRememberedConnectionTest({
      state: this.#state,
      text,
      channelLabel: t('企业微信应用'),
      send: async ({ toUserId }, content) => {
        if (!this.#started || !this.#api) {
          throw new WecomAppError('not-connected', 'Enterprise WeChat app runtime is not connected');
        }
        await this.#api.sendText({ userId: toUserId, content });
      },
    });
  }

  async presentSessionSyncApproval(target, interaction, options = {}) {
    if (!this.#started || !this.#bridge) return false;
    const actor = typeof target?.route?.chatId === 'string' ? target.route.chatId.trim() : '';
    if (!actor) return false;
    return this.#bridge.presentSessionSyncApproval(interaction, {
      key: options.key, actor, validate: options.validate,
      send: (text) => this.sendProactiveText(target, text),
    }, options);
  }

  async sendProactiveText(target, text, { notStarted, signal, checkDelivery } = {}) {
    const chatId = typeof target?.route?.chatId === 'string' ? target.route.chatId.trim() : '';
    if ((target?.kind !== 'user') || !chatId) {
      if (notStarted) throw notStarted('bad-request');
      const error = new TypeError('Invalid Enterprise WeChat app proactive delivery target');
      error.code = 'invalid-target';
      throw error;
    }
    if (!this.#started || !this.#api) {
      if (notStarted) throw notStarted('bot-not-connected');
      const error = new WecomAppError('bot-not-connected', 'Enterprise WeChat app runtime is not connected');
      error.code = 'bot-not-connected';
      throw error;
    }
    const active = this.#controller.signal;
    const sendSignal = signal ? AbortSignal.any([active, signal]) : active;
    if (sendSignal.aborted && notStarted) throw notStarted('aborted');
    sendSignal.throwIfAborted();
    const api = this.#api;
    const messageIds = [];
    const chunks = splitUtf8ByBytes(text);
    let first = true;
    for (const chunk of chunks) {
      if (!chunk) continue;
      sendSignal.throwIfAborted();
      checkDelivery?.();
      if (!this.#started || api !== this.#api) throw new Error('Enterprise WeChat account changed during delivery');
      const result = await api.sendText({
        userId: chatId, content: chunk, signal: sendSignal, checkDelivery, notStarted: first ? notStarted : undefined,
      });
      // The first part may have been delivered without a message ID.
      first = false;
      messageIds.push(...providerMessageIdsFor(result?.msgid ? { messageId: result.msgid } : result));
    }
    return messageIds.length ? { sent: true, messageIds } : { sent: true };
  }

  #signal() {
    // Each start() gets a fresh controller; stop() aborts the latest one.
    if (this.#controller.signal.aborted) this.#controller = new AbortController();
    return this.#controller.signal;
  }
}
