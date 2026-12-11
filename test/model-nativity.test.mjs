// The IM side runs native models only. The Host catalog is shared with the web
// ACP surface, which merges engine models (`acp:agy`, `acp:copilot`) that can
// only execute in a web ACP Session. These tests pin the whole gate: the catalog
// every IM surface reads, the `/models` + `/model` answers, the settings save,
// and the model a new Session actually runs.

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  firstNativeSelection,
  isNonNativeModel,
  isNonNativeProvider,
  nativeFallbackSelection,
  partitionNativeCatalog,
  withNativeModelsOnly,
} from '../src/channels/shared/model-nativity.mjs';
import { modelCatalogEntry, normalizeModelCatalog } from '../src/channels/shared/model-setting.mjs';
import { runModelCommand } from '../src/channels/shared/model-command.mjs';
import { HarnessClient } from '../src/channels/shared/harness-client.mjs';
import {
  BotWorkspaceStore,
  createBotWorkspaceScope,
  createWorkspaceAwareController,
} from '../src/channels/shared/bot-workspace-store.mjs';
import { ConversationStateStore } from '../src/channels/shared/conversation-state-store.mjs';
import { TextHarnessBridge } from '../src/channels/shared/text-harness-bridge.mjs';

const NATIVE_CATALOG = Object.freeze({
  groups: [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          reasoning: {
            efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
            defaultEffort: 'high',
          },
        },
      ],
    },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
    {
      id: 'acp:agy',
      name: 'Google Antigravity',
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    },
    // Declares an engine execution without the `acp:` provider prefix.
    {
      id: 'external-agents',
      name: 'External agents',
      execution: 'acp',
      models: [{ id: 'claude-x', name: 'Claude X' }],
    },
  ],
  failures: [
    { id: 'acp:copilot', name: 'GitHub Copilot', message: '待登录' },
    { id: 'openrouter', name: 'OpenRouter', message: 'timeout' },
  ],
});

const NATIVE_GROUPS = Object.freeze(['deepseek-official', 'openai']);
const NATIVE_SELECTION = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-chat' });

test('the native gate judges the declared execution and the provider id, never the display name', () => {
  assert.equal(isNonNativeProvider('acp:agy'), true);
  assert.equal(isNonNativeProvider('ACP:Copilot'), true);
  assert.equal(isNonNativeProvider('deepseek-official'), false);
  assert.equal(isNonNativeProvider(''), false);
  assert.equal(isNonNativeModel({ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'deepseek-chat' }), false);
  assert.equal(isNonNativeModel({ id: 'acp:agy' }, { id: 'gemini-4-neon' }), true);
  assert.equal(isNonNativeModel({ id: 'external-agents', execution: 'acp' }, { id: 'claude-x' }), true);
  // A more specific declaration wins, and `llm` / `native` are the runnable names.
  assert.equal(isNonNativeModel({ id: 'external-agents', execution: 'acp' }, { id: 'm', execution: 'llm' }), false);
  assert.equal(isNonNativeModel({ id: 'future', execution: 'native' }, { id: 'm' }), false);
  // An unknown execution cannot be proven runnable in this conversation.
  assert.equal(isNonNativeModel({ id: 'future', execution: 'remote' }, { id: 'm' }), true);
  // A native provider whose label happens to name the engine stays available.
  assert.equal(isNonNativeModel({ id: 'openai', name: 'ACP 引擎' }, { id: 'gpt-5', name: 'ACP 引擎' }), false);
});

test('partitionNativeCatalog keeps native groups and records the held-back models', () => {
  const { groups, failures, excluded } = partitionNativeCatalog(NATIVE_CATALOG);
  assert.deepEqual(groups.map((group) => group.id), NATIVE_GROUPS);
  assert.deepEqual(groups[1].models.map((model) => model.id), ['gpt-5']);
  assert.deepEqual(failures.map((failure) => failure.id), ['openrouter']);
  assert.deepEqual(excluded.map((entry) => `${entry.provider}/${entry.model}@${entry.position}`), [
    'acp:agy/gemini-4-neon@4',
    'acp:agy/gemini-4-carbon@5',
    'external-agents/claude-x@6',
  ]);

  // Extra catalog fields survive; the exclusion record only appears when needed.
  const filtered = withNativeModelsOnly({ ...NATIVE_CATALOG, routing: 'kept' });
  assert.equal(filtered.routing, 'kept');
  assert.deepEqual(filtered.groups.map((group) => group.id), NATIVE_GROUPS);
  assert.equal(filtered.excluded.length, 3);
  const untouched = withNativeModelsOnly({ groups: NATIVE_CATALOG.groups.slice(0, 2), failures: [] });
  assert.equal(Object.hasOwn(untouched, 'excluded'), false);
});

