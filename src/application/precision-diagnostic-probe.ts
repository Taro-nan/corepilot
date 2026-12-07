import { createHash } from 'node:crypto';
import path from 'node:path';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION, type Experiment } from '../contracts/optimization-domain.js';
import type { ExperimentExecutionPlan } from '../contracts/runner-rpc.js';
import type { TestingTaskRecord } from '../contracts/testing.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import { VERIFY_TESTING_PRELOADS_PYTHON } from './testing-runtime-load.js';

export interface DiagnosticProbeRequest { hypothesis: string; python_code: string }

// Runner receives this platform wrapper as an argument, never interpolated into a shell.
// stdout is diagnostic data and is not a precision or qualification verdict.
export const DIAGNOSTIC_WRAPPER = String.raw`
import hashlib, json, os, shutil, subprocess, sys, tempfile
cfg = json.loads(sys.argv[1])
root = cfg['probe_dir']
os.mkdir(root, 0o700)
def sha(path):
    h=hashlib.sha256()
    with open(path,'rb') as f:
        for block in iter(lambda:f.read(1048576),b''): h.update(block)
    return h.hexdigest()
results=[]
for role in cfg['roles']:
    files=[{'path':role['path'],'sha256':role['sha256']}] + role['dependencies']
    before=[{'path':f['path'],'expected':f['sha256'],'observed':sha(f['path'])} for f in files]
    if any(f['expected'].lower()!=f['observed'] for f in before):
        results.append({'role':role['role'],'status':'ARTIFACT_CHANGED','identities':before}); break
    role_dir=os.path.join(root,role['role'].lower())
    os.mkdir(role_dir,0o700)
    staged=os.path.join(role_dir,os.path.basename(role['path']))
    shutil.copyfile(role['path'],staged)
    if sha(staged)!=role['sha256'].lower(): raise RuntimeError('staged library hash mismatch')
    copied={os.path.basename(staged):role['sha256'].lower()}
    for dep in role['dependencies']:
        source=os.path.realpath(dep['path'])
        if not any(os.path.commonpath([os.path.realpath(d),source])==os.path.realpath(d) for d in role['library_paths']): continue
        name=os.path.basename(dep['path'])
        if name in copied and copied[name]!=dep['sha256'].lower(): raise RuntimeError('conflicting bundled dependency names')
        target=os.path.join(role_dir,name)
        if name not in copied: shutil.copyfile(dep['path'],target)
        if sha(target)!=dep['sha256'].lower(): raise RuntimeError('staged dependency hash mismatch')
        copied[name]=dep['sha256'].lower()
    env={'PATH':'/usr/bin:/bin','HOME':root,'LANG':'C.UTF-8','OMP_NUM_THREADS':'1','OMP_DYNAMIC':'FALSE',
         'OPENBLAS_NUM_THREADS':'1','GOTO_NUM_THREADS':'1','COREPILOT_DIAGNOSTIC_ROLE':role['role'],
         'COREPILOT_DIAGNOSTIC_LIBRARY':staged,'COREPILOT_DIAGNOSTIC_API':role['api'],
         'LD_LIBRARY_PATH':role_dir}
    preloads=[os.path.join(role_dir,os.path.basename(name)) for name in role.get('preload_paths',[])]
    if preloads:
        if any(not os.path.isfile(name) for name in preloads): raise RuntimeError('diagnostic preload is not a staged dependency')
        env['LD_PRELOAD']=':'.join(preloads)
        env['COREPILOT_EXPECTED_PRELOADS']=json.dumps(preloads)
    guard=${JSON.stringify(`import json, os, sys\n${VERIFY_TESTING_PRELOADS_PYTHON}\n_corepilot_verify_preloads()\nexec(compile(sys.argv[1], '<diagnostic>', 'exec'))`)}
    with tempfile.TemporaryFile(dir=root) as out, tempfile.TemporaryFile(dir=root) as err:
        p=subprocess.run([sys.executable,'-c',guard,cfg['code']],cwd=root,env=env,stdout=out,stderr=err)
        def tail(f, limit):
            f.seek(0,2); size=f.tell(); f.seek(0)
            return {'text':f.read(limit).decode('utf-8','replace'),'bytes':size,'truncated':size>limit}
        output, errors=tail(out,6000),tail(err,2000)
    after=[{'path':f['path'],'observed':sha(f['path'])} for f in files]
    changed=sha(staged)!=role['sha256'].lower() or any(a['observed'] != b['observed'] for a,b in zip(before,after))
    results.append({'role':role['role'],'status':'ARTIFACT_CHANGED' if changed else 'FINISHED',
                    'exit_code':p.returncode,'stdout':output,'stderr':errors,
                    'library_sha256':role['sha256'],'dependencies_checked':len(files)-1})
    if changed: break
print(json.dumps({'classification':'DEVELOPMENT_DIAGNOSTIC_ONLY','hypothesis':cfg['hypothesis'],'results':results},allow_nan=False))
`;

