import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isLoadableLinuxSharedLibrary, repairCrlfBuildHelpers, suspiciousMakeArgumentExpansion } from '../src/application/build-command-diagnostics.js';
import { commandBuild, unrelocatedCmakePath } from '../src/config/build-command.js';

test('warns when shell splitting turns a library flag into a make load option', () => {
  const broken = `FLAGS="TARGET=generic \\\n+ EXTRALIB=-fopenmp -lgfortran -lm"\nmake -j32 $FLAGS libs`;
  assert.match(suspiciousMakeArgumentExpansion(broken) ?? '', /splits.*-lgfortran.*load limit/);
  assert.equal(suspiciousMakeArgumentExpansion('make -j32 "EXTRALIB=-fopenmp -lgfortran -lm" libs'), null);
  assert.equal(suspiciousMakeArgumentExpansion('flags=("EXTRALIB=-fopenmp -lgfortran -lm")\nmake -j32 "${flags[@]}" libs'), null);
  assert.equal(suspiciousMakeArgumentExpansion('FLAGS="-j32 -l4"\nmake $FLAGS libs'), null);
});

test('a precision test distinguishes shared objects from static archives', () => {
  assert.equal(isLoadableLinuxSharedLibrary('build/libexample.so'), true);
  assert.equal(isLoadableLinuxSharedLibrary('build/libexample.so.2.1'), true);
  assert.equal(isLoadableLinuxSharedLibrary('build/libexample.a'), false);
});

test('relative and already isolated CMake plans validate the actual tree and declared artifact', () => {
  const check = (command: string, artifact = '.corepilot-build/lib/libexample.so') => unrelocatedCmakePath(
    commandBuild(command, { executable: '', args: [], environment: {}, cwd: '.', timeout_ms: 1000 }), artifact);
  for (const dir of ['.corepilot-build', '"$COREPILOT_BUILD_ROOT"']) {
    const build = `rm -rf .corepilot-build && cmake -S . -B ${dir} -G Ninja && cmake --build ${dir} --target example`;
    assert.equal(check(build + ' && ls -l .corepilot-build/lib'), '.corepilot-build/lib');
    assert.equal(check(build + '\nif [ -f .corepilot-build/lib/libexample.so ]; then echo built; fi'), '.corepilot-build/lib/libexample.so');
  }
  const explicit = 'cmake -S "$COREPILOT_SOURCE_ROOT" -B "$COREPILOT_BUILD_ROOT" && cmake --build "$COREPILOT_BUILD_ROOT"';
  assert.equal(check(explicit), '.corepilot-build/lib/libexample.so');
  assert.equal(check(explicit + '\ncp "$COREPILOT_BUILD_ROOT/lib/libexample.so" libexample.so', 'libexample.so'), undefined);
  assert.equal(check('cmake -S . -B .corepilot-build && cmake --build .corepilot-build && ls "$COREPILOT_BUILD_ROOT/lib"'), undefined);
});

test('CRLF repair checks the staged shebang and changes only the diagnosed helper', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-crlf-'));
  try {
    const shell = '#!/bin/sh\r\necho built\r\n';
    const broken = '/bin/sh: ./c_check：/bin/sh^M：解释器错误';
    const plan = repairCrlfBuildHelpers('sh ./c_check', broken)!;
    for (const name of ['c_check', 'other']) fs.writeFileSync(path.join(directory, name), shell);
    const bash = process.platform === 'win32'
      ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
    assert.equal(execFileSync(bash, ['-e', '-o', 'pipefail', '-c', plan], { cwd: directory, encoding: 'utf8' }).trim(), 'built');
    assert.equal(fs.readFileSync(path.join(directory, 'c_check'), 'utf8'), shell.replaceAll('\r', ''));
    assert.equal(fs.readFileSync(path.join(directory, 'other'), 'utf8'), shell);
    assert.equal(repairCrlfBuildHelpers(plan, broken), undefined);
    for (const file of ['/etc/tool', './../tool', './dir/../../tool', './x;touch-bad', './$(id)']) {
      assert.equal(repairCrlfBuildHelpers('make', `/bin/sh: ${file}: /bin/sh^M: bad interpreter`), undefined);
    }
    assert.equal(repairCrlfBuildHelpers('make', '/bin/sh: ./c_check: Permission denied'), undefined);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
