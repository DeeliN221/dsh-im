import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotWorkspaceStore, createWorkspaceAwareController, createBotWorkspaceScope } from '../src/channels/shared/bot-workspace-store.mjs';
import { normalizeBusyMessageMode, SET_MESSAGE_MODE_ENDPOINT } from '../src/channels/shared/message-mode.mjs';

const CHANNELS = [
  ['wecom', 'Wecom'], ['weixin', 'Weixin'], ['feishu', 'Feishu'], ['dingtalk', 'Dingtalk'],
  ['qq', 'Qq'], ['slack', 'Slack'], ['telegram', 'Telegram'], ['discord', 'Discord'],
  ['whatsapp', 'Whatsapp'], ['wecom-app', 'WecomApp'], ['imessage', 'IMessage'],
  ['email', 'Email'], ['matrix', 'Matrix'],
];

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-message-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'workspaces.json');
  const store = await new BotWorkspaceStore(path, { defaultWorkspace: directory }).load();
  await store.ensure('bot_one');
  await store.ensure('bot_two');
  const status = () => ({ bots: ['bot_one', 'bot_two'].map((botId) => ({ botId, connected: false })) });
  const core = { status, permissions: async () => ({}) };
  for (const method of ['startProvisioning', 'registrationStatus', 'submitVerification',
    'cancelProvisioning', 'bindCredentials', 'reconnectBot', 'deleteBot', 'startRegistration',
    'cancelRegistration', 'disconnect', 'setAccessPolicy', 'approveSender', 'revokeSender',
    'bindApp', 'updateAppSettings', 'resetCallbackSecret']) {
    core[method] = () => { throw new Error(`Unexpected lifecycle action: ${method}`); };
  }
  const controller = createWorkspaceAwareController(core, {
    workspaces: store, stateFor: () => { throw new Error('settings must not mutate sessions'); },
  });
  return { directory, path, store, controller };
}

const storedModes = async (path) => JSON.parse(await readFile(path, 'utf8')).busyMessageModes;

test('message mode default is steer: steering needs no setting, the queue opt-in persists per bot and stays live', async (t) => {
  const { path, directory, store } = await fixture(t);
  const state = { sessionFor: () => null };
  const scope = createBotWorkspaceScope({}, { botId: 'bot_one', workspaces: store, state });
  // (a) Nothing recorded: an ordinary follow-up steers without asking for "/steer".
  assert.equal(normalizeBusyMessageMode(undefined), 'steer');
  assert.equal(store.busyMessageModeFor('bot_one'), 'steer');
  assert.equal(scope.harness.currentBusyMessageMode(), 'steer');
  assert.equal(await storedModes(path), undefined, 'the default leaves no field behind');
  // (b) Only the exception is recorded, so a bot switched back to queueing survives a reload.
  await store.setBusyMessageMode('bot_one', 'queue');
  assert.equal(scope.harness.currentBusyMessageMode(), 'queue');
  assert.equal(store.busyMessageModeFor('bot_two'), 'steer');
  assert.deepEqual(await storedModes(path), { bot_one: 'queue' });
  const restored = await new BotWorkspaceStore(path, { defaultWorkspace: directory }).load();
  assert.equal(restored.busyMessageModeFor('bot_one'), 'queue');
  assert.equal(restored.busyMessageModeFor('bot_two'), 'steer');
  // (c) Choosing steering again is still live and drops the stored exception.
  await store.setBusyMessageMode('bot_one', 'steer');
  assert.equal(scope.harness.currentBusyMessageMode(), 'steer');
  assert.equal(await storedModes(path), undefined);
});

test('a legacy persisted steer record reads as the current default and is dropped by the next write', async (t) => {
  const { path, directory } = await fixture(t);
  // 5.12 and earlier stored the 'steer' exception because queueing was the default.
  const legacy = JSON.stringify({
    version: 1, workspaces: { bot_one: directory }, busyMessageModes: { bot_one: 'steer' },
  });
  await writeFile(path, legacy);
  const restored = await new BotWorkspaceStore(path, { defaultWorkspace: directory }).load();
  assert.equal(restored.busyMessageModeFor('bot_one'), 'steer', 'an old record keeps steering this bot');
  assert.equal(await readFile(path, 'utf8'), legacy, 'reading an old document never rewrites it');
  await restored.setBusyMessageMode('bot_one', 'steer');
  assert.equal(await storedModes(path), undefined);
  assert.equal(restored.busyMessageModeFor('bot_one'), 'steer');
});