export function diagnosticProbePlan(task: TestingTaskRecord, control: ControlIdentity, experimentId: string,
  request: DiagnosticProbeRequest): ExperimentExecutionPlan {
  if (!request || typeof request.hypothesis !== 'string' || !request.hypothesis.trim() || request.hypothesis.length > 1000 ||
      typeof request.python_code !== 'string' || !request.python_code.trim() || request.python_code.length > 20000) throw new Error('诊断假设或 Python 程序无效。');
  if (!/^precision-probe:[0-9a-f-]{36}$/.test(experimentId)) throw new Error('诊断实验标识无效。');
  const roles = (['candidate', 'baseline'] as const).map(role => {
    const subject = task.subjects[role];
    if (!subject?.artifact_sha256 || !/^[a-f0-9]{64}$/i.test(subject.artifact_sha256) || !path.posix.isAbsolute(subject.artifact_path)) throw new Error('原任务缺少可核对的库产物，无法执行诊断。');
    const api = task.input.api_selection?.[role] ?? (role === 'candidate' ? task.plan.test_plan.candidate_api : task.plan.test_plan.baseline_api);
    if (!api) throw new Error('原任务缺少固定接口名称。');
    const preloadPaths = subject.preload_paths ?? [];
    if (preloadPaths.some(item => !subject.dependencies.some(dependency => dependency.path === item))) throw new Error('原任务的预加载库身份不完整。');
    return { role: role.toUpperCase(), path: subject.artifact_path, sha256: subject.artifact_sha256,
      library_paths: subject.library_paths, dependencies: subject.dependencies, preload_paths: preloadPaths, api };
  });
  const runRoot = task.workspace.run_root;
  if (!path.posix.isAbsolute(runRoot)) throw new Error('原任务工作区无效。');
  const now = new Date().toISOString(), probeDir = path.posix.join(runRoot, 'diagnostics', experimentId.slice('precision-probe:'.length));
  // The parent is created by a separate Runner step. The code itself only runs inside the new directory.
  const codeSha = createHash('sha256').update(request.python_code).digest('hex');
  const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: experimentId,
    task_id: task.task_id, candidate_id: `diagnostic:${task.task_id}`, type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN',
    failure_category: null, evaluator: { id: 'precision:diagnostic-probe', digest: codeSha }, baseline: { id: 'diagnostic-only' },
    declared_context: { classification: 'PRECISION_DIAGNOSTIC_ONLY', parent_task_id: task.task_id, control_identity: control,
      runner_store_instance_id: task.machine.runner_store_instance_id, machine_identity_sha256: task.machine.hardware?.machine_identity_sha256,
      code_sha256: codeSha, hypothesis: request.hypothesis, formal_evidence: false },
    observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now };
  return { experiment, steps: [
    { step: 'EVALUATOR_SETUP', command: { executable: 'python3', args: ['-c', 'import os,sys; os.makedirs(sys.argv[1],mode=0o700,exist_ok=True)', path.posix.dirname(probeDir)], cwd: runRoot, environment: {}, timeout_ms: 10000 } },
    { step: 'CORRECTNESS', command: { executable: 'python3', args: ['-c', DIAGNOSTIC_WRAPPER,
      JSON.stringify({ probe_dir: probeDir, code: request.python_code, hypothesis: request.hypothesis, roles })],
      cwd: runRoot, environment: { OMP_NUM_THREADS: '1', OMP_DYNAMIC: 'FALSE', OPENBLAS_NUM_THREADS: '1', GOTO_NUM_THREADS: '1' }, timeout_ms: 90000 } },
  ] };
}
