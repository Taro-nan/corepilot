import path from 'node:path';
import type { ExecutionMachineRecord } from '../contracts/execution-machine.js';

export const OPT_ROOT = '/home/chenmn/phyopt-work';
export const OPT_PROMPT = OPT_ROOT + '/prompt.txt';
/** 新的函数清单目录：prompt/<源码仓库目录>/<YYYY-MM-DD>/prompt.txt。 */
export const OPT_PROMPT_ROOT = OPT_ROOT + '/prompt';
export const OPT_REPOSITORY = OPT_ROOT + '/ippi-ft-261124/ippi-ft';
export const OPT_REMAIN = OPT_REPOSITORY + '/phy_tests/prompt_remain.txt';
export const OPT_ACTIVATE = OPT_ROOT + '/phyopt/bin/activate';

type OptMachine = Pick<ExecutionMachineRecord, 'machine_id' | 'name' | 'target' | 'enabled' | 'revision'>;

/** Optional SSH-only registration for installations where phy_agent and Runner use separate hosts. */
export function optRunMachines(registered: OptMachine[]): OptMachine[] {
  const target = /^([a-zA-Z_][\w.-]*)@([a-zA-Z0-9][a-zA-Z0-9.-]*):(\d+)$/.exec(process.env.PHYOPT_OPTRUN_TARGET ?? '');
  if (!target) return registered;
  const [, username, host, portText] = target;
  const port = Number(portText);
  if (port < 1 || port > 65535) return registered;
  const id = 'optrun-ssh:' + username + '@' + host + ':' + port;
  return [{ machine_id: id, name: 'phy_agent · ' + host, enabled: true, revision: 1,
    target: { host, username, port, workspace_root: OPT_ROOT } }, ...registered];
}

export function validOptPath(value: string): boolean {
  return value.startsWith(OPT_ROOT + '/') && !/[\x00-\x1f\x7f]/.test(value)
    && !value.split('/').includes('..') && path.posix.normalize(value) === value
    && /^prompt[^/]*\.txt$/.test(path.posix.basename(value));
}
