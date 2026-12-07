import React from 'react';
import { createRoot } from 'react-dom/client';
import { TestingAssetUpload } from '../src/testing/TestingAssetUpload';
import { api } from '../src/api';
import type { TestingAsset } from '../../src/contracts/testing';

const calls: unknown[] = [];
Object.assign(window, { preloadCalls: calls });
api.testing.createAsset = async () => ({ asset: { asset_id: 'fixture' } as TestingAsset });
api.testing.uploadAssetFile = async (_id, file) => { calls.push(['upload', file]); return { file: { path: file, sha256: '', bytes: 1 } }; };
api.testing.finalizeAsset = async (id, entry, preloads) => { calls.push(['finalize', id, entry, preloads]); return { asset: {} as TestingAsset }; };
createRoot(document.getElementById('root')!).render(<TestingAssetUpload close={() => {}} added={() => {}} initialCategory="test" />);
