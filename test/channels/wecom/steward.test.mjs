import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createStewardRuntime } from '../../../plugin-src/host/steward.mjs';
import { wecomStewardFactory } from '../../../plugin-src/host/channels/shared/wecom-steward.mjs';
import { WecomRuntime } from '../../../src/channels/wecom/wecom-runtime.mjs';
import { WecomAppRuntime } from '../../../src/channels/wecom-app/wecom-app-runtime.mjs';
import { parseWecomAppPlainMessage, WecomAppApi } from '../../../src/channels/wecom-app/wecom-app-api.mjs';

const command = '绑定管家 0123456789abcdef12345678';
const frame = (msgid, content = command, extra = {}) => ({msgid, from: {userid: 'owner'},
  msgtype: 'text', text: {content}, ...extra});

async function setup(t, channel, {registerError = false, fetchImpl} = {}) {
  const app = channel === 'wecomApp';
  const config = app ? {botId: 'app-test', corpId: 'ww-test', agentId: '100', callbackSecret: 'test'}
    : {botId: 'wecom_bot', remoteBotId: 'remote-bot'};
  const hub = createStewardRuntime();
  const seen = new Set(), received = [], sent = [], receipts = [];
  const flags = {allowed: true, authorized: true, fail: false, current: config, reply: '已登记'};
  const detach = hub.attach({async receive(message) {
    received.push(message);
    return {handled: true, reply: flags.reply, isAuthorized: () => flags.authorized, onSent: ids => receipts.push(ids)};
  }});
  const options = {config, harness: {ensureRunning: async () => true},
    state: {hasSeen: id => seen.has(id), markSeen: async id => { seen.add(id); }},
    accessPolicy: {isPrivileged: () => flags.allowed, getSettings: () => null},
    createSteward: wecomStewardFactory(hub, channel, {get: id => id === config.botId && flags.current}, config)};
  const send = (user, content) => {
    sent.push([user, content]);
    flags.onSend?.();
    if (sent.length === flags.failAt) throw Object.assign(new Error('provider failure'), {code: 'bot-not-connected'});
    if (flags.fail) throw new Error('delivery unknown');
    return {msgid: `reply-${sent.length}`};
  };
  const client = Object.assign(new EventEmitter(), {
    connect() { queueMicrotask(() => this.emit('authenticated')); }, disconnect() {},
    async replyStream() { assert.fail('unexpected ordinary response'); },
    async sendMessage(user, body) { return {body: send(user, body.markdown.content)}; },
  });
  const streams = new Map();
  let callback;
  const server = {
    async registerRoute(route) {
      if (registerError) throw new Error('cannot register');
      callback = route.onInbound;
    },
    unregisterRoute() {}, getStream: id => streams.get(id),
    appendStream(id, content) { streams.get(id).content = content; return true; },
    finishStream(id) { streams.get(id).finished = true; },
  };
  if (app && fetchImpl) t.mock.method(globalThis, 'fetch', fetchImpl);
  else if (app) t.mock.method(WecomAppApi.prototype, 'sendText', async ({userId, content, signal}) => {
    flags.sendSignal = signal;
    return send(userId, content);
  });
  const runtime = app ? new WecomAppRuntime({...options, callbackServer: server,
    secrets: {corpSecret: 'test', token: 'test', encodingAESKey: 'test'}})
    : new WecomRuntime({...options, secret: 'test', createClient: () => client});
  t.after(async () => { await runtime.stop(); detach(); });
  if (registerError) {
    await assert.rejects(runtime.start(), /cannot register/);
    return {hub};
  }
  await runtime.start();
  const listener = app ? callback : client.listeners('message')[0];
  const accept = (body, stream) => {
    if (stream) streams.set(stream.streamId, stream);
    return app ? listener({kind: 'message', message: body, stream}) : listener({body: {chattype: 'single', aibotid: 'remote-bot', ...body}});
  };
  return {hub, runtime, sent, receipts, received, seen, flags, accept, detach, config};
}

