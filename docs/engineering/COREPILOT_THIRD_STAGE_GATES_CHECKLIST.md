# CorePilot 第三阶段 G1～G7 验收清单

> 每项必须填写真实证据。不得仅凭代码已提交或开发者声明标记通过。

> 用户于 2026-11-11 确认近期优先范围，详见[任务矩阵](third-stage-master-plan.md)；暂缓项目仍属于原验收要求，不视为已通过。真实验收对象由用户指定。

### Precision Agent MVP 当前证据

-   `[~]` 首个 `ippiConvert_8s64f_C1R` 已通过真实浏览器任务完成 Windows Intel、ARM IPPI-FT、ARM HMPPI 三库统一精度诊断；任务 `245a0e4e-4a02-4e29-9fa5-106f59a51589`，三库均 256 项逐位一致，Agent 分析和浏览器报告已保存于 `corepilot-data/precision-browser-evidence-245a0e4e-4a02-4e29-9fa5-106f59a51589/`。这不是 G1～G7 门槛通过，也不是性能 Evidence。
-   `[ ]` 其余 11 个接口的参数、边界语义、独立参考和统一浏览器闭环仍未完成。

状态：`[ ]` 未开始或尚未逐项核验；`[~]` 部分实现或已实现但验证未完成；`[x]` 已通过且证据齐全；`[!]`
阻塞；`[-]` 经分析不适用并记录理由。

## G1：正确性测试方案辨别力

-   [ ] 每个目标 API 有语义覆盖清单。
-   [ ] 逻辑输入与重复执行次数明确区分。
-   [ ] Correctness Oracle 与 Performance Baseline 分离。
-   [~] 关键函数有独立参考实现或可信 Oracle；Precision 转换接口已用独立整数参考在 Windows Intel 和 S5000C 双库分别诊断，其他目标 API 和完整测试方案仍待验证。
-   [ ] 浮点误差口径明确。
-   [ ] 边界、stride、ROI、尾部、非对齐等适用维度有覆盖。
-   [ ] 已知错误实现/mutation 集合建立。
-   [~] 指定错误实现被结构化 FAIL 有效识别。
-   [~] 编译失败、崩溃和测试程序异常不计为有效识别。
-   [ ] 测试方案、程序摘要、随机种子和历史审阅记录可追溯。

证据位置：`tests/runner-http.test.ts`、`tests/validation-quality.test.ts`、`tests/measurement-output-integrity.test.ts`；详见[执行账本](third-stage-execution.md)的 G1/C03、C05～C07。新资格审阅要求原始输出与派生记录一致且 Runner 明确报告未截断；当前仅有本地受控实现、输出一致性和异常退出回归，实际算法错误实现覆盖、编译失败和目标机资格仍须逐项验证。\
验收结论：未通过，待完整验证。

## G2：ARM Runner 资源协调

-   [~] 所有目标任务共用持久化 FIFO 队列。
-   [ ] 首版整台 Runner 实验独占。
-   [ ] Queue ID、Experiment ID、排队和执行时间持久化。
-   [~] Runner 重启后 RUNNING 任务可进入 UNKNOWN 核对流程。
-   [~] UNKNOWN 不自动视为 FAILED，也不自动释放资源。
-   [~] 运行任务取消前确认实际进程停止。
-   [ ] 网络断开不等于实验失败。
-   [ ] 重复请求不会创建重复远端实验。
-   [ ] 机器环境和资源信息真实采集，未知值不推测。
-   [~] 正式实验未观测到子进程 CPU 集合时拒绝通过；本机 RPC 回归见 `tests/formal-evaluator.test.ts`，系统级持续隔离和真机验证尚未完成。
-   [~] 新版协调组件在目标 ARM 的独立目录完成双连接和五轮双 Runner 进程 RPC 竞争测试，见执行账本；未配置旧 Runner、外部程序及真实服务切换尚未覆盖。
-   [ ] Web 和 CLI 均可查看资源等待与状态。

证据位置：`tests/runner-http.test.ts`、`tests/machine-coordinator.test.ts`、`tests/runner-terminal-facts.test.ts`、`tests/runner-owner-recovery.test.ts`、`tests/measurement-environment.test.ts`；详见[执行账本](third-stage-execution.md)的 R02a～R02d、R03a、R03b、R09a。本机测试覆盖共享文件的协作式跨数据库通道、进程竞争及部分崩溃恢复；未配置/旧 Runner 与外部程序不受约束，原 Runner 不可用时的恢复、完整进程树、系统隔离和真实目标机验证尚未完成。核心计数不能证明无外部干扰。\
验收结论：未通过，待完整验证。

## G3：真实性能测量与统计可信度

-   [~] Paired Block Bootstrap v2 + Gate v4 已实现并版本化。
-   [ ] 默认每端至少 9 个有效样本。
-   [ ] Bootstrap 重采样 4000 次。
-   [ ] 分块长度 2。
-   [ ] 置信水平 95%。
-   [ ] 固定权重几何平均。
-   [ ] Overall 与逐 Workload CI 均可重新计算。
-   [ ] 多重比较校正方法明确。
-   [ ] PASS / FAILED / INCONCLUSIVE / INVALID 语义正确。
-   [ ] 目标未达标与实际性能退化分开。
-   [ ] A/A 两端使用同一二进制产物。
-   [ ] 真实 S5000C 多轮 A/A 校准完成。
-   [ ] Formal 与 Revalidation 独立。
-   [~] 原始样本完整保留。
-   [ ] 历史 gate 版本和旧实验不被回写。

