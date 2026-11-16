# 第三阶段研发任务与验收矩阵

依据用户提供的《第二阶段技术评审与第三阶段研发任务及验收标准》，以及 `D:/Projects/phytium/corepilot/docs/engineering/COREPILOT_THIRD_STAGE_TASKBOOK.md`、同目录 `COREPILOT_THIRD_STAGE_GATES_CHECKLIST.md`。这是实施清单，验收依据须指向实际运行的记录；历史结果、代码存在或本地夹具不能代替第三阶段真机验收。状态和每次实施记录见 [执行账本](third-stage-execution.md)。

用户的 G1–G7 与导师原文的 G1–G5 编号含义不同。以下使用用户清单编号；导师门槛另列，必须同时满足。产品仍面向多 CPU，S5000C 是本阶段目标验证机，不据此声称支持所有 ARM。

## 用户确认的近期范围（2026-11-11）

- 新增 Precision Agent MVP：先在 Windows Control/本机 Runner 完成一个真实接口，再由登记 S5000C ARM Runner 汇总同输入的 FT、HMPPI 结果；这是单独的精度用例，不更改优化正式门槛。详见 [接口映射和验证范围](precision-agent-mvp.md)。首个 `ippiConvert_8s64f_C1R` 已完成真实浏览器三库闭环、Agent 分析和报告下载；其余 11 个接口仍待语义核验。

| 精度任务 ID / 关联门槛 | 目标、现状和位置 | 依赖、方案、验收与资源 | 状态和证据 |
| --- | --- | --- | --- |
| PR01 / G1 | 核实 12 个历史接口的三库函数名，限定可比语义；`src/contracts/precision-api.ts` | 阅读真实头文件、驱动及独立参考；其余接口逐项核对参数、边界与 ABI，不能仅按名称开通 | IMPLEMENTED（部分）；[映射记录](precision-agent-mvp.md)，仅转换接口进入首版；11 项语义未完成 |
| PR02 / G1、G6 | Windows 真实 Intel 库、固定输入、独立参考、网页、模型分析与报告；`src/application/precision-*`、`src/http/server.ts`、`web/src/PrecisionLocal.tsx` | PR01；离线参考/异常测试、真实 DLL 和模型浏览器流程；固定驱动身份和保留原结果 | IMPLEMENTED（部分）；`tests/precision-convert.test.ts`、`tests/precision-local-service.test.ts`、`tests/precision-analysis-store.test.ts`、`web/tests/precision-local-real.spec.ts` 及执行账本；新任务绑定控制端身份，尚需完善跨资源和中断恢复 |
| PR03 / G2、G4 | 通过登记 ARM Runner 执行 FT/HMPPI，复用相同输入及独立参考，保留库、依赖、命令和输出身份 | PR02；有身份保护的 Runner、可核对的库/驱动/运行时、上传和原作业对账；模拟只测恢复，验收须真实 ARM | IMPLEMENTED（首个精度任务已真实闭环）；S5000C 新 Runner 身份保护和资源能力已核对，浏览器同一任务执行两库并保存摘要，证据见执行账本；正式性能 Evidence 仍不在本任务范围 |
| PR04 / G4、G5、G6 | 网页选择三库、分别展示三库真实误差、基于三库事实的 Agent 分析与可下载报告 | PR03；跨环境输入摘要一致、刷新恢复、模型失败和结果缺失测试；真实 Windows、ARM 及模型 | IMPLEMENTED（首个接口）；真实浏览器展示 Intel/FT/HMPPI 三库 0 误差，DeepSeek Agent 分析已持久化，报告和截图见 `corepilot-data/precision-browser-evidence-245a0e4e-4a02-4e29-9fa5-106f59a51589/`；其余 11 接口仍未执行 |

