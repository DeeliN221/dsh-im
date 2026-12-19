import { isSharedLocalCommand } from './command-permission.mjs';
import { evaluateInboundAccess } from './inbound-access.mjs';
import {
  deliverStewardReply, normalizeStewardAttachments, normalizeStewardReplyTo, routeToSteward,
} from './steward-inbound.mjs';

/** Keep the binding command out of batches, approval replies and model input. */
export function routeWecomSteward({
  steward, binding, senderId, messageId, text, inbound, quote, send, fallback, sink,
  state, status, policy, accepted, tasks, signal,
}) {
  const authorized = () => !signal?.aborted && evaluateInboundAccess(policy, {
    conversationType: 'direct', senderIds: senderId, isCommand: true,
  }).allowed;
  if (!binding && (!steward || !authorized() || isSharedLocalCommand(text))) return fallback();
  const ref = quote?.msgid ?? quote?.MsgId;
  const replyTo = typeof ref === 'string' && ref.trim()
    ? normalizeStewardReplyTo({ ...inbound.replyTo, messageId: ref })
    : (quote || inbound.replyTo ? { unavailableReason: 'missing-message-id' } : undefined);
  const clearAccepted = () => accepted.delete(messageId);
  const handle = async () => {
    const result = await routeToSteward({
      steward, binding, message: {
        senderId, chatId: senderId, messageId, text, replyTo,
        attachments: normalizeStewardAttachments(inbound.images, inbound.files),
      },
    });
    if (!binding && result.mode === 'passthrough' && !signal?.aborted) return fallback();
    try {
      // A provider timeout leaves delivery uncertain. Redelivery must not send a second copy.
      await state.markSeen(messageId);
      status.messagesReceived += 1;
      status.lastMessageAt = new Date().toISOString();
      if (!authorized()) return;
      const outcome = await deliverStewardReply(result, {
        send: (reply) => {
          if (sink && !sink.finished()) {
            const streamed = sink.refreshes() > 0 && sink.append(reply, { replace: true });
            sink.finish();
            // The local stream id cannot identify a quoted provider message.
            if (streamed) return [];
          }
          return send(reply, result.isAuthorized);
        },
        markSeen: () => {}, clearAccepted,
      });
      if (outcome.delivered) {
        status.messagesReplied += 1;
        status.lastReplyAt = new Date().toISOString();
      }
    } catch {
      // The application callback server may include error.message in a stream response.
      throw new Error('Steward reply unavailable');
    } finally {
      clearAccepted();
      if (sink && !sink.finished()) sink.finish();
    }
  };
  const task = handle().finally(() => tasks.delete(task));
  tasks.add(task);
  return task;
}
