import { t } from './i18n.mjs';
import { providerMessageIdsFor } from './semantic/delivery.mjs';

/** Shared steward inbound gate and binding-command detection. */

export const STEWARD_BINDING_PATTERN = /^绑定管家(?:\s|$)/u;

/** Text sent when a binding command arrives while no steward is available. */
export const STEWARD_UNAVAILABLE_REPLY = '管家暂不可用，请稍后再试。';
const unavailableReply = () => t(STEWARD_UNAVAILABLE_REPLY);

/** Whether text starts with the steward binding command. */
export function isStewardBindingCommand(text) {
  return typeof text === 'string' && STEWARD_BINDING_PATTERN.test(text.trimStart());
}

function attachmentTooLargeError() {
  const error = new Error('Attachment size exceeded');
  error.code = 'attachment-too-large';
  return error;
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function byteLimit(maxBytes) {
  return typeof maxBytes === 'number' && Number.isFinite(maxBytes)
    ? Math.max(0, maxBytes)
    : Infinity;
}

function binaryData(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

function assertAttachmentSize(data, maxBytes) {
  if (data.length > byteLimit(maxBytes)) throw attachmentTooLargeError();
}

function adaptedBytes(data, name) {
  return typeof name === 'string' && name.length > 0 ? { data, name } : data;
}

function awaitWithSignal(value, signal) {
  if (!signal) return value;
  const pending = Promise.resolve(value);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(resolve, reject);
    if (signal.aborted) onAbort();
    const remove = () => signal.removeEventListener('abort', onAbort);
    pending.then(remove, remove);
  });
}

async function readAttachmentStream(stream, { signal, maxBytes }) {
  const iterator = typeof stream[Symbol.asyncIterator] === 'function'
    ? stream[Symbol.asyncIterator]()
    : stream[Symbol.iterator]();
  const limit = byteLimit(maxBytes);
  const chunks = [];
  let total = 0;
  let done = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const step = await awaitWithSignal(iterator.next(), signal);
      signal?.throwIfAborted();
      if (step.done) {
        done = true;
        break;
      }
      const chunk = typeof step.value === 'string'
        ? Buffer.from(step.value)
        : binaryData(step.value);
      if (!chunk) throw new TypeError('Attachment stream returned non-binary data');
      if (chunk.length === 0) continue;
      total += chunk.length;
      if (total > limit) throw attachmentTooLargeError();
      chunks.push(chunk);
    }
  } finally {
    if (!done) {
      try {
        stream.destroy?.();
      } catch {
        // A closed stream must not mask the original failure.
      }
      try {
        Promise.resolve(iterator.return?.()).catch(() => undefined);
      } catch {
        // The iterator can throw synchronously during cleanup.
      }
    }
  }
  return Buffer.concat(chunks, total);
}

async function adaptAttachmentLoad(result, { signal, maxBytes }) {
  const buffer = binaryData(result);
  if (buffer) {
    assertAttachmentSize(buffer, maxBytes);
    return buffer;
  }
  if (!result || typeof result !== 'object') {
    throw new TypeError('Attachment load returned no data');
  }
  const data = binaryData(result.data);
  if (data) {
    assertAttachmentSize(data, maxBytes);
    return data === result.data ? result : { ...result, data };
  }
  const content = binaryData(result.content);
  if (content) {
    assertAttachmentSize(content, maxBytes);
    return adaptedBytes(content, result.name);
  }
  const buffered = binaryData(result.buffer);
  if (buffered) {
    assertAttachmentSize(buffered, maxBytes);
    return adaptedBytes(buffered, result.name);
  }
  const stream = result.stream ?? (
    typeof result[Symbol.asyncIterator] === 'function' || typeof result[Symbol.iterator] === 'function'
      ? result
      : undefined
  );
  if (stream) {
    const data = await readAttachmentStream(stream, { signal, maxBytes });
    return adaptedBytes(data, result.name);
  }
  throw new TypeError('Attachment load returned no data');
}

function copyLoad(source, target) {
  if (typeof source.load !== 'function') return;
  const load = source.load;
  target.load = async (options) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    // A provider may still return a stream after cancellation. Its reader owns cleanup.
    const pending = Promise.resolve(Reflect.apply(load, source, [options]))
      .then(result => adaptAttachmentLoad(result, { signal, maxBytes: options?.maxBytes }));
    const result = await awaitWithSignal(pending, signal);
    signal?.throwIfAborted();
    return result;
  };
}

function normalizeAttachment(source, fallbackKind) {
  if (!source || typeof source !== 'object') return undefined;
  const attachment = {
    kind: typeof source.kind === 'string' ? source.kind : fallbackKind,
  };
  if (typeof source.name === 'string') attachment.name = source.name;
  if (typeof source.size === 'number') attachment.size = source.size;
  if (typeof source.mime === 'string') attachment.mime = source.mime;
  if (typeof source.unavailableReason === 'string') {
    attachment.unavailableReason = source.unavailableReason;
  }
  copyLoad(source, attachment);
  return attachment;
}