- 保留 G1 正确性辨别力、G3 真实统计和多时段 A/A、G4 核心追溯与人工审批、G7 真实浏览器到目标机验收。验收对象及需验证的算法、库由用户指定；未指定前不固定 Dilate3x3 或三算法优先级。
- G2 要求单个 Runner 同时仅执行一个 CorePilot 实验；一台 ARM 机器可有多个独立 Runner，但须机器级协调、避免分配资源相互侵占并排除外部干扰。CPU 分配互斥不保证共享缓存、带宽等无干扰；不能证明隔离时正式测量不得声称有效，必要时使用整机独占。保留基础系统级安全隔离。
- G5 保留任务内多轮搜索、实验反馈、预算和最佳候选保护；跨任务经验复用及效果对照暂缓。G6 先做创建、真实过程及结果、审阅交付、错误和恢复等核心路径，复杂图表、全面移动适配及非核心视觉打磨暂缓。
- 保留 Hardware Profile 核心信息，温度、降频与 PMU 等增强信息后续完善；日常定向测试、阶段完整回归及交付前跨平台 CI 保留。部署说明、用户手册、验收记录和真实录像在流程稳定后完善。
- 独立工程师复现考核必须保留，流程完成后执行；第二种 CPU 微架构验证必须保留、暂缓。人工与 Agent 公平对照暂缓至真实流程跑通；开源许可证及第三方授权审查暂缓至对外发布前，许可证由项目所有者决定。
- 暂缓不等于不适用或已经通过：下面矩阵及验收清单保留原要求与原状态，不得把阶段性范围当作完整第三阶段验收通过。其他尚未逐项确认的工作先说明目的、影响与建议，由用户决定优先级。

## 起点和依赖

- 起始分支 `codex/review-engineering-upgrade`，基准 `82456affa7af48efe5a29b29c3077cfe3f78a8c8`；工作树起始干净，相比本地 `main` 超前 105 个提交。第二阶段记录 `corepilot-review-execution.md` 当前在工作区被删除，待核实；历史验证也不代表当前最终提交的 Linux/Windows CI 证明。
- 真实调用：`web/src/App.tsx` → `src/http/server.ts` → `src/application/`、`src/workflow/` → `src/core/`、SQLite 和 Runner RPC；Agent 使用 Pi 会话，Runner 保存命令和测量。报告、批准及交付分别读取/核对持久事实。实现边界与未完成迁移见 [架构](../architecture/corepilot-system.md)。
- 仓库中 FTBLAS Package 是 DRAFT，SAXPY 资格为待定；SGEMV、Dilate 的旧资格是历史记录，采样分别为 7、5 次，SAXPY 为 3 次，均不能当成新方案的九样本真机验收。当前 Windows/Node 24 本地环境可用；登记的 S5000C 在 2026-11-10 03:20:27 UTC 显示在线、Runner READY / REQUIRED、Linux arm64 和 32 个逻辑 CPU。这只是健康探测；模型、工具链、身份对应、权限与真实测量仍需另行核验。
- 依赖顺序：G1 覆盖和 G2 资源/隔离 → G3 固定计划及采样 → G4 完整证据/复现 → G5 搜索反馈 → G6 真实接口界面 → G7 浏览器真机验收。G1、G2、G3 可按接口并行调查，G6 可并行接线但不能伪造后端能力；跨任务经验与人工对照必须基于真实实验。
- 统计默认 v2/95%/4000/块长 2/至少 9 样本已有代码；原有 gate v3/v4 将 `overall_ci_lower_min` 同时作用于每个负载，因而 overall=1、key=0.98 时关键负载的 0.98 不降低其门槛。导师建议的另一种含义不能直接覆盖冻结 v4；应保留旧重算并在明确新方案身份和审核后版本化。现有 `paired` 固定基线先行，`alternating` 为奇偶轮换，不是随机平衡；样本索引配对不证明时间配对。
- P03 建议将平衡随机顺序作为新的测试方案身份，输入数据种子与顺序种子分别冻结。每两个配对块各执行一次 B→C 与 C→B、块内顺序由固定算法决定；奇数样本只能做到相差一次。Runner 应核对固定顺序与完整清单，命令和样本按可信身份关联，Formal/复验各自保留执行事实；旧证据仍按原口径读取，缺少时序证据显示未知。离线重算只证明数值一致，不单独证明目标机来源或真实配对。

