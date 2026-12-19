import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deliverStewardReply,
  normalizeStewardAttachments,
  normalizeStewardReplyTo,
  routeToSteward,
} from '../../../src/channels/shared/steward-inbound.mjs';

function attachmentLoader(load) {
  const [attachment] = normalizeStewardAttachments([], [{ kind: 'file', load }]);
  return attachment;
}

test('attachment load returns a bounded buffer for async stream sources', async () => {
  const chunks = [Buffer.from('abc'), Buffer.from('de')];
  let index = 0;
  let destroyed = 0;
  let returns = 0;
  const iterator = {
    next() {
      return index < chunks.length
        ? { value: chunks[index++], done: false }
        : { done: true };
    },
    return() {
      returns += 1;
      return { done: true };
    },
  };
  const stream = {
    [Symbol.asyncIterator]: () => iterator,
    destroy() {
      destroyed += 1;
    },
  };
  const [attachment] = normalizeStewardAttachments([], [{
    kind: 'file',
    name: 'notes.txt',
    async load({ maxBytes }) {
      assert.equal(maxBytes, 5);
      return { stream };
    },
  }]);
  const controller = new AbortController();
  const result = await attachment.load({ signal: controller.signal, maxBytes: 5 });

  assert.deepEqual(result, Buffer.from('abcde'));
  assert.equal(returns, 0);
  controller.abort();
  assert.equal(destroyed, 0);
});

test('synchronous stream loaders are adapted to buffers', async () => {
  const attachment = attachmentLoader(() => ({
    stream: [Buffer.from('ab'), Buffer.from('cd')],
  }));
  const named = attachmentLoader(() => ({
    stream: [Buffer.from('named')],
    name: 'inline.txt',
  }));

  assert.deepEqual(await attachment.load({ maxBytes: 4 }), Buffer.from('abcd'));
  assert.deepEqual(
    await named.load({ maxBytes: 5 }),
    { data: Buffer.from('named'), name: 'inline.txt' },
  );
});

test('oversized streams stop at the limit and close immediately', async () => {
  let pulls = 0;
  let returns = 0;
  let destroys = 0;
  const iterator = {
    next() {
      pulls += 1;
      return { value: Buffer.alloc(3, 1), done: false };
    },
    return() {
      returns += 1;
      return { done: true };
    },
  };
  const stream = {
    [Symbol.iterator]: () => iterator,
    destroy() {
      destroys += 1;
    },
  };
  const attachment = attachmentLoader(async ({ maxBytes }) => {
    assert.equal(maxBytes, 4);
    return { stream };
  });

  await assert.rejects(attachment.load({ maxBytes: 4 }), (error) => {
    assert.equal(error.message, 'Attachment size exceeded');
    assert.equal(error.code, 'attachment-too-large');
    return true;
  });
  assert.equal(pulls, 2);
  assert.equal(returns, 1);
  assert.equal(destroys, 1);
});

test('buffer, data, and content loaders keep their byte payloads and names', async () => {
  const bytes = Buffer.from('raw');
  const raw = await attachmentLoader(() => bytes).load({ maxBytes: 3 });
  assert.equal(raw, bytes);

  const data = Buffer.from('payload');
  const dataSource = { data, name: 'report.bin' };
  const dataResult = await attachmentLoader(() => dataSource).load({ maxBytes: 7 });
  assert.equal(dataResult, dataSource);
  assert.equal(dataResult.data, data);

  const content = Buffer.from('text');
  assert.deepEqual(
    await attachmentLoader(() => ({ content, name: 'page.html' })).load({ maxBytes: 4 }),
    { data: content, name: 'page.html' },
  );
  assert.deepEqual(
    await attachmentLoader(() => ({ content })).load({ maxBytes: 4 }),
    content,
  );

  await assert.rejects(
    attachmentLoader(() => ({ content: Buffer.alloc(5) })).load({ maxBytes: 4 }),
    /Attachment size exceeded/,
  );
  await assert.rejects(
    attachmentLoader(() => Buffer.alloc(5)).load({ maxBytes: 4 }),
    /Attachment size exceeded/,
  );
});

test('pre-aborted attachments reject before calling the source loader', async () => {
  let calls = 0;
  const attachment = attachmentLoader(() => {
    calls += 1;
    return Buffer.from('never');
  });
  const controller = new AbortController();
  const reason = new Error('stopped before load');
  controller.abort(reason);

  await assert.rejects(
    attachment.load({ signal: controller.signal, maxBytes: 10 }),
    (error) => error === reason,
  );
  assert.equal(calls, 0);
});

