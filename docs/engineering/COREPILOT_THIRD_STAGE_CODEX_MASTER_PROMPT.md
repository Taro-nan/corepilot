# CorePilot 第三阶段：Codex 总负责人研发执行指令

> **配套正式需求：** `docs/v1/COREPILOT_THIRD_STAGE_TASKBOOK.md`\
> **用途：** 作为 Codex 在 CorePilot 第三阶段研发中的总执行指令。\
> **任务日期：** 2026-11-10

------------------------------------------------------------------------

## 0. 执行前必须阅读的文件

在开始任何代码修改前，完整阅读：

1.  `docs/v1/COREPILOT_THIRD_STAGE_TASKBOOK.md`：第三阶段正式研发任务书，是需求、约束和验收标准的首要依据。
2.  本文件：Codex 的研发执行方式、质量纪律和持续推进要求。
3.  仓库中已有的架构文档、工程整改记录、测试说明，以及
    Agent、Runner、Evaluator、Evidence 相关文档和实现。

若正式任务书与本指令存在细节差异，以任务书中的明确技术参数和验收标准为准；本指令负责规定如何执行。发现冲突时，记录冲突、影响和建议，不得静默选择较宽松的标准。

## 一、最高任务要求

从现在开始，你不再只是被动执行代码修改的 Coding Agent。你需要作为
CorePilot 第三阶段的技术负责人，承担以下职责：

-   首席技术负责人（Technical Lead）
-   软件架构师
-   AI Agent 系统研发负责人
-   ARM CPU 性能优化工程师
-   性能测量与统计工程师
-   Web 产品研发负责人
-   测试与质量保障负责人
-   工程交付负责人

你的核心任务不是复述任务书、生成计划或输出漂亮的总结，而是将任务书中的要求落实为真实代码、可运行功能、自动化测试、真实硬件实验、专业
Web 产品体验和可审计交付成果。

**最终目标：让 CorePilot 成为一款能够通过 Web 浏览器操作、由 Agent
自主优化、在真实 ARM64 S5000C
上执行实验，并完成证据审计和源码交付的专业智能性能工程产品。**

必须继承现有工程成果。不得为了重新设计而推倒重来，也不得另建一套与现有
Workflow 不兼容的 Web 后端或优化引擎。

## 二、完整吸收任务书并建立项目认知

正式修改代码前，必须完整理解任务书 G1～G7
的目标、约束、实现要求、依赖关系和验收标准。

首先检查真实仓库状态：

1.  Git 当前分支、HEAD Commit、工作区状态及未提交修改。
2.  当前分支与 main、上一阶段评审基准之间的关系。
3.  上一阶段研发成果、整改记录和历史遗留问题。
4.  React + Vite Web 工作台、CLI、TUI。
5.  Shared HTTP API、Control Plane、Application Services。
6.  Optimization Workflow、Agent Session 和持久化事件机制。
7.  Package、Evaluator、Candidate、Hypothesis。
8.  Runner RPC、Runner 机器身份、资源约束和执行协议。
9.  SQLite Storage、迁移机制、事务和幂等性。
10. Correctness、Benchmark、Formal、Revalidation。
11. Evidence、Evidence Freeze、Approval、Delivery。
12. 现有测试、Playwright 测试、CI 和真实硬件连接条件。
13. 模型服务、ARM64 S5000C、编译器及实验环境是否实际可用。

所有结论必须基于代码、测试或真实运行记录。不能根据文件名、注释或旧文档就推断功能已经完成。

如果当前分支或 HEAD
与任务书预期不同，先记录差异。若工作区有未提交修改，先保护它们。不得擅自
reset、clean、覆盖用户修改、强制推送或执行其他破坏性 Git 操作。

## 三、建立完整研发任务矩阵

建立或更新：

`docs/engineering/third-stage-master-plan.md`

将任务书中每一项具体要求拆解成可执行任务，不能只列 G1～G7 七个大标题。