目标 Hardware Profile 使用版本化记录：硬件能力身份描述 CPU 型号、拓扑、缓存和内核提供的能力；Runner 身份描述执行实例；单次环境身份描述核心集合、NUMA、线程、工具链和实际观测。三个身份不得互相替代；能力分别表达来源、检测时刻和 YES/NO/UNKNOWN，异构核心、内核启用状态及 SVE 向量长度需单独确认。现有新增进程辅助向量字段只是第一步，不改写旧机器摘要，也不构成完整 Profile。Agent 读取已绑定实验目标的实际 Profile，并把假设与观测关联；模型推测需标明，不能把未测瓶颈或未知指令集当作事实。

安全隔离应在 Linux 执行边界内落实独立身份或等效沙箱、只读基线与评价器、受限文件系统/网络、CPU 与内存限额及进程树回收；部署必须先验证隔离设施实际可用，无法保证时正式执行失败。现有 `taskset`、`numactl`、路径检查和进程轮询只提供部分资源事实，不是沙箱；多 Runner 与外部作业需要单独协调和观测。实施需要覆盖崩溃、脱离子进程和重启，不能以单一命令成功替代系统级验证。

## 任务矩阵

每行给出：要求与现况/问题、代码、前置依赖、实施及测试、验收和外部资源。状态不是门槛通过结论；未取得证据均不得标 DONE。缩写：UT 定向单元/契约测试；RPC 公开接口及持久化/重启测试；E2E 浏览器及真实 Runner；HW 受控目标机；人 人工审阅或独立工程师。

