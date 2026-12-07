import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readGitSourceLines } from '../src/workspace/git-source-lines.js';

test('reads a numbered range from a multi-megabyte committed blob without loading the full file', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-source-lines-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, encoding: 'utf8' }).trim();
  try {
    git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture');
    const lines = Array.from({ length: 18000 }, (_, index) => `${index + 1} 中文 ${'x'.repeat(150)}`);
    fs.writeFileSync(path.join(repo, 'large.h'), lines.join('\n') + '\n');
    git('add', 'large.h'); git('commit', '-qm', 'fixture');
    const object = `${git('rev-parse', 'HEAD')}:large.h`;
    const excerpt = await readGitSourceLines(repo, object, 12000, { lineCount: 20 });
    assert.deepEqual(excerpt.lines, lines.slice(11999, 12019));
    const last = await readGitSourceLines(repo, object, 17999);
    assert.deepEqual(last.lines, lines.slice(17998));
    assert.equal(last.truncated, false);
    const bounded = await readGitSourceLines(repo, object, 12000, { maxChars: 50 });
    assert.equal(bounded.truncated, true); assert.equal(bounded.lines[0], lines[11999].slice(0, 50));
    await assert.rejects(readGitSourceLines(repo, `${git('rev-parse', 'HEAD')}:missing.h`, 1), /Cannot read selected source/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(readGitSourceLines(repo, object, 1, { signal: controller.signal }));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
