import assert from 'node:assert/strict';
import test from 'node:test';
import { OPT_PROMPT, OPT_REMAIN, validOptPath } from '../src/config/optrun-config.js';
import { parsePrompt } from '../src/optrun/prompt-parse.js';
import { readPromptProjectLocation, setPromptProjectLocation } from '../src/optrun/prompt-location.js';

test('parses UTF-8 prompt lines, preserves order and counts unique functions', () => {
  const bytes = Buffer.from('\ufeff说明\r\n  ippiFirst_32f_C1R \r\nippiFirst_32f_C1R\r\nippiSecond\r\n# ippiThird\n');
  const result = parsePrompt(OPT_PROMPT, bytes);
  assert.deepEqual(result.functions, ['ippiFirst_32f_C1R', 'ippiSecond']);
  assert.equal(result.count, 2);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.match(result.text, /说明/);
});

test('rejects empty and invalid prompts and protects fixed work paths', () => {
  assert.throws(() => parsePrompt(OPT_PROMPT, Buffer.from('# no symbol')), { code: 'PARSE_EMPTY' });
  assert.throws(() => parsePrompt(OPT_PROMPT, Buffer.from([0xff])), { code: 'INVALID_ARGUMENT' });
  assert.equal(parsePrompt(OPT_REMAIN, Buffer.alloc(0), true).count, 0);
  for (const path of [OPT_PROMPT, OPT_REMAIN]) assert.equal(validOptPath(path), true);
  for (const path of ['/tmp/prompt.txt', OPT_PROMPT.replace('prompt.txt', '../prompt.txt'), OPT_PROMPT + '\n',
    OPT_PROMPT.replace('work/', 'work-old/')]) assert.equal(validOptPath(path), false);
});

test('reads and rewrites the project location line while preserving the prompt format', () => {
  const old = '项目位置: /home/chenmn/phyopt-work/ippi-ft-261124/ippi-ft\r\n机器名: S5000C\r\n函数列表:\r\n  -ippiFirst: 优化\r\n';
  assert.equal(readPromptProjectLocation(old), '/home/chenmn/phyopt-work/ippi-ft-261124/ippi-ft');
  const updated = setPromptProjectLocation(old, '/home/chenmn/phyopt-work/baselib/ippi-ft');
  assert.match(updated, /^项目位置: \/home\/chenmn\/phyopt-work\/baselib\/ippi-ft\r\n/);
  assert.doesNotMatch(updated, /ippi-ft-261124/);
  const added = setPromptProjectLocation('函数列表:\n  -ippiFirst: 优化\n', '/tmp/ippi-ft');
  assert.match(added, /^项目位置: \/tmp\/ippi-ft\n/);
  assert.equal(readPromptProjectLocation(added), '/tmp/ippi-ft');
});

test('reads the bullet format actually emitted by phy_agent and keeps requirement text out of function names', () => {
  const remain = Buffer.from('项目位置: /home/chenmn/phyopt-work/ippi-ft-261124/ippi-ft\r\n机器名: S5000C\r\n编译选项: \r\n函数列表:\r\n  -ippiFirst: 与 ippiUnrelated 保持一致\r\n  -ippiSecond：继续优化\r\n');
  assert.deepEqual(parsePrompt(OPT_REMAIN, remain).functions, ['ippiFirst', 'ippiSecond']);
  const labeled = Buffer.from('函数1: ippiFirst, 优化要求: 说明\n函数2：ippiSecond，优化要求：说明');
  assert.deepEqual(parsePrompt(OPT_PROMPT, labeled).functions, ['ippiFirst', 'ippiSecond']);
});