/** Normalize bridge image/file sources into the steward attachment list. */
export function normalizeStewardAttachments(images = [], files = [], extras = []) {
  const attachments = [];
  for (const source of images) {
    const attachment = normalizeAttachment(source, 'image');
    if (attachment) {
      attachment.kind = 'image';
      attachments.push(attachment);
    }
  }
  for (const source of files) {
    const attachment = normalizeAttachment(source, 'file');
    if (attachment) attachments.push(attachment);
  }
  for (const item of extras) {
    const attachment = normalizeAttachment(item, 'file');
    if (attachment) attachments.push(attachment);
  }
  return attachments;
}

/**
 * Convert a bridge reply reference into the steward replyTo fields. Later
 * attachments and files keep their lazy loaders only within this process.
 */
export function normalizeStewardReplyTo(replyTo) {
  if (typeof replyTo === 'string') {
    const messageId = replyTo.trim();
    return messageId ? { messageId } : undefined;
  }
  if (!replyTo || typeof replyTo !== 'object' || Array.isArray(replyTo)) return undefined;
  const normalized = {};
  const messageId = typeof replyTo.messageId === 'string'
    ? replyTo.messageId.trim()
    : (typeof replyTo.id === 'string' ? replyTo.id.trim() : '');
  if (messageId) normalized.messageId = messageId;
  if (typeof replyTo.content === 'string' && replyTo.content) normalized.content = replyTo.content;
  const attachments = [];
  if (Array.isArray(replyTo.attachments)) {
    for (const source of replyTo.attachments) {
      const attachment = normalizeAttachment(source, 'file');
      if (attachment) attachments.push(attachment);
    }
  }
  if (Array.isArray(replyTo.images)) {
    for (const source of replyTo.images) {
      const attachment = normalizeAttachment(source, 'image');
      if (attachment) {
        attachment.kind = 'image';
        attachments.push(attachment);
      }
    }
  }
  if (attachments.length) normalized.attachments = attachments;
  if (Array.isArray(replyTo.files)) {
    const files = [];
    for (const source of replyTo.files) {
      const attachment = normalizeAttachment(source, 'file');
      if (attachment) files.push(attachment);
    }
    if (files.length) normalized.files = files;
  }
  if (typeof replyTo.unavailableReason === 'string') {
    normalized.unavailableReason = replyTo.unavailableReason;
  }
  if (typeof replyTo.load === 'function') normalized.load = replyTo.load;
  return Object.keys(normalized).length ? normalized : undefined;
}

/**
 * Run one inbound message through the steward. Ordinary commands and handled
 * messages stay out of the model path; every failure is contained here.
 */
export async function routeToSteward({ steward, command, binding, message, fallbackReply }) {
  if (command && !binding) return { mode: 'passthrough', available: Boolean(steward) };
  if (!steward) {
    if (!binding) return { mode: 'passthrough', available: false };
    return {
      mode: 'consumed',
      handled: true,
      available: false,
      reply: fallbackReply ?? unavailableReply(),
    };
  }
  try {
    const result = await steward.receive(message);
    if (!result || typeof result !== 'object') {
      throw new TypeError('steward returned no result');
    }
    if (result.handled === true) {
      const consumed = {
        mode: 'consumed',
        handled: true,
        available: result.available !== false,
        ...(typeof result.reply === 'string' ? { reply: result.reply } : {}),
      };
      if (typeof result.isAuthorized === 'function') {
        consumed.isAuthorized = result.isAuthorized;
      }
      if (typeof result.onSent === 'function') consumed.onSent = result.onSent;
      return consumed;
    }
    if (binding) {
      return {
        mode: 'consumed',
        handled: true,
        available: false,
        reply: fallbackReply ?? unavailableReply(),
      };
    }
    if (result.available === false) return { mode: 'passthrough', available: false };
    return { mode: 'passthrough', available: true };
  } catch {
    return {
      mode: 'consumed',
      handled: true,
      available: false,
      reply: fallbackReply ?? unavailableReply(),
    };
  }
}

/**
 * Send a steward-owned reply after re-checking authorization, then report the
 * produced provider message ids. Unauthorized replies are dropped silently.
 * @param {object} result result returned by routeToSteward
 * @param {object} hooks sending and bookkeeping callbacks
 * @returns {Promise<{delivered: boolean, ids?: string[]}>} delivery outcome
 */
export async function deliverStewardReply(result, { send, markSeen, clearAccepted }) {
  if (result?.mode !== 'consumed' || result.handled !== true
    || typeof result.reply !== 'string' || result.reply.length === 0) {
    return { delivered: false };
  }
  if (typeof result.isAuthorized === 'function') {
    let authorized;
    try {
      authorized = result.isAuthorized() === true;
    } catch {
      authorized = false;
    }
    if (!authorized) return { delivered: false };
  }
  const raw = await send(result.reply);
  const ids = (Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []))
    .filter((id) => typeof id === 'string' && id.length > 0);
  for (const id of providerMessageIdsFor(raw)) {
    if (!ids.includes(id)) ids.push(id);
  }
  if (typeof result.onSent === 'function') {
    try {
      await result.onSent(ids);
    } catch {
      // The reply is already delivered; a bookkeeping failure must not resend it.
    }
  }
  try {
    await markSeen();
  } finally {
    clearAccepted();
  }
  return { delivered: true, ids };
}
