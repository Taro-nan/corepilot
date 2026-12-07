import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectRunnerBaselineBundle } from '../src/runner/baseline-bundle-inspector.js';

test('preload-aware inspection ignores unrelated unresolved symbols but verifies selected files', { skip: process.platform !== 'linux' }, async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-preload-inspection-'));
  try {
    const root = path.join(workspace, 'bundle');
    fs.mkdirSync(root);
    const sources = {
      'provider': '#include <stdio.h>\nint provide(void) { puts("provider"); return 7; }\n',
      'entry': '#include <stdio.h>\nextern int provide(void); int target(void) { puts("entry"); return provide(); }\n',
      'unused': '#include <stdio.h>\nextern void missing_unused(void); void other(void) { puts("unused"); missing_unused(); }\n',
    };
    for (const [name, code] of Object.entries(sources)) {
      const source = path.join(workspace, `${name}.c`);
      fs.writeFileSync(source, code);
      execFileSync('cc', ['-shared', '-fPIC', `-Wl,-soname,lib${name}.so`, '-o', path.join(root, `lib${name}.so`), source]);
    }
    const files = Object.keys(sources).map(name => {
      const filename = path.join(root, `lib${name}.so`), bytes = fs.readFileSync(filename);
      return { path: `lib${name}.so`, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
    const input = { bundle_root: root, entry_path: 'libentry.so', files };
    const old = await inspectRunnerBaselineBundle(input, workspace);
    assert.equal(old.ok, false);
    assert.ok(old.issues.some(issue => issue.includes('missing_unused') || issue.includes('provide')));
    const profile = await inspectRunnerBaselineBundle({ ...input, preload_paths: ['libprovider.so'] }, workspace);
    assert.equal(profile.ok, true, profile.issues.join('\n'));
    assert.deepEqual(profile.preload_paths, ['libprovider.so']);
    assert.equal(profile.load_validation, 'DEFERRED_TO_CONTROLLED_PROCESS');
    await assert.rejects(inspectRunnerBaselineBundle({ ...input, preload_paths: ['../outside.so'] }, workspace));
    await assert.rejects(inspectRunnerBaselineBundle({ ...input, preload_paths: ['libentry.so'] }, workspace));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
