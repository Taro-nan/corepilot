import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { FixedDraftExploration } from '../src/agent/fixed-draft-exploration.js';

test('direct and scoped lookups count distinct evidence once per query and revision', () => {
  const exploration = new FixedDraftExploration({ reads: ['read_test_protocol', 'search_test_protocol', 'request_test_context'], submit: 'submit' }, 'editing');
  function observe(name: string, args: Record<string, unknown>, body: string, details: Record<string, unknown> = {}) {
    const message = { content: [{ type: 'toolCall', id: 'call', name, arguments: args }] } as unknown as AssistantMessage;
    const result = { role: 'toolResult', toolCallId: 'call', toolName: name, content: [{ type: 'text', text: body }],
      details, isError: false, timestamp: Date.now() } as ToolResultMessage;
    exploration.observe(message, [result]);
    return exploration.locatedReadNewEvidence;
  }
  const scoped = (tool: string, args: Record<string, unknown>) => ({ missing_fact: 'Inspect a specific fact.', lookup: { tool, ...args } });
  assert.equal(observe('read_test_protocol', { start_line: 1 }, '1: first line', { total_lines: 500, new_lines: 1 }), true);
  assert.equal(observe('request_test_context', scoped('read_test_protocol', { start_line: 1 }), 'This protocol range was already inspected and is retained.', { total_lines: 500, new_lines: 0 }), false);
  assert.equal(observe('read_test_protocol', { start_line: 501 }, 'No matching test protocol lines in this range.', { total_lines: 500 }), false);
  assert.equal(observe('request_test_context', scoped('read_test_protocol', { start_line: 9999 }), 'No matching test protocol lines in this range.', { total_lines: 500 }), false);
  assert.equal(observe('request_test_context', scoped('read_test_protocol', { start_line: 2 }), '2: genuinely new line', { total_lines: 500, new_lines: 1 }), true);
  assert.equal(observe('search_test_protocol', { text: 'missing' }, 'No matching test protocol lines.', { total_lines: 500 }), true);
  assert.equal(observe('request_test_context', scoped('search_test_protocol', { text: 'missing' }), 'No matching test protocol lines.', { total_lines: 500 }), false);
  assert.equal(observe('request_test_context', scoped('search_test_protocol', { text: 'refined' }), 'No matching test protocol lines.', { total_lines: 500 }), true);
});
