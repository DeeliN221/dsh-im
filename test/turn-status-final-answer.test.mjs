import assert from 'node:assert/strict';
import test from 'node:test';
import { HarnessReplyTracker } from '../src/channels/shared/harness-client.mjs';
import { extractCompletedTurnAnswer } from '../src/channels/shared/deferred-delivery.mjs';

const PROMPT_RPC_ID = 'turn-status-final';

const text = (value) => ({ type: 'text', text: value });
const turnStatusCall = (status, id = 'call-status') => ({
  type: 'tool-call', id, name: 'turn_status', arguments: JSON.stringify({ status }),
});
const message = (turn, step, content) => ({
  type: 'assistant/message',
  data: { turn, step, message: { content } },
});
const delta = (turn, step, index, value) => ({
  type: 'assistant/chunk',
  data: { turn, step, chunk: { type: 'text-delta', index, text: value } },
});
const turnStatusEvent = (turn, step, status, callId = 'call-status') => ({
  type: 'tool/call',
  data: { turn, step, name: 'turn_status', callId, arguments: JSON.stringify({ status }) },
});
const toolResult = (turn, step, callId = 'call-status') => ({
  type: 'tool/result',
  data: {
    turn,
    step,
    message: {
      content: [{
        type: 'tool-result',
        toolCallId: callId,
        content: [{ type: 'text', text: 'turn_status: done' }],
      }],
    },
  },
});
const otherTool = (turn, step) => ({
  type: 'tool/call',
  data: { turn, step, name: 'bash', callId: `bash-${step}`, arguments: '{"command":"ls"}' },
});

function turnEvents(body, rpcId = PROMPT_RPC_ID) {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { turn: 1, source: { rpcId } } },
    ...body,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ ...event, seq }));
}

function run(body) {
  const events = turnEvents(body);
  const narrationTracker = new HarnessReplyTracker({ promptRpcId: PROMPT_RPC_ID });
  const finalTracker = new HarnessReplyTracker({ promptRpcId: PROMPT_RPC_ID, finalAnswerOnly: true });
  const narrationUpdates = [];
  const finalUpdates = [];
  // Feed in small polls so live updates and repeated delivery are exercised.
  for (let index = 0; index < events.length; index += 2) {
    narrationUpdates.push(...narrationTracker.consumeAll(events.slice(0, index + 2)));
    finalUpdates.push(...finalTracker.consumeAll(events.slice(0, index + 2)));
  }
  const recovered = extractCompletedTurnAnswer(events.toReversed().map((event) => ({ event })), { turn: 1 });
  const recoveredFinal = extractCompletedTurnAnswer(events.toReversed().map((event) => ({ event })), {
    turn: 1,
    finalAnswerOnly: true,
  });
  return {
    events,
    answer: narrationTracker.answer,
    finalAnswer: finalTracker.finalAnswer,
    narrationUpdates,
    finalUpdates,
    recovered,
    recoveredFinal,
  };
}

test('a closing restatement after turn_status(done) never becomes a bot message', () => {
  const result = run([
    message(1, 1, [text('真实答复：流程已恢复。'), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text('已收尾。')]),
  ]);
  assert.equal(result.answer, '真实答复：流程已恢复。');
  assert.equal(result.finalAnswer, '真实答复：流程已恢复。');
  assert.equal(result.recovered.text, '真实答复：流程已恢复。');
  assert.equal(result.recoveredFinal.text, '真实答复：流程已恢复。');
  for (const updates of [result.narrationUpdates, result.finalUpdates]) {
    const messages = updates.filter((update) => update.type === 'assistant-message');
    assert.deepEqual(messages.map((update) => update.text), ['真实答复：流程已恢复。']);
    assert.equal(messages[0].turnStatus, 'done');
    assert.equal(messages[0].hasToolCall, true);
    assert.equal(updates.some((update) => update.type === 'tool' && update.name === 'turn_status'), false);
    assert.equal(JSON.stringify(updates).includes('已收尾'), false);
    assert.equal(updates.some((update) => update.type === 'tool-result'), false);
  }
});

test('an equal-length reply after turn_status(done) is new content and stays', () => {
  const declared = '同一句复述';
  const later = '另一句新内容';
  const result = run([
    message(1, 1, [text(declared), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text(later)]),
  ]);
  assert.equal(result.answer, `${declared}\n\n${later}`);
  assert.equal(result.finalAnswer, `${declared}\n\n${later}`);
  assert.equal(result.recovered.text, `${declared}\n\n${later}`);
  assert.equal(result.recoveredFinal.text, `${declared}\n\n${later}`);
});

test('a longer reply after turn_status(done) is new content and stays', () => {
  const declared = '先给结论。';
  const later = '这是更长的后续说明文字，不能按收尾丢弃。';
  const result = run([
    message(1, 1, [text(declared), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text(later)]),
  ]);
  assert.equal(result.answer, `${declared}\n\n${later}`);
  assert.equal(result.finalAnswer, `${declared}\n\n${later}`);
  assert.equal(result.recovered.text, `${declared}\n\n${later}`);
  assert.equal(result.recoveredFinal.text, `${declared}\n\n${later}`);
});