test('a download which arrives after cancellation is closed without reading a byte', async () => {
  const download = Promise.withResolvers();
  const controller = new AbortController();
  const attachment = attachmentLoader(() => download.promise);
  const loading = attachment.load({ signal: controller.signal, maxBytes: 10 });
  controller.abort();
  await assert.rejects(loading, { name: 'AbortError' });
  let pulls = 0, destroys = 0, returns = 0;
  download.resolve({ stream: {
    destroy() { destroys++; },
    [Symbol.asyncIterator]() { return this; },
    next() { pulls++; return { done: true }; },
    return() { returns++; return { done: true }; },
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ pulls, destroys, returns }, { pulls: 0, destroys: 1, returns: 1 });
});

test('aborting mid-stream rejects and closes the stream', async () => {
  let pulls = 0;
  let returns = 0;
  let destroys = 0;
  const iterator = {
    next() {
      pulls += 1;
      if (pulls === 1) return Promise.resolve({ value: Buffer.from('a'), done: false });
      return new Promise(() => {});
    },
    return() {
      returns += 1;
      return Promise.resolve({ done: true });
    },
  };
  const stream = {
    [Symbol.asyncIterator]: () => iterator,
    destroy() {
      destroys += 1;
    },
  };
  const attachment = attachmentLoader(async () => ({ stream }));
  const controller = new AbortController();
  const reason = new Error('cancelled mid-stream');
  const pending = attachment.load({ signal: controller.signal, maxBytes: 10 });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pulls, 2);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(returns, 1);
  assert.equal(destroys, 1);
});

test('message-level replyTo loaders are left unwrapped', async () => {
  const sentinel = { stream: { untouched: true } };
  const messageLoad = (options) => {
    assert.deepEqual(options, { signal: undefined });
    return sentinel;
  };
  const normalized = normalizeStewardReplyTo({
    messageId: 'm-1',
    content: 'quoted text',
    load: messageLoad,
  });

  assert.equal(normalized.load, messageLoad);
  assert.equal(normalized.load({ signal: undefined }), sentinel);
});

test('routeToSteward preserves pass-through and unavailable outcomes', async () => {
  assert.deepEqual(
    await routeToSteward({
      steward: { receive: async () => assert.fail('ordinary commands bypass the steward') },
      command: true,
      binding: false,
      message: {},
    }),
    { mode: 'passthrough', available: true },
  );
  assert.deepEqual(
    await routeToSteward({ command: true, binding: false, message: {} }),
    { mode: 'passthrough', available: false },
  );
  assert.deepEqual(
    await routeToSteward({ binding: true, message: {}, fallbackReply: 'temporarily unavailable' }),
    {
      mode: 'consumed',
      handled: true,
      available: false,
      reply: 'temporarily unavailable',
    },
  );
  assert.deepEqual(
    await routeToSteward({
      steward: { receive: async () => { throw new Error('broken'); } },
      binding: true,
      message: {},
      fallbackReply: 'fallback after error',
    }),
    {
      mode: 'consumed',
      handled: true,
      available: false,
      reply: 'fallback after error',
    },
  );

  const isAuthorized = () => true;
  const onSent = () => {};
  assert.deepEqual(
    await routeToSteward({
      steward: {
        receive: async () => ({
          handled: true,
          available: true,
          reply: 'handled reply',
          isAuthorized,
          onSent,
        }),
      },
      binding: false,
      message: {},
    }),
    {
      mode: 'consumed',
      handled: true,
      available: true,
      reply: 'handled reply',
      isAuthorized,
      onSent,
    },
  );
});

test('deliverStewardReply checks authorization, collects ids, and runs bookkeeping', async () => {
  let sent = 0;
  let marked = 0;
  let cleared = 0;
  const unauthorized = await deliverStewardReply({
    mode: 'consumed',
    handled: true,
    reply: 'must not send',
    isAuthorized: () => false,
  }, {
    send: async () => {
      sent += 1;
      return ['unused'];
    },
    markSeen: async () => { marked += 1; },
    clearAccepted: () => { cleared += 1; },
  });
  assert.deepEqual(unauthorized, { delivered: false });
  assert.equal(sent, 0);
  assert.equal(marked, 0);
  assert.equal(cleared, 0);

  const seenIds = [];
  const outcome = await deliverStewardReply({
    mode: 'consumed',
    handled: true,
    reply: 'hello',
    isAuthorized: () => true,
    onSent: async (ids) => {
      assert.deepEqual(ids, ['message-1']);
      throw new Error('bookkeeping failed after delivery');
    },
  }, {
    send: async (text) => {
      assert.equal(text, 'hello');
      return { message_id: 'message-1' };
    },
    markSeen: async () => { seenIds.push('seen'); },
    clearAccepted: () => { seenIds.push('cleared'); },
  });

  assert.deepEqual(outcome, { delivered: true, ids: ['message-1'] });
  assert.deepEqual(seenIds, ['seen', 'cleared']);

  const skipped = await deliverStewardReply({
    mode: 'consumed',
    handled: true,
    reply: '',
  }, {
    send: async () => assert.fail('empty replies are not sent'),
    markSeen: async () => {},
    clearAccepted: () => {},
  });
  assert.deepEqual(skipped, { delivered: false });
});
