// @ts-nocheck — 由 dist 反推恢复，后续补类型
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadOptimizationConfig, resolveOptimizationApiKey, resolveOptimizationProxy } from './config/optimization-config.js';
import { SqliteTaskStore } from './storage/sqlite-task-store.js';
import { OptRunService } from './optrun/service.js';
import { optRunMachines } from './config/optrun-config.js';
import { ControlIdentityGuard } from './storage/control-identity.js';
import { TaskHost } from './core/task-host.js';
import { PrecisionLocalService } from './application/precision-local-service.js';
import { ModelRegistryService } from './model-registry/service.js';
import { SourceLibraryService } from './source-library/service.js';
import { installSourceArchive, readRemoteSourceStatus, SOURCE_UPLOAD_ROOT } from './source-library/remote-upload.js';
import { installAssetArchive, removeRemoteAssetDirectory } from './source-library/remote-asset.js';
import { ASSET_UPLOAD_ROOT } from './contracts/source-library.js';
import { ProjectOverviewService } from './application/project-overview-service.js';
import { MachineService } from './machines/service.js';
import { ExecutionMachineService } from './application/execution-machine-service.js';
import { ExecutionMachineStore } from './storage/execution-machine-store.js';
import { migrateModelCredentials } from './storage/model-credential-migration.js';
import { PrecisionAgentService } from './application/precision-agent-service.js';
import { OptimizationWorkflowService } from './workflow/optimization-workflow-service.js';
import { createHttpServer } from './http/server.js';
import { AuthService } from './auth/service.js';
import { MockRemoteTransport, AsyncSshTransport } from './testpack/remote-transport.js';
import { uploadProjectBaseline, uploadProjectBaselineBundle } from './client/upload-baseline.js';
import { BackendManager, managedStatePath, stopManagedBackend } from './backend/backend-manager.js';
import { probeBackend } from './backend/health.js';
import { MANAGED_BACKEND_TOKEN_ENV } from './backend/managed-control.js';
import { cliServerToken, isLoopback, listenerToken } from './backend/server-token.js';
import { LibraryPackageLoader } from './library-package/loader.js';
import { onboardLibraryRepository } from './onboarding/onboarding-agent.js';
import { createPiModel, createPiModels } from './model/pi-provider.js';
import { createPiRuntimeStream } from './agent/pi-agent-runtime.js';
import { createModelTransport } from './model/model-transport.js';
import { executeWorkflowCommand } from './client/workflow-commands.js';
import { checkOptimization } from './workflow/check-optimization.js';
import { ProjectService } from './application/project-service.js';
import { TestingService } from './application/testing-service.js';
/** 参数与部署前置条件校验失败时的统一出口：把原因打印到 stderr 并给出非零退出码。 */
function fail(message) {
    console.error(`phyopt: ${message}`);
    return 1;
}
export async function serve(args) {
    let parsed;
    try {
        parsed = parseArgs({ args, options: { db: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' }, web: { type: 'boolean' }, 'data-dir': { type: 'string' }, 'initialize-control-data': { type: 'boolean' }, transport: { type: 'string' }, 'ssh-alias': { type: 'string' }, 'ssh-host': { type: 'string' }, 'ssh-username': { type: 'string' }, 'ssh-port': { type: 'string' }, 'ssh-identity-file': { type: 'string' } }, allowPositionals: false, strict: true });
    }
    catch (error) {
        return fail(error.message);
    }
    const hostName = typeof parsed.values.host === 'string' ? parsed.values.host : '127.0.0.1';
    const port = typeof parsed.values.port === 'string' ? Number(parsed.values.port) : 4317;
    if (!Number.isInteger(port) || port < 0 || port > 65535)
        return fail('port 必须是 0..65535 的整数');
    const web = parsed.values.web === true;
    const dataDir = path.resolve(typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : web ? path.join(os.homedir(), '.phyopt') : '.phyopt');
    process.env.PHYOPT_CATALOG_DIR ??= path.join(dataDir, 'catalog');
    const dbPath = path.resolve(typeof parsed.values.db === 'string' ? parsed.values.db : path.join(dataDir, 'workflow.sqlite'));
    if (!isLoopback(hostName) && !process.env.PHYOPT_SERVER_TOKEN)
        return fail('非回环地址监听需要设置供 CLI 使用的 PHYOPT_SERVER_TOKEN。');
    const webRoot = fileURLToPath(new URL('../web/dist', import.meta.url));
    if (web && !fs.existsSync(path.join(webRoot, 'index.html')))
        return fail('网页资源不存在，请先运行 npm run build');
    const transportKind = parsed.values.transport === 'mock' ? 'mock' : 'ssh';
    const configuredAlias = typeof parsed.values['ssh-alias'] === 'string' ? parsed.values['ssh-alias'] : null;
    const configuredHost = typeof parsed.values['ssh-host'] === 'string' ? parsed.values['ssh-host'] : null;
    const configuredUsername = typeof parsed.values['ssh-username'] === 'string' ? parsed.values['ssh-username'] : null;
    const configuredPort = typeof parsed.values['ssh-port'] === 'string' ? Number(parsed.values['ssh-port']) : 22;
    const configuredIdentityFile = typeof parsed.values['ssh-identity-file'] === 'string' ? parsed.values['ssh-identity-file'] : null;
    if (!Number.isInteger(configuredPort) || configuredPort < 1 || configuredPort > 65535)
        return fail('ssh-port 必须是 1..65535 的整数');
    if (configuredAlias && (configuredHost || configuredUsername))
        return fail('ssh-alias 不能与直接 SSH 地址/用户名同时使用');
    if (configuredAlias && configuredIdentityFile)
        return fail('ssh-alias 不能与 ssh-identity-file 同时使用');
    if ((configuredHost && !configuredUsername) || (!configuredHost && configuredUsername))
        return fail('直接 SSH 连接必须同时提供 ssh-host 和 ssh-username');
    if (configuredIdentityFile && !configuredHost)
        return fail('ssh-identity-file 只能用于直接 SSH 连接');
    const configuredTarget = configuredAlias
        ? configuredAlias
        : configuredHost && configuredUsername
            ? { host: configuredHost, username: configuredUsername, port: configuredPort, ...(configuredIdentityFile ? { identity_file: configuredIdentityFile } : {}), workspace_root: '/tmp/phyopt' }
            : 'localhost';
    const store = new SqliteTaskStore(dbPath);
    let auth;
    let accessToken;
    try {
        store.init();
        accessToken = listenerToken();
        auth = await AuthService.open(store, dataDir, process.env.PHYOPT_SECRET_KEY);
    }
    catch (error) {
        store.close();
        throw error;
    }
    const controlIdentity = ControlIdentityGuard.initialize(store, dataDir, { initializeNewDataDir: parsed.values['initialize-control-data'] === true });
    try {
        controlIdentity.current();
    }
    catch {
        console.warn('控制端身份暂不可核对；新版优化任务创建与恢复已暂停，请按部署指南检查数据库和数据目录标识。');
    }
    const host = new TaskHost(store);
    await host.start();
    const transport = (target) => transportKind === 'mock' ? new MockRemoteTransport() : new AsyncSshTransport(target ?? configuredTarget);
    const service = new OptimizationWorkflowService({ store, host, worktreeRoot: path.join(dataDir, 'worktrees'), transportFactory: () => transport(), publicValidationTransportFactory: (target) => transport(target), publicExecution: true });
    let shuttingDown = false;
    let server;
    const shutdown = () => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        precisionAgent.stopBackground();
        optRuns.stopMonitoring();
        // Release the durable host lease before the port becomes available to a
        // replacement. Open browser event streams must not keep shutdown pending.
        void service.stop().finally(async () => {
            try {
                await host.stop();
            }
            finally {
                server.close();
                server.closeAllConnections();
            }
        });
    };
    const token = process.env[MANAGED_BACKEND_TOKEN_ENV];
    const projects = new ProjectService(store, dataDir);
    const testing = new TestingService({ dataDir, projects, catalog: projects.packageLoader, machines: projects.machines });
    const precisionAgent = new PrecisionAgentService(dataDir, projects, testing);
    const migrated = migrateModelCredentials(store, 'chenmengnan3206@phytium.com.cn');
    if (migrated)
        console.log(`已迁移 ${migrated} 条模型密钥到数据库。`);
    const models = new ModelRegistryService(store.modelCredentials);
    const machineStore = new ExecutionMachineStore(store.db);
  machineStore.init();
  const machineService = new MachineService(machineStore);
  const executionMachines = new ExecutionMachineService(store, machineStore);
  const projectOverview = new ProjectOverviewService(projects, store.optRuns, machineStore, store.projectSources);
  const sourceLibrary = new SourceLibraryService(store.projectSources, store.libraryAssets, {
        source: process.env.PHYOPT_SOURCE_ROOT?.trim() || path.join(dataDir, 'source-code'),
        asset: process.env.PHYOPT_ASSET_ROOT?.trim() || path.join(dataDir, 'binary-package'),
    }, assetId => {
        const root = path.join(dataDir, 'precision-agent');
        if (!fs.existsSync(root))
            return 0;
        let hits = 0;
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                    continue;
                }
                if (!entry.isFile() || !full.endsWith('.json'))
                    continue;
                try {
                    if (fs.readFileSync(full, 'utf8').includes(assetId))
                        hits += 1;
                }
                catch { /* 读不到就跳过 */ }
            }
        };
        walk(root);
        return hits;
    }, {
        root: SOURCE_UPLOAD_ROOT,
        machineName: id => {
            try { return machineService.get(id).name; }
            catch { return null; }
        },
        uploadTarget: id => {
            try {
                const resolved = executionMachines.resolve(id);
                return { name: resolved.identity.name, target: resolved.target };
            }
            catch { return null; }
        },
        install: installSourceArchive,
        inspect: async (machineId, repositoryRoot) => {
            const machine = machineService.get(machineId);
            if (machine.kind !== 'SSH' || !machine.host || !machine.username)
                throw new Error('该源码仓库所在机器没有可用的 SSH 连接。');
            return readRemoteSourceStatus({ host: machine.host, port: machine.port ?? 22, username: machine.username,
                ...(machine.identity_file ? { identity_file: machine.identity_file } : {}), workspace_root: machine.workspace_root }, repositoryRoot);
        },
        assetRoot: ASSET_UPLOAD_ROOT,
        installAsset: installAssetArchive,
        removeAsset: removeRemoteAssetDirectory,
    });
    const summary = (credential) => ({ id: credential.id, name: 'openai/' + credential.model_id,
        baseUrl: credential.endpoint, model_id: credential.model_id, apiKey: credential.api_key });
    const optRuns = new OptRunService(store.optRuns, () => optRunMachines(executionMachines.registered()), id => !!store.getProject(id), undefined, () => host.assertExecutionOwnership(), userId => models.list(userId).map(summary), (userId, id) => summary(models.resolve(userId, id)), id => store.projectSources.byId(id)?.repository_root ?? null, machineId => store.projectSources.list().filter(source => !machineId || source.machine_id === machineId).map(({ source_id, name, repository_root }) => ({ source_id, name, repository_root })));
    let precision;
    server = createHttpServer(host, { host: hostName, port, workflowService: service, projectService: projects, testingService: testing,
        precisionAgent, optRuns, models, sourceLibrary, projectOverview, machineService, dataDir, precisionLocal: () => precision ??= new PrecisionLocalService(dataDir, projects.machines), controlIdentity,
        auth, accessToken, onMachinesChanged: () => optRuns.invalidateServers(), ...(web ? { webRoot } : {}), ...(token ? { managedShutdown: { token, requestShutdown: shutdown } } : {}) });
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    console.log(`phyopt server listening on http://${hostName}:${port}`);
    if (web)
        console.log(`Phyopt 网页与 CLI 共用此 API；数据目录：${dataDir}`);
    await new Promise((resolve) => server.once('close', resolve));
    if (precision)
        await precision.close();
    await host.stop();
    return 0;
}
//# sourceMappingURL=server-bootstrap.js.map
//# sourceMappingURL=server-bootstrap.js.map
