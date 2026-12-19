import assert from 'node:assert/strict';
import test from 'node:test';
import { createStewardClient, createStewardRuntime } from '../plugin-src/host/steward.mjs';

const account = 'a'.repeat(64);
const direct = { senderId: 'ou_1', chatId: 'oc_1', messageId: 'm1', text: '进度' };
const drop = { available: true, handled: true };
function setup() {
  const hub = createStewardRuntime();
  const messages = [], sent = [];
  const state = { account, exists: true, connected: true, allowed: true };
  const source = {
    channel: 'feishu', botId: 'fixture', account: () => state.account,
    cachedAccount: () => state.account, exists: () => state.exists,
    connected: () => state.connected, canAccess: () => state.allowed,
    send: async (id, text) => { sent.push([id, text]); return { messageId: 'sent-1' }; },
  };
  const register = () => createStewardClient(hub, hub.register(source));
  const service = { receive(message) { messages.push(message); return { handled: true, reply: '收到' }; } };
  const detach = hub.attach(service);
  const route = (sender = direct.senderId, chat = direct.chatId) => hub.stewardRoute('feishu', 'fixture', account, sender, chat);
  return { hub, service, messages, sent, state, register, client: register(), detach, route };
}

test('only an observed Feishu private chat can bind and an existing route survives listener replacement', async () => {
  const s = setup();
  await assert.rejects(s.route(), { code: 'not-private' });
  await s.client.receive({ ...direct, asyncDispatch: true });
  assert.equal(s.messages[0].asyncDispatch, undefined);
  await s.client.receive({ ...direct, messageId: 'm2', asyncDispatch: false });
  assert.equal(s.messages[1].asyncDispatch, false);
  const route = structuredClone(await s.route());
  await assert.rejects(s.route('ou_1', 'oc_other'), { code: 'not-private' });
  s.register();
  s.client.dispose();
  await assert.rejects(s.route(), { code: 'not-private' });
  assert.equal(s.hub.canSteward(route), true);
  assert.deepEqual(await s.hub.sendSteward(route, '进度更新'), { status: 'sent', messageIds: ['sent-1'] });
  assert.deepEqual(s.sent, [['ou_1', '进度更新']]);
  assert.deepEqual(await s.client.receive(direct), drop);
});

for (const [name, change] of [
  ['account removal', s => { s.state.exists = false; }],
  ['authorization loss', s => { s.state.allowed = false; }],
  ['disconnect', s => { s.state.connected = false; }],
  ['account switch', s => { s.state.account = 'b'.repeat(64); }],
  ['listener replacement', s => { s.register(); }],
  ['service replacement', s => { s.hub.attach({ receive() { assert.fail(); } }); }],
]) {
  test(`drop stale private input during account lookup on ${name}`, async () => {
    const s = setup();
    const inbound = s.client.receive(direct);
    change(s);
    assert.deepEqual(await inbound, drop);
    assert.deepEqual(s.messages, []);
    assert.equal(s.hub.isTrustedDirect('feishu', 'fixture', account, direct.senderId, direct.chatId), false);
  });
  test(`drop a service error after ${name} without sending a fallback`, async () => {
    const s = setup();
    s.service.receive = async () => { change(s); throw new Error('interrupted'); };
    assert.deepEqual(await s.client.receive(direct), drop);
  });
  test(`block an outgoing notification during account lookup on ${name}`, async () => {
    const s = setup();
    await s.client.receive(direct);
    const sending = s.hub.sendSteward(await s.route(), '进度');
    change(s);
    await assert.rejects(sending, err => ['bot-not-connected', 'unknown-bot', 'access-denied', 'account-changed'].includes(err.code));
    assert.deepEqual(s.sent, []);
  });
  test(`suppress a reply and chat fallback during service processing on ${name}`, async () => {
    const s = setup();
    s.service.receive = () => { change(s); return { handled: false }; };
    assert.deepEqual(await s.client.receive(direct), drop);
  });
}

test('no service leaves ordinary chat alone and revoked senders cannot get a completed reply', async () => {
  const s = setup();
  const reply = await s.client.receive(direct);
  assert.equal(reply.isAuthorized(), true);
  s.state.allowed = false;
  assert.equal(reply.isAuthorized(), false);
  s.detach();
  assert.deepEqual(await s.client.receive(direct), { available: false, handled: false });
});

test('ordinary chat remains available if the initial Feishu lookup fails before dispatch', async () => {
  const s = setup();
  const client = createStewardClient(s.hub, s.hub.register({
    channel: 'feishu', botId: 'fixture', exists: () => true, connected: () => true, canAccess: () => true,
    account: async () => { throw new Error('verification timed out'); }, send: () => assert.fail(),
  }));
  assert.deepEqual(await client.receive(direct), { available: false, handled: false });
  assert.deepEqual(s.messages, []);
});

test('a live service failure reaches the private error handler and a detached one cannot reply', async () => {
  const s = setup();
  s.service.receive = () => { throw new Error('service failed'); };
  await assert.rejects(s.client.receive(direct), /service failed/);
  s.service.receive = () => ({handled: true, reply: '进度'});
  const reply = await s.client.receive(direct);
  const route = await s.route();
  s.detach();
  assert.equal(reply.isAuthorized(), false);
  assert.equal(s.hub.canSteward(route), false);
  await assert.rejects(s.hub.sendSteward(route, '进度'), {code: 'bot-not-connected'});
  assert.deepEqual(s.sent, []);
});

test('a notification can only reach the validated private recipient', async () => {
  const s = setup();
  await s.client.receive(direct);
  const original = await s.route();
  for (const change of [
    {target: {kind: 'user', route: {openId: 'ou_other'}}}, {conversationKey: 'p2p:someone'},
    {chatType: 'group'}, {senderId: 'ou_other'}, {chatId: 'oc_other'}, {digest: '0'.repeat(64)},
  ]) {
    const replacement = {...original, ...change};
    assert.equal(s.hub.canSteward(replacement), false);
    await assert.rejects(s.hub.sendSteward(replacement, '进度'));
  }
  assert.deepEqual(s.sent, []);
  const sending = s.hub.sendSteward(original, '进度');
  original.senderId = 'ou_other';
  await sending;
  assert.deepEqual(s.sent, [['ou_1', '进度']]);
});

test('a permissive endpoint cannot turn a group or broadcast into a private chat', async () => {
  const hub = createStewardRuntime();
  const received = [];
  hub.attach({ receive(m) { received.push(m); return { handled: true }; } });
  for (const [channel, senderId] of [
    ['weixin', 'room@chatroom'], ['weixin', 'room@CHATROOM '], ['wecom', '@all'],
    ['wecomApp', '@ALL'], ['wecomApp', 'first|second'], ['wecom', 'first second'],
  ]) {
    const client = createStewardClient(hub, hub.register({
      channel, botId: 'fixture', account: () => account, canAccess: () => true,
      exists: () => true, connected: () => true, send: () => assert.fail(),
    }));
    await assert.rejects(hub.stewardRoute(channel, 'fixture', account, senderId, senderId), {code: 'not-private'});
    assert.deepEqual(await client.receive({...direct, senderId, chatId: senderId}), drop);
    client.dispose();
  }
  assert.deepEqual(received, []);
});

test('the picker skips an account whose identity cannot be verified', async () => {
  const s = setup();
  s.state.account = 'incomplete';
  assert.deepEqual(await s.hub.stewardEndpoints(), []);
  s.state.account = account;
  const listing = s.hub.stewardEndpoints();
  s.state.account = 'b'.repeat(64);
  assert.deepEqual(await listing, []);
});