test('a shorter follow-up question after turn_status(done) is kept', () => {
  const declared = '工作区已接好，体检基线也建好了，persona 层按评审结论没有改动。';
  const question = '还需要你确认一个关键问题：有没有做过根除治疗？';
  const result = run([
    message(1, 1, [text(declared), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text(question)]),
  ]);
  assert.equal(result.answer, `${declared}\n\n${question}`);
  assert.equal(result.finalAnswer, `${declared}\n\n${question}`);
  assert.equal(result.recovered.text, `${declared}\n\n${question}`);
  assert.equal(result.recoveredFinal.text, `${declared}\n\n${question}`);
});

test('declaring done without text keeps the answer written in the next step', () => {
  const result = run([
    message(1, 1, [turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text('真实答复')]),
  ]);
  assert.equal(result.answer, '真实答复');
  assert.equal(result.finalAnswer, '真实答复');
  assert.equal(result.recovered.text, '真实答复');
  assert.equal(result.recoveredFinal.text, '真实答复');
});

test('turn_status(continue) keeps its prose and the following answer', () => {
  const preamble = '我先检查一下配置，然后把结果告诉你。';
  const followup = '检查完了。';
  const result = run([
    message(1, 1, [text(preamble), turnStatusCall('continue')]),
    turnStatusEvent(1, 1, 'continue'),
    toolResult(1, 1),
    message(1, 2, [text(followup)]),
  ]);
  assert.equal(result.answer, `${preamble}\n\n${followup}`);
  assert.equal(result.finalAnswer, followup);
  assert.equal(result.recovered.text, `${preamble}\n\n${followup}`);
  assert.equal(result.recoveredFinal.text, followup);
  assert.equal(
    result.narrationUpdates.filter((update) => update.type === 'assistant-message').length,
    2,
  );
  const toolUpdate = result.narrationUpdates.find((update) => update.type === 'tool');
  assert.equal(toolUpdate.turnStatus, 'continue');
});

test('turn_status(blocked) keeps both the declaration and the justification', () => {
  const declaration = '需要你批准删除操作，这条不能自行执行。';
  const justification = '请确认后我再继续。';
  const result = run([
    message(1, 1, [text(declaration), turnStatusCall('blocked')]),
    turnStatusEvent(1, 1, 'blocked'),
    toolResult(1, 1),
    message(1, 2, [text(justification)]),
  ]);
  assert.equal(result.answer, `${declaration}\n\n${justification}`);
  assert.equal(result.finalAnswer, `${declaration}\n\n${justification}`);
  assert.equal(result.recovered.text, `${declaration}\n\n${justification}`);
  assert.equal(result.recoveredFinal.text, `${declaration}\n\n${justification}`);
});

test('a tool after turn_status(done) makes later text current again', () => {
  const declared = '先给结论。';
  const result = run([
    message(1, 1, [text(declared), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
    message(1, 2, [text('再检查一项。')]),
    otherTool(1, 2),
    message(1, 3, [text('结论更新。')]),
  ]);
  assert.equal(result.answer, `${declared}\n\n再检查一项。\n\n结论更新。`);
  assert.equal(result.finalAnswer, '结论更新。');
  assert.equal(result.recovered.text, `${declared}\n\n再检查一项。\n\n结论更新。`);
  assert.equal(result.recoveredFinal.text, '结论更新。');
});

test('streamed closing deltas never reach live previews', () => {
  const tracker = new HarnessReplyTracker({ promptRpcId: PROMPT_RPC_ID });
  const prefix = turnEvents([
    message(1, 1, [text('真实答复：已完成。'), turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
  ]).slice(0, -1);
  tracker.consumeAll(prefix);
  assert.equal(tracker.answer, '真实答复：已完成。');
  const updates = [
    ...tracker.consumeAll([delta(1, 2, 0, '没问'), delta(1, 2, 0, '题')]),
    ...tracker.consumeAll([message(1, 2, [text('没问题')])]),
    ...tracker.consumeAll([{ type: 'turn/end', seq: 99, data: { turn: 1, reason: { kind: 'completed' } } }]),
  ];
  assert.equal(tracker.answer, '真实答复：已完成。');
  assert.equal(
    updates.some((update) => update.type === 'assistant-message' || update.type === 'text'),
    false,
  );
  assert.equal(JSON.stringify(updates).includes('问题'), false);
});

test('ordinary turns without turn_status keep every step', () => {
  const result = run([
    message(1, 1, [text('第一段')]),
    message(1, 2, [text('第二段')]),
  ]);
  assert.equal(result.answer, '第一段\n\n第二段');
  assert.equal(result.finalAnswer, '第一段\n\n第二段');
  assert.equal(result.recovered.text, '第一段\n\n第二段');
  assert.equal(result.recoveredFinal.text, '第一段\n\n第二段');
});

test('a tool-only turn with turn_status(done) still has no text answer', () => {
  const result = run([
    message(1, 1, [turnStatusCall('done')]),
    turnStatusEvent(1, 1, 'done'),
    toolResult(1, 1),
  ]);
  assert.equal(result.answer, '');
  assert.equal(result.finalAnswer, '');
  assert.equal(result.recovered.found, false);
  assert.equal(result.recoveredFinal.found, false);
});