test('the native fallback prefers the model the bot last ran and never an engine model', () => {
  const catalog = withNativeModelsOnly(NATIVE_CATALOG);
  assert.deepEqual(firstNativeSelection(catalog), NATIVE_SELECTION);
  assert.deepEqual(nativeFallbackSelection(catalog, null), {
    selection: NATIVE_SELECTION,
    source: 'first',
  });
  assert.deepEqual(nativeFallbackSelection(catalog, {
    provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
  }), {
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max' },
    source: 'last-used',
  });
  // A retired effort is not carried into the fallback.
  assert.deepEqual(nativeFallbackSelection(catalog, {
    provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'retired',
  }).selection, { provider: 'deepseek-official', model: 'deepseek-reasoner' });
  // A model the catalog no longer lists falls through to the first native one.
  assert.equal(nativeFallbackSelection(catalog, { provider: 'deepseek-official', model: 'gone' }).source, 'first');
  // An engine model is never a fallback source, even when it is in the catalog.
  assert.equal(nativeFallbackSelection(catalog, { provider: 'acp:agy', model: 'gemini-4-neon' }).source, 'first');
  assert.equal(nativeFallbackSelection({ groups: [], failures: [] }, null), null);
});

test('the settings catalog drops engine models before they can be offered or saved', () => {
  const catalog = normalizeModelCatalog(NATIVE_CATALOG);
  assert.deepEqual(catalog.groups.map((group) => group.id), NATIVE_GROUPS);
  assert.deepEqual(catalog.failures.map((failure) => failure.id), ['openrouter']);
  assert.equal(modelCatalogEntry(catalog, NATIVE_SELECTION)?.id, 'deepseek-chat');
  assert.equal(modelCatalogEntry(catalog, { provider: 'acp:agy', model: 'gemini-4-neon' }), undefined);
});

function localClient(apiProxy) {
  return new HarnessClient({
    apiProxy,
    workspace: '/tmp/dsh-im-nativity-test',
    interactionReconnectDelayMs: 0,
    fetchImpl: () => assert.fail('in-process calls must not use HTTP'),
    createWebSocket: () => assert.fail('in-process events must not use WebSocket'),
  });
}

const success = (rpcId, value) => ({ rpcId, result: { ok: true, value } });

test('every IM catalog read is native-only, and a bound engine selection is still reported', async () => {
  const sessionCatalog = {
    ...NATIVE_CATALOG,
    current: { provider: 'acp:agy', model: 'gemini-4-neon' },
    routable: true,
  };
  const client = localClient({
    host: { describe: ({ rpcId }) => success(rpcId, {}) },
    llm: { models: ({ rpcId }) => success(rpcId, NATIVE_CATALOG) },
    sessions: { models: ({ rpcId }) => success(rpcId, sessionCatalog) },
  });

  const catalog = await client.listModels();
  assert.deepEqual(catalog.groups.map((group) => group.id), NATIVE_GROUPS);
  assert.deepEqual(catalog.failures.map((failure) => failure.id), ['openrouter']);
  assert.equal(catalog.excluded.length, 3);

  const session = await client.getSessionModels('session-one');
  assert.deepEqual(session.groups.map((group) => group.id), NATIVE_GROUPS);
  // The current selection is evidence, not a choice: keep it so a Session bound
  // to an engine model stays visible instead of silently claiming another model.
  assert.deepEqual(session.current, sessionCatalog.current);
  assert.equal(session.routable, true);
});

function modelCommandFixture({ bound = false } = {}) {
  const calls = [];
  const session = {
    async sessionExists() { return true; },
    async models() {
      calls.push(['models']);
      return {
        ...NATIVE_CATALOG,
        current: NATIVE_SELECTION,
        routable: true,
      };
    },
    async isRunning() { return false; },
    async hasActiveTurn() { return false; },
    async selectModel(selection) {
      calls.push(['selectModel', selection]);
      return { selected: selection };
    },
  };
  const harness = {
    async listModels() { calls.push(['listModels']); return NATIVE_CATALOG; },
    async createSession() { calls.push(['createSession']); return 'session-created'; },
    workspaceSession() { return session; },
    async resolveDsBotSession() { return null; },
  };
  const state = {
    sessionFor: () => (bound ? 'session-one' : null),
    setSession: async () => true,
  };
  return { calls, harness, state };
}

