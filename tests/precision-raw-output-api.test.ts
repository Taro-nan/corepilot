import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrecisionLocalService } from '../src/application/precision-local-service.js';
import { startWebFixture } from './web-fixture.js';

test('precision raw output is exposed only through the bound control identity', async () => {
  const runId = '12345678-1234-4567-8123-123456789abc';
  const fake = { rawOutput: async (receivedRunId: string, library: string, control: { database_id: string; data_root_id: string }) => ({
    run_id: receivedRunId, library, function_name: 'ippiConvert_8s64f_C1R', format: 'little-endian IEEE-754 binary64',
    byte_length: 8, sha256: 'a'.repeat(64), base64: Buffer.from('raw-f64').toString('base64'), control_seen: control,
  }) } as unknown as PrecisionLocalService;
  const fixture = await startWebFixture({ precisionLocal: () => fake });
  try {
    const identity = fixture.controlIdentity.current();
    const path = `/v1/control-identities/${identity.database_id}/${identity.data_root_id}/precision/local/${runId}/raw?library=Intel%20IPPI`;
    const headers = { authorization: `Bearer ${fixture.token}`, 'x-corepilot-control-guard': '1' };
    const response = await fetch(fixture.url + path, { headers });
    assert.equal(response.status, 200);
    const body = await response.json() as { run_id: string; library: string; base64: string };
    assert.equal(body.run_id, runId); assert.equal(body.library, 'Intel IPPI'); assert.equal(body.base64, Buffer.from('raw-f64').toString('base64'));
    const unguarded = await fetch(fixture.url + path, { headers: { authorization: `Bearer ${fixture.token}` } });
    assert.equal(unguarded.status, 409);
  } finally { await fixture.close(); }
});