| ID / Gate | 要求、现况及代码位置 | 依赖；实施与测试；验收与外部资源 | 状态 / 证据 |
|---|---|---|---|
| C01 G1 | API 语义覆盖、边界/stride/ROI/尾部/非对齐和逻辑输入计数；资产在 `evaluators/`，未逐项审查 | 对照实际 API 建覆盖清单、UT 与真实库执行；三算法逐项审阅，人/HW | NOT STARTED |
| C02 G1 | 独立 Oracle、误差及随机种子与性能基线分离；`src/evaluator/validation-test-plan.ts` | C01；参考来源和误差审阅、真假实现测试；人/HW | NOT STARTED |
| C03 G1 | 已知错误实现和结构化检测；`src/evaluator/validation-quality.ts`、`src/runner/experiment-executor.ts` 已有 diagnostic probe，不能证明覆盖 | C01–02；逐缺陷关联输入、禁止崩溃/编译失败计作检测；UT/RPC 和目标机审阅 | IMPLEMENTED；诊断须正常退出且审阅核对命令关联，见执行账本；完整覆盖未验收 |
| C04 G1/G4 | 固定方案、程序摘要、种子、审阅人和历史可追溯；`src/application/validation-review-service.ts` | C01–03；核对冻结与恢复，RPC/重启和审阅；旧数据不可补造 | NOT STARTED |
| C05 G1 | 汇总正确性输出不得忽略重复用例、冲突判定、明确无效结果、畸形测量行或覆盖不足时已有的失败；`src/workspace/validation-runner.ts` | C01；重复及冲突标为 INVALID，畸形命名空间测量使覆盖不完整，保留命令输出；本地真实进程与 Runner 事实重建回归，保留纯退出码的旧兼容语义；正式资产仍需真实 Oracle 审阅 | IMPLEMENTED；`tests/measurement-output-integrity.test.ts`，真机和完整辨别力验收未完成 |
| C06 G1 | 逐用例命令的结构化 FAIL 不能因退出码为 0 被当作通过；冲突、重复和畸形结果不能进入正式完整覆盖；`src/workspace/validation-runner.ts` | C05；覆盖本地实际进程和 Runner 已保存命令重建路径，保留没有结构化输出的旧退出码流程；实际 Oracle、错误实现集合及目标机资格另行验收 | IMPLEMENTED；`tests/measurement-output-integrity.test.ts`，本机回归通过、真机未验收 |
| C07 G1/G4 | 新资格审阅不得仅凭派生的 DETECTED 观察判定检出，须核对相同命令保留的原始 FAIL 与产物信息；`src/evaluator/validation-quality.ts` | C03；检查唯一原始测量与记录一致，并要求 Runner 明确报告未截断；缺失/冲突/截断/未知阻断新资格，历史已批准回执保持不变；本机 Runner 与公开审阅 API 测试 | IMPLEMENTED；`tests/validation-quality.test.ts`、`tests/runner-http.test.ts`；不证明 Runner 来源未篡改、Oracle 独立或目标机资格 |
| R01 G2 | Formal/Revalidation 资源强制 fail-closed；网页预检已有，Runner 默认 DISABLED；`src/runner/experiment-executor.ts` | RPC 上验证拒绝、重复与重启；真实 Linux 资源核验；HW | IMPLEMENTED；新请求、重启排队与复验清单核对已接入；目标机验证和进程隔离待完成 |
| R02 G2 | 所有任务机器级持久 FIFO 与 UNKNOWN 不释放；现有 Runner 内队列，跨实例/外部进程未保证；`src/runner/experiment-executor.ts` | R01；定义机器级互斥与 fencing，竞争、崩溃、恢复测试；HW | NOT STARTED |
| R02a G2 | 修复资源已取得但实验仍为 PENDING 时的重启窗口，保留独占资源直到明确核对；`src/runner/sqlite-runner-store.ts` | R01；重启时转为 UNKNOWN，保留取得时间、原 ID 和后续队列，经人工确认停止后才释放；Runner HTTP 重启/重复重启测试 | IMPLEMENTED；`tests/runner-http.test.ts`；不证明多实例互斥、进程树已退出或真实硬件隔离 |
| R02b G2 | 同一 SQLite 数据库不可被两个新版 Runner 执行器同时占有，避免新实例将活跃任务当作重启遗留；`src/runner/sqlite-runner-store.ts`、`src/runner/experiment-executor.ts` | R02a；SQLite 事务登记所有者，在同一主机及 Linux PID 命名空间确认原进程不存在后才恢复；并发启动、异常退出及无法核验记录测试 | IMPLEMENTED；`tests/runner-http.test.ts`、`tests/runner-owner-worker.ts`；旧 Runner、不同数据库、数据库副本和跨主机情况不构成整机 fencing，未部署真机 |
| R02c G2/G4 | 不明 Runner 所有权需可人工核验、解除和审计，不能要求手工改数据库或自动释放实验；`src/runner-entry.ts`、`src/runner/sqlite-runner-store.ts` | R02b；本地 CLI 查看所有权摘要，维护者显式确认停止并提供身份、依据，事务核对摘要并追加回执；拒绝仍存活的本机所有者；UNKNOWN 实验独立保留 | IMPLEMENTED；`tests/runner-owner-recovery.test.ts`；外地主机停止依赖人工事实，未验证真实部署或完整安全边界 |
| R02d G2 | 不同 Runner 数据库的协作式整机通道；`src/runner/machine-coordinator.ts`、`src/runner/experiment-executor.ts` | R02a–c；配置相同本地协调数据库、身份绑定、未知任务保留通道及人工恢复；RPC/进程竞争/中断测试 | IMPLEMENTED（部分）；S5000C 隔离目录中五轮双进程 Runner RPC 命令无重叠，初次初始化锁竞争已修复，证据见执行账本；终态后释放前中断可由原 Runner 人工确认并审计；不支持独立 CPU 并行、跨 Runner 全局 FIFO、旧或未配置 Runner、外部任务和系统 fencing；未切换正式服务，不作为正式隔离证明 |
| R10 G2 | 不得将启动器 CPU 集合冒充子进程观测；`src/runner/resource-enforcement.ts`、`src/runner/experiment-executor.ts` | R01；缺少真实子进程 CPU 观测的正式实验和复验失败；公开 RPC 回归及目标机验证 | IMPLEMENTED（部分）；`tests/formal-evaluator.test.ts` 本机回归通过；轮询无法证明全线程或外部干扰隔离，短进程可能被保守拒绝，ARM 未验证 |
| R03 G2 | 取消确认进程树已停止，网络未知和重复请求按原 ID 对账；现有进程树终止不完整；`src/workspace/validation-runner.ts` | R02；进程组/隔离与掉线、重复、重启测试；Linux/HW | NOT STARTED |
| R03a G2 | 异步候选身份核验期间的取消与关闭不得覆盖已保存的终态或释放未知资源；`src/runner/experiment-executor.ts` | R02a；核验结束或报错后重新读取持久状态，关闭期间占有资源的 PENDING 转 UNKNOWN；覆盖核验成功、失败与关闭竞态 | IMPLEMENTED；`tests/runner-http.test.ts`；不证明系统级进程树停止、多实例 fencing 或真实机器隔离 |
| R03b G2 | 取消、超时和执行异常后，直接进程终止不能证明其后代已停止；`src/runner/experiment-executor.ts` | R03；保守保留 UNKNOWN 和队列，维护者确认停止后释放；真实父子进程、RPC 和队列测试 | IMPLEMENTED；本机测试覆盖取消/超时后仍存活的脱离子进程；正常退出后的后代、系统级进程树隔离和真机验证仍未完成 |
| R04 G2 | OS 级隔离：低权限、只读基线/评价器、网络、CPU/内存/超时、进程树与清理；当前路径检查不构成沙箱 | R02–03；明确威胁模型、Linux 隔离及逃逸/清理测试；部署权限/HW | NOT STARTED |
| R05 G2/G5 | 版本化 ARM Hardware Profile、HWCAP/HWCAP2、NEON/SVE/SVE2、异构核心、SVE 长度、拓扑/缓存/NUMA/频率/温度与未知；`src/runner/machine-probe.ts` | 实际 OS 能力采集及异构夹具、目标机验证；HW | IMPLEMENTED；已接入进程 HWCAP 能力，其余完整 profile、逐核心与真机验证未完成，见执行账本 |
| R06 G2/G4 | 硬件、Runner 及实验环境三种身份分离，核实历史两次 S5000C 身份；`src/runner/machine-probe.ts` | R05；版本化绑定及变化测试，不回写旧证据；HW/历史记录 | NOT STARTED |
| R07 G2/G4 | 编译器版本、target triple、实际编译/链接参数、OpenMP/LTO/PGO、二进制摘要；`src/runner/toolchain-probe.ts` | 构建链路追踪和证据绑定；UT/RPC/真实构建；HW | NOT STARTED |
| R08 G2/G6 | 队列 ID、排队/执行时间、资源与等待原因经 Web/CLI 可见；已有 Runner 队列摘要 | R02；公开 API、CLI 和浏览器状态测试；HW 验收 | NOT STARTED |
| R09 G2/G3 | 执行前后实际参与核心的 governor、频率、负载、内存与可取的温度/降频，不将 CPU0 数据外推；`src/runner/measurement-environment.ts` | R05；按资源计划采集、权限不足保留未知；UT/目标机测试；HW | IMPLEMENTED；声明核心的前后快照已接入，实际执行核心、温度及目标机验证待完成 |
| R09a G2/G3 | 固定资源方案中各声明 CPU 的 Linux 原始运行时间计数快照；`src/runner/measurement-environment.ts` | R09；实验前后随 Runner 事实持久化，不可读、缺失、重复或格式异常标记不完整；UT/RPC 及 HW | IMPLEMENTED；本机解析及公开 Runner HTTP 测试；只包含该核心所有活动的累计计数，不能区分实验和外部活动、证明无干扰或实现机器级协调，目标机未验证 |
| P01 G3 | v2/v4 九样本、4000、95%、块长 2、固定权重及区间版本化；`src/evaluator/performance-statistics.ts` | 策略固定校验、边界和旧版复算；目标方案须固定不可篡改 | IMPLEMENTED；默认值见 `src/contracts/performance-statistics.ts`，正式执行固定策略仍需核验 |
| P02 G3 | 总体与逐负载阈值冲突、FAILED/INCONCLUSIVE/INVALID/退化边界；现有 v4 对全部负载应用 overall 线 | P01；锁定旧版测试并设计新身份，不静默修改已冻结 gate；人审阅 | IMPLEMENTED；新增 v3/v4 边界测试，策略差异仍需后续版本设计 |
| P03 G3 | 随机平衡 A/B 顺序及种子、真实次序、时间、配对身份；`src/evaluator/formal-plan.ts` | P01；版本化计划、Runner 与证据核对；UT/RPC/离线重算及 HW | IMPLEMENTED（部分）：新计划、Runner 清单及新提交能力预检已有本地覆盖；正式证据中的命令与样本时间配对、独立复验和真机验收未完成，详见执行账本 |
| P03a G3/G4 | 新证据的正式命令时间必须存在、单条前后顺序有效且按已固定命令序号不重叠；`src/application/workflow-evidence-measurements.ts` | P03；对公开证据准备和新批准核对时间；缺失、倒序及相邻命令重叠回归；历史已批准记录不回写 | IMPLEMENTED；`tests/workflow-evidence-measurements.test.ts`；仅为记录一致性检查，不证明来源、无时钟跳变或真实 A/B 随机配对 |
| P04 G3 | 同一二进制三时段 A/A、线程/温度/频率/缓存漂移与批次比较；已有 A/A 接口 | R05、P03；固定方案并保存真实原始样本；HW/空闲时段 | NOT STARTED |
| P05 G3 | 样本数、噪声、漂移、块长、多重校正、异常样本及独立两轮模拟检验；`tests/performance-statistics.test.ts` | P01–03；固定随机模拟与边界，报告方法局限；不能替代 HW | NOT STARTED |
| P06 G3/G4 | 原始样本完整，包括无效/重复/不完整和截断；本地 `src/workspace/validation-runner.ts` 存在有界输出与过滤缺口 | 不补造历史；设计持久 spool、事务/崩溃/重算测试 | IMPLEMENTED；新命令记录截断并阻断测量通过，可识别的无效结构化输出不再被忽略；持久完整原始流及旧传输的截断状态仍未知 |
| P07 G3 | 各 workload 记录输入、大小、布局、两端身份、预热/每次调用次数、采样、绑核、NUMA、计时边界与相同条件；不能混入构建/复制 | C01、P03；检查方案/命令/原始记录对应并覆盖非对称和计时边界；人/HW | NOT STARTED |
| E01 G4 | 任务、假设、候选、计划、源码和二进制、Package/Evaluator、机器、编译身份、命令及原始结果归档；`src/application/workflow-approval-service.ts` | R05–07、P03/P06；核验完整性、篡改及缺失；HW | NOT STARTED |
| E02 G4 | Freeze 清单/哈希、不可覆盖、独立离线重算与来源边界；已有证据归档和离线校验 | E01；公开路径、旧版本兼容、篡改测试；独立工程师/HW | IMPLEMENTED；`docs/guides/evidence-verification.md`，完整来源证明待验收 |
| E03 G4 | Qualification/Formal/Revalidation/Freeze/Approval/Delivery 分离，人工授权、交付 commit 与候选一致；`src/application/workflow-delivery-service.ts` | E01–02；RPC/浏览器、重启对账、真实人工；人/HW | NOT STARTED |
| E04 G4 | Clean Reproduction 不调用模型、不改历史；失败和恢复可追溯；`src/application/reproduction-service.ts` | E01–02；离线/无模型和故障注入；独立工程师/HW | NOT STARTED |
| E05 G4/G7 | Runner 可机器核验的执行证明、公开材料脱敏和独立复现；统计重算不证明来源 | E01–04；明确签名信任根及威胁边界、验证篡改；部署权限/独立工程师 | NOT STARTED |
| A01 G5 | 硬件感知调查、瓶颈、假设与每轮预期；`src/workflow/public-agent-workflow.ts` | R05；硬件事实与未知注入 Agent，真实交互与假设证据；模型/HW | NOT STARTED |
| A02 G5 | 候选谱系、失败、预算和最佳有效候选，后续失败或中断不得覆盖；`src/agent/candidate-history-tool.ts` | P01/E01；跨轮与恢复测试；模型/HW | NOT STARTED |
| A03 G5 | 按真实负载反馈调整下一轮、避免重复、预算内停止；已有同任务历史 | A01–02；决策事实与模型集成测试；真实模型/HW | NOT STARTED |
| A04 G5 | 经验记录来源/硬件/负载/反例与跨任务引用、对照；当前同树历史不等于跨任务迁移 | A01–03；隔离任务集时间/重复/无效/收益对照；模型/HW | NOT STARTED |
| A05 G5/G7 | 人工与 Agent 公平对照：相同机器、基线、工具链、测试与预算，保留失败和成本 | A01–04、G7 基础；预注册方案、报告时间/成本/有效候选/复现；人/HW/模型 | NOT STARTED |
| L01 G1/G3/G7 | SGEMV 新评价器身份与 ≥9 样本、资源强制、FTBLAS Package 资格、Formal/复验/交付 | C01–04、R01–07、P01–06、E01–04；不覆盖历史版本；人/HW | NOT STARTED |
| L02 G1/G3/G7 | Dilate3x3 保留 C001/C002，新方案及 19 项正确性、Formal/复验/交付 | 同 L01；真实新实验与证据、人工审阅；人/HW | NOT STARTED |
| L03 G1/G3/G7 | SAXPY 独立 Oracle、负 stride/尾部、≥9 样本、资源与目标资格、统一工作流 | 同 L01；真实资格与实验；人/HW | NOT STARTED |
| W01 G6 | 首页准备状态与下一步、项目/机器选择、四步创建；`web/src/TaskComposer.tsx` | 真实应用接口；浏览器空/错误/恢复/提交；Playwright | NOT STARTED |
| W02 G6 | Agent 实时调查、假设、候选、diff、预算和断线恢复；`web/src/AgentSessionPanel.tsx` | A01–03；API 与浏览器刷新/断线/键盘；Playwright | NOT STARTED |
| W03 G6 | 实际 Hardware Profile、Runner 队列和资源状态，未知显示未知 | R02、R05、R08；真实 API 与浏览器；HW | IMPLEMENTED；执行机器页面可展开进程指令集能力，模拟浏览器测试通过；完整 Profile/队列及真实硬件未验收 |
| W04 G6 | 真实性能、逐负载原始样本、置信区间及 Formal/复验对比 | P01–06、E01；浏览器与后端事实一致；Playwright/HW | NOT STARTED |
| W05 G6 | Evidence 审计、人工批准、交付、异常与恢复；现有 `web/src/Workbench.tsx` 有相关入口 | E01–04；浏览器授权、身份和失败路径；人/HW | NOT STARTED |
| W06 G6 | 桌面/窄屏、键盘/焦点/语义/对比度/减少动画、加载/空/断网/错误及完整 Playwright；以 WCAG 2.2 AA 为目标 | W01–05；覆盖 1920×1080、1440×900、1280×800、1024×768、768×1024、390×844；真实接口与夹具分开记录，截图 | NOT STARTED |
| W07 G6/G7 | G7 要求浏览器登录；`src/http/access.ts` 有共享服务令牌登录，`src/cli.ts` 对非回环监听要求令牌；不能当成多账户授权 | 核查部署信任模型与现有客户端兼容；生产部署、登录/权限不足/退出/断线浏览器测试 | IMPLEMENTED；登录代码存在，本阶段浏览器与部署验收未完成 |
| V01 G7 | 浏览器创建新 Dilate 任务至 Agent、真实 ARM 构建/正确性/Formal/复验/Freeze/人审/独立分支交付，截图录像及 commit | C、R、P、E、A、W；重新核验 Package、Evaluator、Baseline、身份、工具链和模型；真实 S5000C/模型/人/部署权限 | NOT STARTED |
| V02 G7 | 统一流程完成三算法、至少一项新且独立复验的有效优化，失败如实记录 | L01–03、V01；真实原始记录和统计复核；HW/模型/人 | NOT STARTED |
| V03 G4/G7 | 最终 Linux/Windows CI、干净安装、部署/网页手册、独立工程师复核、许可证决策和第三阶段报告 | 全部门槛；精确提交 CI 与独立复现；外部 CI/工程师/许可证所有者 | NOT STARTED |
| V04 G7 | 第二种 ARM 微架构验证作为跨微架构能力声明的前置条件 | V02；同统一流程，独立样本；第二种真实机器 | NOT STARTED |
| V05 G4/G6 | 用户手册、部署、Runner 运维、Evaluator 开发、统计、Evidence/复现、Agent 策略与最终验收报告 | 相应功能实现后更新，逐门槛列代码、测试、真实 ID、条件、原始证据和未验证项；独立工程师复核 | NOT STARTED |