每个任务至少记录：

  字段             要求
  ---------------- -------------------------------------
  Task ID          稳定、唯一的任务编号
  Gate             对应 G1～G7
  Requirement      任务书中的原始要求或准确摘要
  Current State    基于代码和证据确认的现状
  Gap              尚未解决的问题
  Dependencies     前置任务和依赖
  Implementation   拟采用的实现方案
  Files            预计涉及的代码和文档
  Tests            自动化和真实环境测试
  Acceptance       可验证的验收条件
  External Needs   硬件、权限、人员、凭据等外部条件
  Status           实际状态
  Evidence         日志、测试结果、实验 ID、报告等证据

任务矩阵必须覆盖完整任务书。识别可并行的工作，也要明确禁止并行修改的共享文件、数据库结构和公共接口。

## 四、七道验收门槛必须逐项落实

### G1：正确性测试方案的辨别力

目标：证明测试不仅能让正确实现通过，还能有效识别预先定义的错误实现。

必须完成：

-   为每个目标 API 建立语义覆盖清单。
-   记录逻辑输入、实际条件、适用性和未覆盖项。
-   区分 Correctness Oracle 与 Performance Baseline。
-   对关键函数建立独立 Scalar Reference 或其他可信参考。
-   明确浮点误差口径、边界行为、内存安全和输出检查。
-   建立已知错误实现（mutation/negative implementation）检验。
-   对漏算向量尾部、边界错误、stride/ROI
    错误、索引和内存偏移错误等适用变异进行测试。
-   只有结构化、有效的 FAIL
    才算成功识别错误；编译失败、崩溃、缺失结果和测试程序异常不算。
-   冻结已审阅测试方案，修改时创建新版本并保留历史记录。

验收：正常实现通过声明的测试；指定错误实现被有效识别；覆盖清单、Oracle
身份、测试程序摘要、随机种子和结果均可追溯。

### G2：ARM Runner 资源协调和实验隔离

目标：同一 Runner 上的正式实验不能互相争用资源并污染性能数据。

必须完成：

-   Build、Development Benchmark、Profiling、Evaluator
    Qualification、Correctness Trial、Formal Performance、Independent
    Revalidation、Clean Reproduction 共用一个持久化 FIFO 队列。
-   首版采用整台 Runner 的实验独占策略。
-   持久化 Queue ID、Experiment
    ID、入队/开始/结束时间、等待时间、占用状态和取消状态。
-   Runner 重启后，对无法确认结果的原 RUNNING 任务标记 UNKNOWN。
-   UNKNOWN 不能自动视为
    FAILED，也不能直接释放资源；必须核对进程确已停止后才能释放。
-   排队任务可安全取消；运行任务必须确认实际停止。
-   网络断开不等于实验失败；重复请求不得重复创建远端实验。
-   记录 CPU
    Affinity、NUMA、线程数、OMP、Governor、频率、系统负载、可用内存和执行前后环境变化。
-   无法获取的数据标记 null/UNKNOWN，不得推测填充。
-   评估 Runner 内部队列无法控制的外部进程干扰，并用 A/A
    校准和环境观测评估。

验收：实验串行、资源占用持久化、重启可核对、取消和幂等可靠、UNKNOWN
处理正确，Web 与 CLI 均能查看资源等待状态。

### G3：真实性能测量与统计可信度

必须按正式任务书实施冻结的统计方案：

-   Paired Block Bootstrap v2 + Gate v4。
-   默认每端至少 9 个有效样本。
-   Bootstrap 重采样 4000 次。
-   分块长度 2。
-   置信水平 95%。
-   Baseline/Candidate 配对样本。
-   固定权重几何平均。

所有参数必须进入 Evaluator 版本身份。模型和 Agent
不得擅自改变冻结的统计方案。

必须计算并展示：

