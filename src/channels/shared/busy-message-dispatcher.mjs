import { steerMessage } from './control-command.mjs';
import { isSharedLocalCommand } from './command-permission.mjs';
import { evaluateInboundAccess } from './inbound-access.mjs';
import { normalizeBusyMessageMode } from './message-mode.mjs';
import { t } from './i18n.mjs';
import {
  messageFailureDiagnostic, messageFailureText, setLastMessageFailure,
} from './message-failure.mjs';

export function canAutomaticallySteer(policy, conversationType, senderIds) {
  // Legacy bridges have already checked their owner/allowlist at acceptance.
  return !policy || evaluateInboundAccess(policy, {
    conversationType, senderIds, text: '/steer', isCommand: true,
  }).allowed;
}

/** Serialize only routing/submission, leaving the existing task queues intact. */
export class BusyMessageDispatcher {
  #tails = new Map();
  #tasks = new Set();

  dispatch({
    key, messageId, text, commandText = text, eligible, harness, state, status,
    control, signal, enhancement, pendingInteraction, acceptedMessageIds,
    mode = harness.currentBusyMessageMode?.(), onFailure, steerMedia, waitingForTurn,
    steerWaitIntervalMs = 300, steerWaitAttempts = 5,
    enqueue, send, logger = console, onSteered, onError, steerReceipt = true,
  }) {
    // Read once, before any await: a settings change cannot reinterpret this input.
    const steerCandidate = normalizeBusyMessageMode(mode) === 'steer'
      && (typeof eligible === 'function' ? eligible() : eligible) && !isSharedLocalCommand(commandText);
    // A picture or an attachment sent with the follow-up steers as one message:
    // the words and the media of one user action reach the running turn together.
    // Only a steering attempt inspects the media, and unreadable media never turns
    // a follow-up into an error — it falls back to the ordinary text steer.
    let media = null;
    if (steerCandidate) {
      try {
        media = typeof steerMedia === 'function' ? steerMedia() : steerMedia;
      } catch {
        media = null;
      }
    }
    const images = Array.isArray(media?.images) ? media.images.filter(Boolean) : [];
    const files = Array.isArray(media?.files) ? media.files.filter(Boolean) : [];
    const steer = steerCandidate && (Boolean(text?.trim()) || images.length > 0 || files.length > 0);
    const report = async (error) => {
      onFailure?.(error);
      if (signal?.aborted || error?.code === 'turn-stopped') return;
      if (onError) return onError(error);
      status.lastError = error?.message ?? String(error);
      const failure = setLastMessageFailure(status, error);
      logger.error?.('[dsh-im] failed to route a message:', messageFailureDiagnostic(error, failure));
      await Promise.resolve().then(() => send(messageFailureText(failure))).catch(() => undefined);
    };
    const queue = (alreadyRecorded = false) => ({ completion: enqueue({ alreadyRecorded }) });
    const submitSteer = () => steerMessage(text, harness, state, key, {
      signal, control, enhancement, pendingInteraction: pendingInteraction(), bestEffort: true,
      ...(images.length > 0 || files.length > 0 ? { media: { images, files } } : {}),
    });
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const route = async () => {
      signal?.throwIfAborted();
      if (!steer || pendingInteraction()) return queue();
      if (state.hasSeen(messageId)) return {};
      await state.markSeen(messageId);
      status.messagesReceived = (status.messagesReceived ?? 0) + 1;
      status.lastMessageAt = new Date().toISOString();
      signal?.throwIfAborted();
      let submitted = await submitSteer();
      // One user action often arrives as several messages (a picture, then the
      // words typed with it). While this chat's earlier message is still being
      // prepared, its turn is about to open: wait for it and steer into that
      // turn instead of queueing a second one, so the pair is answered once.
      // Waiting only pays off when this Harness can hand out session handles at
      // all; a fixture or adapter without them can never accept a steer.
      const steerPossible = typeof harness?.workspaceSession === 'function';
      for (let attempt = 0;
        steerPossible && !submitted && attempt < steerWaitAttempts && waitingForTurn?.() === true;
        attempt += 1) {
        await sleep(steerWaitIntervalMs);
        signal?.throwIfAborted();
        if (pendingInteraction()) return queue(true);
        submitted = await submitSteer();
      }
      if (!submitted) return queue(true);
      // Submission is final even if its receipt fails.
      if (steerReceipt) await send(t('已提交补充指令，Agent 会在下一步读取。'));
      await onSteered?.();
      status.lastError = null;
      return {};
    };

    const previous = this.#tails.get(key);
    // Preserve synchronous queue reservation for the default/attachment path.
    const routed = !previous && !steer
      ? Promise.resolve(queue())
      : (previous ?? Promise.resolve()).catch(() => undefined).then(route);
    const tail = routed.then(() => undefined, () => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    const task = routed.catch(async (error) => {
      await report(error);
      return {};
    }).then(({ completion }) => completion).finally(() => {
      acceptedMessageIds.delete(messageId);
      this.#tasks.delete(task);
    });
    this.#tasks.add(task);
    return task;
  }

  // A steer attempt may still fall back to enqueueing the original input.
  isRouting(key) {
    return this.#tails.has(key);
  }

  async whenIdle() {
    await Promise.allSettled([...this.#tasks]);
  }
}