test('message mode failed disk writes and status projections leave the committed setting unchanged', async (t) => {
  const { path, store, controller } = await fixture(t);
  await store.setBusyMessageMode('bot_one', 'queue');
  const before = await readFile(path, 'utf8');
  await assert.rejects(controller.updateBusyMessageMode('bot_one', 'steer', () => { throw new Error('projection'); }), /projection/);
  await mkdir(`${path}.tmp`);
  await assert.rejects(controller.updateBusyMessageMode('bot_one', 'steer'));
  assert.equal(store.busyMessageModeFor('bot_one'), 'queue');
  assert.equal(await readFile(path, 'utf8'), before);
});

test('message mode removal clears settings and stale saves cannot affect a replacement bot', async (t) => {
  const { path, store } = await fixture(t);
  await store.setBusyMessageMode('bot_one', 'queue');
  assert.deepEqual(await storedModes(path), { bot_one: 'queue' });
  const incarnation = store.incarnationFor('bot_one');
  await store.remove('bot_one');
  await store.ensure('bot_one');
  // A replacement bot starts on the shipped default again.
  assert.equal(store.busyMessageModeFor('bot_one'), 'steer');
  await assert.rejects(store.setBusyMessageMode('bot_one', 'queue', { incarnation }), { code: 'workspace-bot-not-found' });
  assert.equal(await storedModes(path), undefined);
});

test('old and damaged optional message mode settings safely use the default without rewriting on read', async (t) => {
  const { path, directory } = await fixture(t);
  for (const fields of [{}, { busyMessageModes: { bot_one: 'invalid', orphan: 'queue' } }]) {
    const original = JSON.stringify({ version: 1, workspaces: { bot_one: directory }, ...fields });
    await writeFile(path, original);
    const restored = await new BotWorkspaceStore(path, { defaultWorkspace: directory }).load();
    assert.equal(restored.busyMessageModeFor('bot_one'), 'steer');
    assert.equal(await readFile(path, 'utf8'), original);
  }
});

for (const [channel, name] of CHANNELS) {
  test(`${channel} message-mode RPC saves and returns bot-local settings, rejects malformed requests`, async (t) => {
    const { path, store, controller } = await fixture(t);
    const rpc = await import(`../plugin-src/host/channels/${channel}/rpc.mjs`);
    const handler = rpc[`create${name}RpcHandler`](controller);
    const saved = await handler(SET_MESSAGE_MODE_ENDPOINT, { botId: 'bot_one', busyMessageMode: 'queue' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.value.bots.find((bot) => bot.botId === 'bot_one').busyMessageMode, 'queue');
    assert.equal(saved.value.bots.find((bot) => bot.botId === 'bot_two').busyMessageMode, 'steer');
    assert.deepEqual(await storedModes(path), { bot_one: 'queue' });
    const status = await handler('connection.status', {});
    assert.equal(status.value.bots.find((bot) => bot.botId === 'bot_one').busyMessageMode, 'queue');
    const before = await readFile(path, 'utf8');
    for (const payload of [
      { botId: 'bot_one', busyMessageMode: 'follow-dsh' },
      { botId: 'bot_one', busyMessageMode: true },
      { botId: 'bot_one' },
      { botId: 'bot_one', busyMessageMode: 'queue', extra: true },
      { botId: 'missing', busyMessageMode: 'queue' },
    ]) assert.equal((await handler(SET_MESSAGE_MODE_ENDPOINT, payload)).ok, false);
    assert.equal(await readFile(path, 'utf8'), before);
    assert.equal(store.busyMessageModeFor('bot_one'), 'queue');
    const reset = await handler(SET_MESSAGE_MODE_ENDPOINT, { botId: 'bot_one', busyMessageMode: 'steer' });
    assert.equal(reset.ok, true);
    assert.equal(reset.value.bots.find((bot) => bot.botId === 'bot_one').busyMessageMode, 'steer');
    assert.equal(store.busyMessageModeFor('bot_one'), 'steer');
    assert.equal(await storedModes(path), undefined);
  });
}