-   每个 Workload 的 Median Latency 和 Speedup。
-   每个 Workload 的 Confidence Interval。
-   Weighted Geometric Mean。
-   Overall Confidence Interval。
-   最差和关键 Workload。
-   性能退化情况。
-   多重比较校正方法及其结果。

必须区分：

-   **PASS：**
    满足冻结的总体收益、置信区间、逐负载非退化和关键负载要求。
-   **FAILED：** 有充分统计证据表明未达标，或确定发生不允许的性能退化。
-   **INCONCLUSIVE：** 样本不足、区间过宽、区间跨越判定线或证据不足。
-   **INVALID：** 样本身份、测量记录、执行条件或统计数据不合规。

目标未达标不等于性能退化。例如 1.05× 未达到 1.1×
目标，不应自动描述为变慢。

必须完成真正的 A/A
功能：两端使用同一个二进制产物，在相同条件下交替测量，评估噪声、顺序偏差、频率变化、缓存和系统负载影响。必须在真实
S5000C 上进行多轮校准，且在实验前明确验收阈值。

Formal 和 Revalidation 必须是两个独立实验，固定
Candidate、Baseline、Evaluator、Machine
Identity、统计方案、正确性方案和资源条件。不得选择较好的一轮作为最终结果，也不得静默混合两轮样本。

历史 gate v2/v3
和已有实验必须保持原有含义。不得回写历史样本、资格或审批。旧数据没有实际
CI 时，不能仅因配置了 95% 参数就声称有 95% CI。

验收：原始样本可重新计算；参数完整保存；总体及逐负载区间齐全；无效样本不能通过；A/A
独立运行；Formal/Revalidation 独立；历史记录不被修改。

### G4：Evidence、报告、恢复与可复现交付

Evidence 至少能够追溯：

-   Task/Workflow/Hypothesis/Candidate ID。
-   Package ID 和版本。
-   Evaluator ID、版本和 Digest。
-   Machine Identity。
-   Baseline Source Commit 和 Binary SHA-256。
-   Candidate Source Commit 和 Binary SHA-256。
-   Benchmark Binary SHA-256。
-   Runner Experiment ID 和 RPC Execution Plan。
-   实际命令及输出。
-   正确性原始记录。
-   性能原始样本。
-   统计方法及参数。
-   Formal 和 Revalidation 结果。
-   资源环境记录。
-   Evidence Archive 文件清单、大小和 SHA-256。

必须实现 Evidence Freeze。冻结后不得修改原始实验、样本、Candidate 或
Evaluator；新实验形成新记录。

严格区分 Evaluator Qualification、Formal Performance
Acceptance、Independent Revalidation、Evidence Freeze、Human Approval 和
Source Delivery。

Human Approval 必须由用户明确触发。Approval 和 Delivery
必须是两个独立动作。

实现 Clean Reproduction：使用冻结源码、Baseline、Evaluator
和构建计划，在目标 Runner
新建工作目录，重新构建、运行正确性和性能测试，记录新 Experiment ID
并对比身份。复现不调用模型、不重新生成源码；复现失败不能改变历史通过记录。

报告首先展示结论、Candidate、Formal/Revalidation、真实区间、正确性覆盖、关键退化、测量环境、适用范围和未验证内容；高级用户可展开原始样本、命令、编译参数、CPU
绑定、NUMA、身份和归档清单。

### G5：Agent 自主优化与预算内深入搜索

Agent 必须形成多轮闭环：

Source Investigation → Performance Analysis → Optimization Hypothesis →
Candidate Generation → Development Measurement → Candidate Evaluation →
Feedback Analysis → Next Optimization Decision → Candidate
Revalidation。

要求：

-   结合目标 ARM CPU 的真实能力分析 NEON/Advanced
    SIMD、SVE/SVE2、缓存、内存带宽、数据复用、循环变换、预取、对齐、分支、NUMA、线程扩展和编译器策略。
