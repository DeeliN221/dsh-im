import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProductionController } from '../../../plugin-src/host/channels/feishu/production.mjs';
import { createStewardRuntime } from '../../../plugin-src/host/steward.mjs';
import { PluginConfigStore } from '../../../src/channels/feishu/plugin-config-store.mjs';

const command = '绑定管家 0123456789abcdef12345678';
const event = (id, text, group = false) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
  message: {
    chat_type: group ? 'group' : 'p2p', chat_id: group ? 'oc_group' : 'oc_private', message_id: id,
    message_type: 'text', content: JSON.stringify({ text }),
    mentions: group ? [{ key: '@_user_1', id: { open_id: 'ou_bot_first' } }] : [],
  },
});

async function setup(t, verifiedId = 'ou_bot_first') {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-feishu-steward-'));
  const configs = await new PluginConfigStore(join(directory, 'config.json')).load();
  await configs.saveBot({ id: 'first', appId: 'cli_first', secretRef: 'TEST_first',
    ownerOpenIds: ['ou_owner'], botOpenId: 'ou_bot_first' });
  const steward = createStewardRuntime();
  const received = [], sent = [], receipts = [];
  const ack = [Promise.withResolvers(), Promise.withResolvers()];
  const state = { verifies: 0 };
  const firstSend = Promise.withResolvers();
  const service = { receive(message) {
    received.push(message);
    return { handled: true, reply: '确认', onSent(ids) { receipts.push(ids); ack[receipts.length - 1]?.resolve(); } };
  } };
  const send = async request => {
    sent.push(request);
    firstSend.resolve(request);
    await state.onSend?.();
    return { code: 0, data: { message_id: `om_sent_${sent.length}`, chat_id: 'oc_private' } };
  };
  let receive;
  const lark = {
    Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' }, LoggerLevel: { info: 'info' },
    Client: class { im = { v1: { message: { create: send, reply: send } } }; },
    EventDispatcher: class { register(handlers) { this.handlers = handlers; return this; } },
    WSClient: class {
      constructor(options) { this.options = options; }
      async start({ eventDispatcher }) {
        receive = eventDispatcher.handlers['im.message.receive_v1'];
        this.options.onReady();
      }
      getConnectionStatus() { return { state: 'connected' }; }
      close() {}
    },
  };
  class Harness {
    async ensureRunning() {}
    stopManagedProcess() {}
  }
  let production, detach;
  const close = async () => { await production?.close(); production = undefined; };
  t.after(async () => {
    await close();
    detach?.();
    assert.equal(await realpath(directory), directory);
    await rm(directory, { recursive: true, force: true });
  });
  production = await createProductionController({
    credentials: { resolve: async () => ({ value: 'test' }) }, typertGateway: { invoke() {}, stream() {} },
    logger: { warn() {}, info() {}, error() {} }, emit() {},
  }, { dataDir: directory, workspace: directory, steward }, {
    lark, HarnessClient: Harness, proxyEnv: {},
    verifyFeishuApp: async () => { state.verifies++; return { openId: verifiedId }; },
    createConnectionSupervisor: () => ({ ready: Promise.resolve(), start() { return this; }, async close() {} }),
  });
  const status = await production.controller.initialize();
  assert.equal(typeof receive, 'function', JSON.stringify(status));
  assert.equal(state.verifies, 0);
  detach = steward.attach(service);
  return { steward, receive, ack, received, sent, receipts, close, controller: production.controller,
    state, detach, firstSend: firstSend.promise };
}