for (const channel of ['wecom', 'wecomApp']) {
  test(`${channel} forwards a direct message once and checks access again before notifying`, async t => {
    const {hub, runtime, sent, receipts, received, seen, flags, accept, config} = await setup(t, channel);
    const [endpoint] = await hub.stewardEndpoints();
    assert.equal(endpoint.channel, channel);
    await Promise.all([accept(frame('direct')), accept(frame('direct'))]);
    await accept(frame('direct'));
    assert.equal(received.length, 1);
    assert.equal(received[0].text, command);
    assert.equal(received[0].account, endpoint.account);
    assert.equal(received[0].chatId, 'owner');
    assert.equal(runtime.status.messagesReceived, 1);
    assert.equal(runtime.status.messagesReplied, 1);
    assert.ok(runtime.status.lastReplyAt);
    assert.deepEqual(sent, [['owner', '已登记']]);
    assert.deepEqual(receipts, [['reply-1']]);
    await accept(frame('quote', '加上安装费', {quote: {msgid: 'reply-1', msgtype: 'text', text: {content: '已登记'}}}));
    assert.equal(received[1].replyTo.messageId, 'reply-1');
    assert.equal(received[1].text, '加上安装费');
    const route = await hub.stewardRoute(channel, config.botId, endpoint.account, 'owner', 'owner');
    assert.equal(hub.canSteward(route), true);
    assert.deepEqual(await hub.sendSteward(route, '完成'), {status: 'sent', messageIds: ['reply-3']});
    assert.deepEqual(sent[2], ['owner', '完成']);
    flags.authorized = false;
    await accept(frame('revoked', '任务进度'));
    assert.ok(seen.has('revoked'));
    assert.equal(receipts.length, 2);
    flags.allowed = false;
    assert.equal(hub.canSteward(route), false);
    await assert.rejects(hub.sendSteward(route, '不应送达'));
    flags.allowed = true;
    flags.current = {...config, remoteBotId: 'changed', agentId: '102'};
    assert.equal(hub.canSteward(route), false);
    await assert.rejects(hub.sendSteward(route, '不应送达'));
    assert.equal(sent.length, 3);
    await runtime.stop();
    assert.deepEqual(await hub.stewardEndpoints(), []);
    flags.current = config;
    await runtime.start();
    await accept(frame('late'));
    assert.equal(received.length, 3);
  });

  test(`${channel} never dispatches a group binding or a broadcast recipient`, async t => {
    const {received, sent, accept, seen, detach} = await setup(t, channel);
    if (channel === 'wecom') await accept(frame('another-bot', command, {aibotid: 'another-bot'}));
    await accept(frame('group', command, {chattype: 'group', chatid: 'room'}));
    await accept(frame('all', command, {from: {userid: '@all'}}));
    await accept(frame('list', command, {from: {userid: 'owner|other'}}));
    await accept(frame('broadcast', '进度', {from: {userid: '@all'}}));
    assert.deepEqual([...seen], ['group', 'all', 'list', 'broadcast']);
    assert.deepEqual(sent, []);
    assert.deepEqual(received, []);
    detach();
    await accept(frame('off'));
    assert.ok(seen.has('off'));
    assert.equal(sent.length, 1);
    assert.ok(!sent[0][1].includes(command));
    assert.deepEqual(received, []);
  });

  test(`${channel} splits long private notices and never retries a partially sent notice`, async t => {
    const {hub, runtime, sent, flags, config} = await setup(t, channel);
    const [endpoint] = await hub.stewardEndpoints();
    const route = await hub.stewardRoute(channel, config.botId, endpoint.account, 'owner', 'owner');
    const text = '请确认报价'.repeat(1500);
    const result = await hub.sendSteward(route, text);
    assert.ok(sent.length > 1);
    assert.equal(result.messageIds.length, sent.length);
    assert.equal(sent.map(([_, part]) => part).join(''), text);
    assert.ok(sent.every(([id, part]) => id === 'owner' && Buffer.byteLength(part) <= (channel === 'wecom' ? 18000 : 2048)));
    flags.failAt = sent.length + 2;
    await assert.rejects(hub.sendSteward(route, text), {code: 'send-result-unknown'});
    assert.equal(sent.length, flags.failAt);
    flags.failAt = sent.length + 1;
    await assert.rejects(hub.sendSteward(route, text), {code: 'send-result-unknown'});
    assert.equal(sent.length, flags.failAt);
    await runtime.stop();
    assert.equal(hub.canSteward(route), false);
    assert.throws(() => hub.canSteward(route, {strict: true}), {code: 'bot-not-connected'});
    const notStarted = code => Object.assign(new Error('local'), {code});
    await assert.rejects(runtime.sendProactiveText(route.target, text, {notStarted}), {code: 'bot-not-connected'});
    assert.equal(sent.length, flags.failAt);
  });

  test(`${channel} distinguishes cancellation before sending from interruption after the first part`, async t => {
    const {hub, sent, flags, config} = await setup(t, channel);
    const [endpoint] = await hub.stewardEndpoints();
    const route = await hub.stewardRoute(channel, config.botId, endpoint.account, 'owner', 'owner');
    await assert.rejects(hub.sendSteward(route, '取消', {signal: AbortSignal.abort()}), {code: 'aborted'});
    assert.deepEqual(sent, []);
    const controller = new AbortController();
    flags.onSend = () => controller.abort();
    await assert.rejects(hub.sendSteward(route, '验收'.repeat(4000), {signal: controller.signal}), {code: 'send-result-unknown'});
    assert.equal(sent.length, 1);
  });

  for (const interruption of ['stop', 'revoke', 'replace']) {
    test(`${channel} checks the current account before each part on ${interruption}`, async t => {
      const {hub, runtime, sent, flags, config} = await setup(t, channel);
      const [endpoint] = await hub.stewardEndpoints();
      const route = await hub.stewardRoute(channel, config.botId, endpoint.account, 'owner', 'owner');
      let stopping;
      flags.onSend = () => {
        if (interruption === 'stop') stopping = runtime.stop();
        if (interruption === 'revoke') flags.allowed = false;
        if (interruption === 'replace') flags.current = {...config, remoteBotId: 'another', agentId: '101'};
      };
      const external = new AbortController();
      await assert.rejects(hub.sendSteward(route, '长通知'.repeat(3000), {signal: external.signal}),
        {code: 'send-result-unknown'});
      await stopping;
      assert.equal(external.signal.aborted, false);
      if (channel === 'wecomApp') assert.equal(flags.sendSignal.aborted, interruption === 'stop');
      assert.equal(sent.length, 1);
    });
  }

  test(`${channel} suppresses the rest of a long direct reply on revocation`, async t => {
    const {sent, flags, receipts, accept} = await setup(t, channel);
    flags.reply = '长回复'.repeat(3000);
    flags.onSend = () => { flags.authorized = false; };
    await Promise.allSettled([accept(frame('revoke'))]);
    await accept(frame('revoke'));
    assert.equal(sent.length, 1);
    assert.deepEqual(receipts, []);
  });

  test(`${channel} an uncertain delivery cannot trigger a second reply`, async t => {
    const {received, sent, accept, flags, seen, receipts} = await setup(t, channel);
    flags.fail = true;
    if (channel === 'wecomApp') {
      await assert.rejects(accept(frame('lost')), {message: 'Steward reply unavailable'});
    } else {
      await accept(frame('lost'));
    }
    flags.fail = false;
    await accept(frame('lost'));
    assert.ok(seen.has('lost'));
    assert.equal(received.length, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(receipts, []);
  });
}

for (const [failure, code] of [
  ['network', 'bot-not-connected'], ['timeout', 'bot-not-connected'],
  ['cancel', 'aborted'], ['late token', 'aborted'], ['revocation', 'access-denied'], ['replacement', 'unknown-bot'],
]) {
  test(`app reports that delivery has not started on ${failure} during token lookup`, async t => {
    const calls = [];
    const controller = new AbortController();
    const {hub, config, flags} = await setup(t, 'wecomApp', {fetchImpl: async (url, {signal}) => {
      calls.push(url.pathname);
      if (failure === 'network') throw new Error('offline');
      if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (failure === 'cancel' || failure === 'late token') controller.abort();
      if (failure === 'cancel') signal.throwIfAborted();
      if (failure === 'revocation') flags.allowed = false;
      if (failure === 'replacement') flags.current = {...config, agentId: '101'};
      return Response.json({errcode: 0, access_token: 'test'});
    }});
    const [endpoint] = await hub.stewardEndpoints();
    const route = await hub.stewardRoute('wecomApp', config.botId, endpoint.account, 'owner', 'owner');
    await assert.rejects(hub.sendSteward(route, '进度', {signal: controller.signal}), {code});
    assert.deepEqual(calls, ['/cgi-bin/gettoken']);
  });
}

test('app does not retry a notice if the first POST lost its response or a later token refresh failed', async t => {
  const calls = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const {hub, config} = await setup(t, 'wecomApp', {fetchImpl: async url => {
    calls.push(url.pathname);
    if (url.pathname === '/cgi-bin/gettoken') {
      if (calls.length > 1) throw new Error('token refresh offline');
      return Response.json({errcode: 0, access_token: 'test', expires_in: 301});
    }
    if (calls.length === 2) throw new Error('send response lost');
    now += 2000;
    return Response.json({errcode: 0});
  }});
  const [endpoint] = await hub.stewardEndpoints();
  const route = await hub.stewardRoute('wecomApp', config.botId, endpoint.account, 'owner', 'owner');
  await assert.rejects(hub.sendSteward(route, '进度'), {code: 'send-result-unknown'});
  assert.deepEqual(calls, ['/cgi-bin/gettoken', '/cgi-bin/message/send']);
  await assert.rejects(hub.sendSteward(route, '完成'.repeat(500)), {code: 'send-result-unknown'});
  assert.deepEqual(calls.slice(2), ['/cgi-bin/message/send', '/cgi-bin/gettoken']);
});

test('app uses refreshed streams once and sends proactively when there is no refresh', async t => {
  const {received, sent, accept, receipts} = await setup(t, 'wecomApp');
  const refreshed = {streamId: 'stream-1', refreshes: 1};
  const passive = {streamId: 'stream-2', refreshes: 0};
  const wrong = {streamId: 'stream-3', refreshes: 1};
  await accept(frame('a'), refreshed);
  assert.equal(refreshed.content, '已登记');
  assert.equal(refreshed.finished, true);
  assert.deepEqual(sent, []);
  assert.deepEqual(receipts.flat(), []);
  await accept(frame('b'), passive);
  assert.equal(passive.finished, true);
  assert.equal(passive.content, undefined);
  assert.deepEqual(sent, [['owner', '已登记']]);
  await accept(frame('c', command, {agentId: 999}), wrong);
  assert.equal(wrong.finished, true);
  assert.equal(received.length, 2);
  assert.equal(sent.length, 1);
});

test('app callback rejection leaves no registered endpoint', async t => {
  const {hub} = await setup(t, 'wecomApp', {registerError: true});
  assert.deepEqual(await hub.stewardEndpoints(), []);
});

test('app JSON keeps exact message ids and group metadata, including large numeric ids', () => {
  const body = parseWecomAppPlainMessage('{"MsgId":9007199254740993,"MsgType":"text","Content":"test","ChatType":"group","ChatID":"room","AgentID":99}');
  assert.equal(body.msgid, '9007199254740993');
  assert.equal(body.agentId, 99);
  assert.equal(body.chatid, 'room');
  assert.equal(body.chattype, 'group');
  assert.equal(body.text.content, 'test');
  assert.equal(body.quote, undefined);
});
