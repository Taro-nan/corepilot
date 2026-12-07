import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { startWebFixture } from './web-fixture.js';
import { controlRoute } from '../src/client/control-identity-route.js';
import { CONTROL_GUARD_HEADER } from '../src/contracts/control-identity.js';

test('prewarm public route requires identity and deduplicates in-flight requests without uploading to an older Runner', async () => {
  const f = await startWebFixture();
  let release!: () => void, began!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { began = resolve; });
  let probes = 0, uploads = 0, verifications = 0, failProbe = false;
  const runner = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (failProbe) { probes++; res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'UNAVAILABLE' } })); return; }
      probes++; began(); void gate.then(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({
        runner_id: 'old-fixture', protocol_version: 1, status: 'READY', resource_enforcement: 'REQUIRED',
        store_instance_id: '11111111-1111-4111-8111-111111111111',
        capabilities: { controlled_validation: 1, store_identity_guard: 1, source_archive_upload: 1, precision_library_staging_v1: 1 } })); }); return;
    }
    if (req.url?.endsWith('/machine')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ hostname: 'fixture', architecture: 'x64', cpu_count: 1, machine_identity_sha256: 'a'.repeat(64) })); return; }
    uploads++; res.writeHead(500); res.end();
  });
  await new Promise<void>(resolve => runner.listen(0, '127.0.0.1', resolve));
  try {
    const address = runner.address(); assert.ok(address && typeof address !== 'string');
    const machine = f.projects.machines.save({ name: 'scratch', runner: { mode: 'rpc', endpoint: `http://127.0.0.1:${address.port}`, token: 'scratch',
      request_timeout_ms: 5000, poll_interval_ms: 250 }, target: { ssh_alias: 'unused', workspace_root: '/tmp/scratch' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8')); config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'scratch', repository_root: f.repo, config_path: f.configPath });
    const asset = f.testing.assets.create({ name: 'scratch' });
    await f.testing.assets.upload(asset.asset_id, 'entry.so', (async function* () { yield Buffer.from('scratch'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'entry.so' });
    const verify = f.testing.assets.verify.bind(f.testing.assets);
    f.testing.assets.verify = async id => { verifications++; return verify(id); };
    const identity = f.controlIdentity.current(), guarded = controlRoute(identity, '/precision-agent/library-prewarm');
    const body = JSON.stringify({ project_id: project.project_id, machine_id: machine.machine_id, asset_ids: [asset.asset_id] });
    const headers = { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', [CONTROL_GUARD_HEADER]: '1' };
    const post = (url: string, selectedHeaders: Record<string, string>) => fetch(f.url + url, { method: 'POST', headers: selectedHeaders, body });
    assert.equal((await post('/v1/precision-agent/library-prewarm', { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' })).status, 409);
    assert.equal((await post(guarded, { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' })).status, 409);
    assert.equal((await post(guarded, { 'content-type': 'application/json', [CONTROL_GUARD_HEADER]: '1' })).status, 401);
    const wrong = controlRoute({ ...identity, database_id: '44444444-4444-4444-8444-444444444444' }, '/precision-agent/library-prewarm');
    assert.equal((await post(wrong, headers)).status, 409);
    const responses = await Promise.all([post(guarded, headers), post(guarded, headers)]);
    assert.deepEqual(responses.map(response => response.status), [202, 202]);
    await started; assert.equal(probes, 1);
    release();
    for (let i = 0; i < 100 && (f.precisionAgent as any).libraryPrewarms.size; i++) await delay(20);
    assert.equal((f.precisionAgent as any).libraryPrewarms.size, 0);
    assert.equal(probes, 1); assert.equal(verifications, 0); assert.equal(uploads, 0); assert.equal(f.modelRequests.inference, 0);
    failProbe = true;
    assert.equal((await post(guarded, headers)).status, 202);
    for (let i = 0; i < 100 && (f.precisionAgent as any).libraryPrewarms.size; i++) await delay(20);
    assert.equal((f.precisionAgent as any).libraryPrewarms.size, 0);
    assert.equal(probes, 2); assert.equal(uploads, 0);
  } finally {
    release(); await f.close(); await new Promise<void>(resolve => runner.close(() => resolve()));
  }
});
