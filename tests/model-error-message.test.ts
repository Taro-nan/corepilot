import test from 'node:test';
import assert from 'node:assert/strict';
import { modelErrorMessage } from '../src/model/model-error-message.js';

test('provider balance errors produce an actionable message without forwarding provider details', () => {
  const message = modelErrorMessage('402: {"message":"Insufficient Balance","code":"invalid_request_error"}');
  assert.match(message, /余额不足/); assert.match(message, /原任务和草稿已保留/);
  assert.doesNotMatch(message, /invalid_request_error/);
  assert.equal(modelErrorMessage('connection refused'), 'connection refused');
});