## 两套门槛的对应

| 导师原文门槛 | 覆盖项 | 当前结论 |
|---|---|---|
| 导师 G1 工程质量 | V03 | 未验收；最终提交的 Linux/Windows CI 与独立干净安装未证明 |
| 导师 G2 ARM 平台 | R01–08 | 未验收；资源、硬件及工具链尚不完整 |
| 导师 G3 三算法闭环 | L01–03、V02 | 未验收；历史资格不等于新实验 |
| 导师 G4 性能可信度 | P01–06、E01–04 | 未验收；真实多轮 A/A 与平衡配对缺失 |
| 导师 G5 Agent 价值 | A01–05、V01–02 | 未验收；新结果、经验及人工对照缺真实证据 |

用户 G1–G7 各自以本矩阵及清单全部项目为验收单位；不能用导师门槛映射替代逐项证据。最终验收还需真实录像、截图、原始实验、报告、人工批准、Delivery Commit 及独立复核。许可证须由所有者选择，不能自行更改。

## 材料及冲突记录（2026-11-10）

- `COREPILOT_THIRD_STAGE_TASKBOOK.md`、`COREPILOT_THIRD_STAGE_GATES_CHECKLIST.md` 和 `COREPILOT_THIRD_STAGE_CODEX_MASTER_PROMPT.md` 与此前调查所读取的对应材料 SHA-256 一致；清单使用七门槛，导师评审使用五门槛，编号不可互换，均须满足。
- 已冻结 v3/v4 的逐负载阈值含义与导师对较宽 key 阈值的建议存在差异；保留历史版本，若要修改则使用新的审阅和统计身份。
- `docs/engineering/corepilot-review-execution.md` 在本次调查开始时已处于 Git 删除状态；不将缺失记录推断为当前验收，也不擅自恢复用户工作区的删除。
- 近期开发使用的验证工作树已迁至 `local-workspaces/`；旧日志中的绝对路径为当时记录，不改写其内容。