test('Feishu production trusts only observed private chats and delivers replies once to the original user',
  { timeout: 10000 }, async t => {
    const { steward, receive, ack, received, sent, receipts, close, controller } = await setup(t);
    const [endpoint] = await steward.stewardEndpoints();
    assert.equal(endpoint?.channel, 'feishu');
    assert.equal(endpoint.botId, 'first');
    const { account } = await controller.describeDeliveryAccount('first');
    assert.equal(endpoint.account, account.fingerprint);
    const routeFor = chat => steward.stewardRoute('feishu', 'first', endpoint.account, 'ou_owner', chat);
    await assert.rejects(routeFor('oc_private'), { code: 'not-private' });
    receive(event('om_group', '@_user_1 ' + command, true));
    receive(event('om_bind', command));
    receive(event('om_bind', command));
    await ack[0].promise;
    receive(event('om_bind', command));
    const progress = event('om_progress', '报价比到哪了');
    progress.message.parent_id = 'om_sent_1';
    receive(progress);
    await ack[1].promise;
    assert.deepEqual(received.map(m => [m.messageId, m.senderId, m.chatId, m.text]), [
      ['om_bind', 'ou_owner', 'oc_private', command], ['om_progress', 'ou_owner', 'oc_private', '报价比到哪了'],
    ]);
    assert.equal(received[1].replyTo.messageId, 'om_sent_1');
    assert.deepEqual(receipts, [['om_sent_1'], ['om_sent_2']]);
    await assert.rejects(routeFor('oc_group'), { code: 'not-private' });
    const route = await routeFor('oc_private');
    assert.deepEqual(await steward.sendSteward(route, '已完成'), { status: 'sent', messageIds: ['om_sent_3'] });
    assert.equal(sent.length, 3);
    assert.equal(sent[2].params.receive_id_type, 'open_id');
    assert.equal(sent[2].data.receive_id, 'ou_owner');
    assert.deepEqual(JSON.parse(sent[2].data.content), { text: '已完成' });
    await close();
    assert.deepEqual(await steward.stewardEndpoints(), []);
    assert.equal(steward.canSteward(route), false);
    receive(event('om_late', command));
    assert.equal(received.length, 2);
  });

test('Feishu cannot use a bot identity different from the saved bot for steward delivery', async t => {
  const { steward } = await setup(t, 'ou_another');
  assert.deepEqual(await steward.stewardEndpoints(), []);
});

test('Feishu reserves binding codes when the service is off without requesting bot credentials',
  { timeout: 10000 }, async t => {
    const { receive, firstSend, detach, state, received } = await setup(t);
    detach();
    receive(event('om_off', command));
    const response = await firstSend;
    assert.equal(response.data.receive_id, 'oc_private');
    assert.ok(!response.data.content.includes(command));
    assert.equal(state.verifies, 0);
    assert.deepEqual(received, []);
  });

test('Feishu releases a hanging steward reply and ignores both redelivery and the late receipt',
  { timeout: 10000 }, async t => {
    const { receive, firstSend, state, received, sent, receipts, close } = await setup(t);
    const pending = Promise.withResolvers();
    state.onSend = () => pending.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    receive(event('om_timeout', command));
    await firstSend;
    t.mock.timers.tick(15_000);
    await new Promise(resolve => setImmediate(resolve));
    receive(event('om_timeout', command));
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    await close();
    assert.equal(sent.length, 1);
    assert.equal(received.length, 1);
    assert.deepEqual(receipts, []);
  });

test('Feishu preserves multilingual text within each message limit and cannot repeat a partial send',
  { timeout: 10000 }, async t => {
    const { steward, receive, ack, received, sent, state, detach } = await setup(t);
    receive(event('om_bind', command));
    await ack[0].promise;
    const route = await steward.stewardRoute('feishu', 'first', received[0].account, 'ou_owner', 'oc_private');
    const text = '报'.repeat(5833) + '💡' + '\n\n报价💡"'.repeat(1800);
    const result = await steward.sendSteward(route, text);
    const parts = sent.slice(1).map(r => JSON.parse(r.data.content).text);
    assert.ok(parts.length > 1);
    assert.equal(result.messageIds.length, parts.length);
    assert.equal(parts.join(''), text);
    assert.ok(parts.every(p => p.isWellFormed() && Buffer.byteLength(JSON.stringify({ text: p })) <= 18000));
    const count = sent.length;
    state.onSend = detach;
    await assert.rejects(steward.sendSteward(route, text), { code: 'send-result-unknown' });
    assert.equal(sent.length, count + 1);
    assert.equal(state.verifies, 1);
  });