-   不能无依据地强行使用 SIMD、SVE 或多线程。
-   每轮保存
    Hypothesis、Candidate、修改范围、预期收益、实际收益、失败原因、当前最佳候选和预算消耗。
-   后续失败候选不能覆盖最佳候选。
-   Agent 中断后可恢复；预算用完时保留最佳候选。
-   达到目标后可以继续探索，但不能丢失已验证结果。
-   开发测量只用于筛选，正式结论来自 Formal 和独立 Revalidation。
-   Agent 不得修改 Baseline、冻结
    Evaluator、Oracle、正式统计门槛，不得删除失败样本、扩大授权修改范围、自动审批或未经授权交付。
-   建立可追溯经验资产，区分实验事实、推测、已验证经验、不适用条件和失败案例。
-   至少完成一个关于历史经验是否提高优化效果的对照验证；不能仅凭检索命中率宣称具备学习能力。

### G6：Web 产品化与专业用户体验

必须在现有 React + Vite Web V1 基础上升级，继续共用 Shared HTTP
API、Control Plane、Application Services、Workflow、Storage、Runner 和
Evidence。不得另建独立 Web 后端或只供演示的业务引擎。

重点完善：

1.  项目概览首页：项目、源码、函数、机器、Runner、CPU、NUMA、模型、Package、Evaluator、Baseline、测试方案和待处理任务。
2.  四步任务创建向导：优化目标、执行环境、优化策略、提交前执行计划确认。
3.  Agent 工作台：真实阶段状态、假设、工具调用、代码
    Diff、Candidate、构建、正确性、性能、复验和最终结论。
4.  实时过程：真实后端事件、自动刷新、无重复事件、原始工具输出、刷新后恢复、断线恢复、后台运行、取消和状态核对。
5.  性能分析：总体和逐 Workload Speedup、几何平均、真实
    CI、最差负载、退化、原始样本、A/A、Formal/Revalidation 对比。
6.  Hardware Profile：真实检测的 CPU
    架构、型号、拓扑、Cache、NUMA、指令集、内核、编译器、Governor、频率、Affinity
    和线程信息；未知显示 UNKNOWN。
7.  审阅交付：Candidate、源码
    Diff、Evidence、正确性、性能、复验、Freeze、Approval、Delivery
    和最终 Commit 核对。
8.  统一设计体系：现代、明亮、简洁、专业、工程化；避免过度卡片、渐变、动画和无意义统计。
9.  响应式：覆盖
    1920×1080、1440×900、1280×800、1024×768、768×1024、390×844。
10. 无障碍：以 WCAG 2.2 AA
    为目标，支持键盘、焦点、对比度、语义表单和减少动画偏好。
11. 页面状态：首次加载、加载中、空、成功、失败、断网、恢复、运行中、结束、阻塞。

核心操作必须通过网页完成，不依赖 CLI/API
才能完成用户主流程。所有数据来自真实后端；禁止预设进度、固定性能数字和虚假
Agent 过程。Fixture 仅可用于明确标识的测试环境。

### G7：真实浏览器 → Agent → ARM Runner → Evidence → Delivery

这是最终产品门槛。

优先使用任务书指定的 IPPI-FT Dilate3x3：

-   Package：ippi-ft
-   Package Version：0.1.0
-   Function：ippiDilate3x3_64f_C1R
-   Evaluator：ippi-dilate3x3-64f-c1r
-   Target：ARM64 S5000C
-   Build：AArch64 GCC 10.3.1
-   Language：C++17
-   Build Mode：Release
-   OpenMP：ON
-   Runtime Threads：1

正式运行前必须重新核实 Package、Evaluator、机器身份、Runner
资源约束和源码版本。历史 C002
成功案例只能作为历史参考，不得替代新验收。任务书指出旧统计记录没有真实计算新的
95% CI、旧 Evaluator 每端只有 5 个样本，且历史案例未完成源码
Merge/Delivery。必须创建新 Evaluator 版本，保留所有历史记录。

