import React from 'react';
import { createRoot } from 'react-dom/client';
import { AddProject } from '../src/SourceProject';
import { TestingAssetUpload } from '../src/testing/TestingAssetUpload';
import { api } from '../src/api';
import type { ProjectRecord } from '../../src/contracts/project';

const requests: unknown[] = [];
Object.assign(window, { categoryRequests: requests });
api.inspectRepository = async () => ({ repository_root: '/source', is_git: false, current_branch: null, head_commit: null, branches: [] });
api.addProject = async input => { requests.push(input); return { project: {} as ProjectRecord }; };
api.testing.createAsset = async input => { requests.push(input); throw new Error('旧后台拒绝了类别'); };

const legacy: ProjectRecord = { project_id: 'legacy', name: 'Legacy', repository_root: '/legacy', config_path: '', created_at: '', updated_at: '' };
const existing = { ...legacy, project_id: 'existing', category: '已有项目类别' };
const root = createRoot(document.getElementById('root')!);
function showProject() {
  root.render(<AddProject close={() => {}} added={() => {}} projects={[legacy, existing]} categories={['传入类别', '已有项目类别']} initialCategory="当前类别" />);
}
function showAsset() {
  root.render(<TestingAssetUpload close={() => {}} added={() => {}} categories={['传入类别']} initialCategory="当前类别" />);
}
Object.assign(window, { showProject, showAsset });
showProject();