test('/models lists native models only, and /model refuses an engine model without touching a Session', async () => {
  const listed = modelCommandFixture();
  const result = await runModelCommand('/models', listed.harness, listed.state, 'direct:one');
  assert.doesNotMatch(result.message, /acp:/u);
  assert.doesNotMatch(result.message, /Google Antigravity|External agents/u);
  // Numbering counts the offered (native) models, never the held-back ones.
  assert.match(result.message, /1\. deepseek-official\/deepseek-chat/u);
  assert.match(result.message, /3\. openai\/gpt-5/u);

  for (const requested of ['acp:agy/gemini-4-neon', 'acp:copilot/oops', '6', 'external-agents/claude-x']) {
    const fixture = modelCommandFixture();
    const refused = await runModelCommand(`/model ${requested}`, fixture.harness, fixture.state, 'direct:one');
    assert.match(refused.message, /只能在网页 ACP 会话中使用/u, requested);
    assert.equal(fixture.calls.some(([name]) => name === 'createSession'), false, requested);
    assert.equal(fixture.calls.some(([name]) => name === 'selectModel'), false, requested);
  }
});

test('a bound chat also refuses a held-back index and never re-selects the engine model', async () => {
  const fixture = modelCommandFixture({ bound: true });
  const refused = await runModelCommand('/model 6', fixture.harness, fixture.state, 'direct:one');
  assert.match(refused.message, /只能在网页 ACP 会话中使用/u);
  assert.equal(fixture.calls.some(([name]) => name === 'selectModel'), false);
});

function selectionFailureFixture(error) {
  const calls = [];
  const sessionCatalog = { ...NATIVE_CATALOG, current: NATIVE_SELECTION, routable: true };
  const session = {
    async sessionExists() { return true; },
    async models() { return sessionCatalog; },
    async isRunning() { return false; },
    async hasActiveTurn() { return false; },
    async selectModel(selection) {
      calls.push(['selectModel', selection]);
      throw error;
    },
  };
  return {
    calls,
    harness: {
      async resolveDsBotSession() { return null; },
      workspaceSession() { return session; },
    },
    state: { sessionFor: () => 'session-one', setSession: async () => true },
  };
}

test('ACP selection failures reach the IM reader as actionable copy', async () => {
  for (const [code, pattern] of [
    ['acp/selection-busy', /无法切换 ACP 引擎/u],
    ['acp/model-requires-engine-session', /需要 ACP 引擎会话/u],
    ['acp/model-unavailable', /ACP 引擎当前不提供该模型/u],
    ['acp/engine-unavailable', /ACP 引擎暂时不可用/u],
    ['acp/switch-attachment', /无法携带当前图片附件/u],
  ]) {
    const fixture = selectionFailureFixture(
      Object.assign(new Error(`Harness session.selectModel: ${code}`), { code }),
    );
    const result = await runModelCommand(
      '/model deepseek-official/deepseek-chat',
      fixture.harness,
      fixture.state,
      'direct:one',
    );
    assert.match(result.message, pattern, code);
    assert.doesNotMatch(result.message, /模型切换失败，请稍后重试。/u, code);
  }
});

test('an unmapped failure keeps the Host code instead of one opaque sentence', async () => {
  const fixture = selectionFailureFixture(
    Object.assign(new Error('brand new failure'), { code: 'acp/brand-new-failure' }),
  );
  const result = await runModelCommand(
    '/model deepseek-official/deepseek-chat',
    fixture.harness,
    fixture.state,
    'direct:one',
  );
  assert.match(result.message, /模型切换失败，请稍后重试。/u);
  assert.match(result.message, /错误码：acp\/brand-new-failure/u);
});

async function scopeFixture(t, { model = null, current = null } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-nativity-scope-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaces = await new BotWorkspaceStore(join(root, 'workspaces.json'), {
    defaultWorkspace: root,
  }).load();
  await workspaces.ensure('bot-one');
  await workspaces.setModel('bot-one', model);
  const state = await new ConversationStateStore(join(root, 'state.json')).load();
  const calls = [];
  const selected = new Map();
  const harness = {
    async listModels() { calls.push(['listModels']); return NATIVE_CATALOG; },
    async createSession() { calls.push(['createSession']); return 'session-one'; },
    async selectSessionModel(sessionId, selection) {
      calls.push(['select', selection]);
      selected.set(sessionId, selection);
      return { selected: selection };
    },
    async getSessionModels(sessionId) {
      calls.push(['models']);
      return { ...NATIVE_CATALOG, current: selected.get(sessionId) ?? current, routable: true };
    },
    async sessionExists() { return true; },
    async ask() { calls.push(['ask']); return 'answer'; },
  };
  const scope = createBotWorkspaceScope(harness, { botId: 'bot-one', workspaces, state });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  return {
    root, workspaces, state, calls, warnings, scope,
    selections: () => calls.filter(([kind]) => kind === 'select').map(([, selection]) => selection),
  };
}