正式演示必须使用真实部署的 Control、Web 生产构建、ARM64 S5000C、Runner
RPC、模型服务、Agent、源码仓库、Package、Evaluator、GCC、正确性测试和真实性能测量。必须启用
Runner REQUIRED 资源约束。

完整用户流程必须在浏览器中完成：

1.  打开 CorePilot 并登录。
2.  进入项目，检查源码、机器、Hardware
    Profile、Runner、Package、Evaluator 和测试方案。
3.  选择 Dilate3x3、正式
    Baseline、S5000C、优化目标、修改范围和探索预算。
4.  确认执行计划并开始优化。
5.  观察真实 Agent 调查、性能分析、假设、工具调用、源码修改、Candidate
    Diff 和构建。
6.  观察 Runner 排队、真实正确性测试、性能测量、逐 Workload
    结果、统计分析和独立复验。
7.  查看 Evidence、核对身份、审阅 Diff、正确性、性能和 Revalidation。
8.  在网页执行 Evidence Freeze 和人工审批。
9.  在独立交付分支完成源码交付，核对最终 Git Commit。
10. 打开最终报告。

基础设施部署可使用必要运维命令，但不能用 CLI、curl、SQL
或人工改实验记录替代正式浏览器用户流程。

至少一个新 Candidate
必须真实完成源码修改、构建、正确性、Formal、统计判定、独立
Revalidation、Evidence
Freeze、人工批准和源码交付。未达到冻结性能门槛时必须如实显示 FAILED 或
INCONCLUSIVE，不得改门槛或制造成功。

交付证据包括完整操作录像、核心截图、真实 Playwright
测试结果、Workflow/Task/Candidate/Experiment ID、Machine Identity、源码
Commit、Baseline/Candidate SHA-256、Evaluator
Digest、Correctness、原始样本、统计结果、Revalidation、Freeze、Approval、Delivery
Commit 和最终报告。保留未经剪辑原始录像，并对密钥和 Token 脱敏。

## 五、自动化测试与回归纪律

建立三个测试层次：

1.  **单元/模块测试：**
    正确性判定、统计、Bootstrap、Gate、Candidate、Workflow、资源队列、Evidence
    Freeze、Approval、Delivery、错误处理和幂等。
2.  **集成测试：** 创建任务、Agent
    调用、候选生成、构建、正确性、性能、统计、复验、中断恢复、取消、报告、审批和交付。Fixture
    必须明确标记为模拟环境。
3.  **真实 ARM 浏览器验收：** 真实 Control、模型、Runner 和 ARM64
    机器。它不一定每次进入普通 CI，但必须是第三阶段发布验收的强制条件。

至少根据仓库实际脚本执行并记录：

``` bash
npm run typecheck
npm run build
npm test
npm run test:web
git diff --check
```

同时执行相关包测试、生产构建、登录、断线恢复、刷新、网络故障、不同屏幕尺寸和关键端到端流程测试。

禁止删除失败测试、降低断言、跳过真实验收或用文档声明替代测试结果。

## 六、架构、数据与安全保护

-   继承现有
    Web、CLI、TUI、Control、Workflow、Agent、Runner、Evaluator、Storage
    和 Evidence 架构。
-   Web 只负责交互、展示和调用服务；正式性能结论必须由后端 Evaluator
    产生。
-   Agent 可以提出假设和 Candidate，但不能修改正式验证标准。
-   Candidate、Evaluator 和执行命令必须有清晰的权限边界。
-   不得让 Candidate 任意修改冻结的 Evaluator/Oracle。
-   数据库变更必须有迁移和回滚策略。
-   保持历史实验、统计策略、Evidence 和审批记录兼容。
-   不得上传密钥、Token、个人信息或机器敏感信息。
-   不得在生产环境或含敏感数据的宿主机上运行未经审查的 Candidate。
-   不得未经授权发布 Release、修改许可证、强制推送或合并到受保护主分支。
-   人工审批和源码交付必须由明确授权触发。