证据位置：`src/evaluator/performance-statistics.ts`、`tests/performance-statistics.test.ts`、`tests/workflow-evidence-measurements.test.ts`、`tests/balanced-measurement-order.test.ts`、`tests/formal-evaluator.test.ts`；详见[执行账本](third-stage-execution.md)的 G3/P02、P03、P03a、P06。新计划的平衡随机顺序、Runner 顺序核对和新提交的版本能力预检已做本地测试，完整原始输出归档、正式证据时间配对和真实目标机 A/A 仍未完成。\
验收结论：未通过，待完整验证。

## G4：Evidence、报告和可复现交付

-   [ ] Evidence 包含任务、Workflow、Hypothesis、Candidate 身份。
-   [ ] Package/Evaluator 版本和 Digest 可核对。
-   [ ] Machine Identity 可核对。
-   [ ] Baseline/Candidate Source Commit 和 Binary SHA-256 可核对。
-   [ ] Runner Experiment ID 和执行计划可核对。
-   [ ] 命令输出、正确性原始记录、性能样本和统计参数齐全。
-   [ ] Evidence Archive 文件清单、大小和 SHA-256 齐全。
-   [ ] Evidence Freeze 后原始记录不可覆盖。
-   [ ] Qualification、Formal、Revalidation、Freeze、Approval、Delivery
    分开记录。
-   [ ] Human Approval 需要明确人工触发。
-   [ ] Clean Reproduction 不调用模型、不重新生成源码。
-   [ ] 复现失败不修改历史通过记录。
-   [ ] 报告准确展示结论、适用范围和未验证内容。

证据位置：\
验收结论：

## G5：Agent 自主优化

-   [ ] Agent 能够进行多轮优化。
-   [ ] 每轮有明确的源码调查和优化假设。
-   [ ] 每轮记录 Candidate、修改范围和预期收益。
-   [ ] 能读取真实开发测量反馈并决定下一轮方向。
-   [ ] 能解释优化决策。
-   [ ] 失败 Candidate 不覆盖最佳 Candidate。
-   [ ] Agent 中断后可恢复。
-   [ ] 预算耗尽时保留最佳 Candidate。
-   [ ] 不修改 Baseline、冻结 Evaluator、Oracle 或正式统计门槛。
-   [ ] 不删除失败样本、不自动审批、不擅自交付。
-   [ ] 有可追溯经验资产。
-   [ ] 至少完成一个经验迁移/复用效果对照验证。

证据位置：\
验收结论：

## G6：Web 产品化

-   [ ] 现有 React + Vite Web V1 完成升级。
-   [ ] Web 与 CLI/TUI 共用同一后端服务和状态。
-   [ ] 首页能展示系统准备情况和下一步操作。
-   [ ] 四步优化任务创建向导可用。
-   [ ] Agent 工作台展示真实过程。
-   [ ] 事件刷新、断线恢复和页面刷新恢复可用。
-   [ ] 性能分析显示真实数据和真实置信区间。
-   [~] Hardware Profile 来自真实检测，未知值显示 UNKNOWN。
-   [ ] Candidate Diff、Evidence、Approval 和 Delivery 可在网页操作。
-   [ ] 关键页面包含加载、空、成功、失败、断网、恢复和阻塞状态。
-   [ ] 响应式分辨率测试通过。
-   [ ] 无障碍关键问题得到处理。
-   [ ] Playwright 关键流程通过。
-   [ ] 核心用户操作不依赖 CLI 或 API。

证据位置：`src/runner/arm-runtime-features.ts`、`web/tests/arm-features.spec.ts`；进程级指令集字段及模拟浏览器测试已实现，完整硬件画像和新版 Runner 真机验证尚未完成。\
验收结论：未通过，待完整验证。

## G7：真实浏览器到 ARM Runner 端到端验收

-   [ ] 使用真实 Control 和 Web 生产构建。
-   [ ] 使用真实模型服务和 Agent。
-   [ ] 使用真实 ARM64 S5000C 和 Runner RPC。
-   [ ] Package、Evaluator、Baseline、Machine Identity 重新核实。
-   [ ] 创建新优化任务，不以历史成功案例替代。
-   [ ] 浏览器完成任务创建和提交。
-   [ ] 浏览器可观察真实 Agent 调查、假设和源码修改。
-   [ ] 真实构建完成。
-   [ ] 真实正确性验证完成。
-   [ ] 真实 Formal 性能测量完成。
-   [ ] 正式统计门禁给出真实结论。
-   [ ] 独立 Revalidation 完成。
-   [ ] Evidence Freeze 完成。
-   [ ] 浏览器完成 Human Approval。
-   [ ] 浏览器完成独立分支源码 Delivery。
-   [ ] 最终 Delivery Commit 可核对。
-   [ ] 完整录像、截图、Playwright 结果和实验证据已归档。
-   [ ] 未达到门槛时如实标记 FAILED/INCONCLUSIVE，不制造成功。

证据位置：\
验收结论：

------------------------------------------------------------------------

## 总体验收

  Gate   状态   证据位置   验收人/日期
  ------ ------ ---------- -------------
  G1     未通过   本页 G1、执行账本   待验收
  G2     未通过   本页 G2、执行账本   待验收
  G3     未通过   本页 G3、执行账本   待验收
  G4     未通过   待形成完整证据     待验收
  G5     未通过   待形成真实对照     待验收
  G6     未通过   本页 G6、执行账本   待验收
  G7     未通过   待形成真实端到端证据   待验收

**第三阶段正式完成条件：G1～G7 全部通过。**