test('a bot pinned to an engine model falls back to the native model it last ran', async (t) => {
  const fixture = await scopeFixture(t, { model: { provider: 'acp:agy', model: 'gemini-4-neon' } });
  fixture.workspaces.noteNativeModel('bot-one', {
    provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
  });

  assert.equal(await fixture.scope.harness.createSession({ conversationKey: 'direct:chat-one' }), 'session-one');
  assert.deepEqual(fixture.selections(), [{
    provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
  }]);
  assert.equal(fixture.calls.some(([kind]) => kind === 'models'), false,
    'a corrected pin needs no Session read-back');
  const log = fixture.warnings.join('\n');
  assert.match(log, /"stage":"bot-model-non-native"/u);
  assert.match(log, /"stage":"bot-model-fallback"/u);
  assert.match(log, /"source":"last-used"/u);
  // The fallback becomes the bot's known native model for the next Session.
  assert.deepEqual(fixture.workspaces.lastNativeModelFor('bot-one'), {
    provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
  });
});

test('a pinned engine model with no recorded native model falls back to the first native model', async (t) => {
  const fixture = await scopeFixture(t, { model: { provider: 'acp:copilot', model: 'gpt-x' } });
  await fixture.scope.harness.createSession({ conversationKey: 'direct:chat-one' });
  assert.deepEqual(fixture.selections(), [NATIVE_SELECTION]);
  assert.match(fixture.warnings.join('\n'), /"source":"first"/u);
});

test('a Session that follows an engine Host default is moved to a native model before prompting', async (t) => {
  const fixture = await scopeFixture(t, { current: { provider: 'acp:agy', model: 'gemini-4-neon' } });
  await fixture.scope.harness.createSession({ conversationKey: 'direct:chat-one' });
  assert.deepEqual(fixture.selections(), [NATIVE_SELECTION]);
  const log = fixture.warnings.join('\n');
  assert.match(log, /"stage":"host-default-non-native"/u);
  assert.match(log, /"stage":"session-model-fallback"/u);
  // The correction happens on the new Session, before any prompt is submitted.
  const order = fixture.calls.map(([kind]) => kind);
  assert.ok(order.indexOf('select') > order.indexOf('createSession'));
  assert.equal(fixture.calls.some(([kind]) => kind === 'ask'), false);
});

test('a native Host default is left alone and remembered for later fallbacks', async (t) => {
  const nativeDefault = { provider: 'deepseek-official', model: 'deepseek-reasoner' };
  const fixture = await scopeFixture(t, { current: nativeDefault });
  await fixture.scope.harness.createSession({ conversationKey: 'direct:chat-one' });
  assert.deepEqual(fixture.selections(), []);
  assert.deepEqual(fixture.workspaces.lastNativeModelFor('bot-one'), nativeDefault);
});

test('/new and a normal message both land on a native model', async (t) => {
  const fixture = await scopeFixture(t, {
    model: { provider: 'acp:agy', model: 'gemini-4-neon' },
    current: { provider: 'acp:agy', model: 'gemini-4-neon' },
  });
  const replies = [];
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'test', label: 'Test' },
    bot: { async sendText(_target, text) { replies.push(text); } },
    harness: fixture.scope.harness,
    state: fixture.scope.state,
    logger: { warn() {}, error() {} },
  });
  const message = (messageId, content) => ({
    messageId,
    senderId: 'actor-one',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-one',
    content,
    addressed: true,
    replyTarget: { id: 'chat-one' },
  });

  await bridge.accept(message('message-new', '/new'));
  await bridge.accept(message('message-one', 'hello'));

  assert.ok(fixture.selections().length >= 1);
  for (const selection of fixture.selections()) {
    assert.equal(String(selection.provider).startsWith('acp:'), false, JSON.stringify(selection));
  }
  assert.ok(replies.includes('answer'));
});

test('saving an engine model for a bot is refused with the reason and changes nothing', async (t) => {
  const fixture = await scopeFixture(t);
  const controller = createWorkspaceAwareController({
    async status() {
      return {
        schemaVersion: 2,
        revision: 1,
        bots: [{ botId: 'bot-one', configured: true, connected: true }],
      };
    },
  }, {
    workspaces: fixture.workspaces,
    stateFor: async () => ({}),
    modelCatalog: async () => NATIVE_CATALOG,
  });

  await assert.rejects(
    async () => controller.updateModel('bot-one', { provider: 'acp:agy', model: 'gemini-4-neon' }),
    { code: 'model-non-native' },
  );
  assert.equal(fixture.workspaces.modelFor('bot-one'), null);
});