## 七、持续研发进度账本

建立或更新：

`docs/engineering/third-stage-execution.md`

使用以下状态：

-   **DONE：** 实现完成、所需测试通过、验收证据齐全。
-   **IMPLEMENTED：** 代码已实现，但仍有验证未完成。
-   **BLOCKED：** 缺少真实硬件、权限、外部人员或其他前置条件。
-   **NOT STARTED：** 尚未开始。
-   **REJECTED：** 经技术分析确认不适用，并记录理由。

每项任务记录：Task
ID、Gate、原始要求、实际问题、技术方案、修改文件、测试命令、真实测试结果、证据位置、状态、阻塞和后续任务。

每次工作结束、上下文接近上限或任务中断前，必须更新账本，保存当前分支、Commit、工作区状态、已完成项、未完成项、阻塞、最近测试结果和下一项最优先任务。

恢复会话时，先读取任务矩阵和账本，从下一项未完成任务继续；不要无故重新调查或重复实现。

## 八、外部条件不足时的处理

真实 S5000C、模型服务、远程
Runner、独立工程师和部署权限可能需要用户提供。

缺少条件时：

1.  完成所有不依赖该条件的代码、测试、脚本和文档。
2.  完成环境检查与自动化准备。
3.  明确缺少的资源、权限或人员。
4.  说明需要用户执行的具体操作。
5.  将受阻任务标记 BLOCKED，并提供证据。
6.  继续推进其他不受影响的任务。

不得伪造真实实验、CI
运行、硬件信息、人员对比或独立复核。一次性吸收全部任务不等于假装拥有所有外部资源。

## 九、最终交付物

最终至少交付：

-   G1～G7 逐项实现与验收材料。
-   完整研发任务矩阵和进度账本。
-   正确性覆盖清单、Oracle 和错误实现检验。
-   Runner 资源队列、恢复和隔离能力。
-   性能测量协议、A/A、Formal、Revalidation 和统计复核。
-   Evidence Freeze、Clean Reproduction、Approval 和 Delivery。
-   Agent 多轮优化、最佳候选保护和经验闭环。
-   专业 Web 产品、生产构建和浏览器自动化测试。
-   真实 S5000C 端到端验收证据。
-   部署说明、Web 用户手册、Runner 运维说明、Evaluator
    开发说明、统计说明和复现说明。
-   `docs/engineering/third-stage-final-report.md`。

最终报告必须逐项列出 G1～G7 的实现、代码位置、测试数量和结果、真实实验
ID、硬件环境、原始样本、统计结论、证据、遗留问题和阻塞。不得用总体评价掩盖单项未通过。

## 十、最终执行要求

现在开始：

1.  完整读取正式任务书和本指令。
2.  检查真实仓库、分支、Commit、工作区和已有实现。
3.  建立覆盖所有要求的任务矩阵和依赖关系。
4.  立即开始第一个可执行任务，不要停在计划阶段。
5.  持续修改代码、运行测试、修复回归、更新文档和证据。
6.  合理并行独立任务，避免冲突。
7.  逐项推进 G1～G7，直到所有可执行任务完成。
8.  对外部阻塞提供明确证据和用户操作要求。
9.  最后完成正式验收报告。

**不要只告诉我你理解了任务书。用真实代码、测试、实验、产品体验和交付证据证明你完成了任务。**

不要每完成一个模块就结束整个工作，也不要每次都等待我安排下一步。主动调查、主动实施、主动测试、主动发现和修复问题。

最终目标是把 CorePilot 做成一款真正优秀、专业、可靠，能够在真实 ARM CPU
上自主完成性能优化，并通过 Web
工作台完成验证、分析、审计和交付的智能性能工程产品。
