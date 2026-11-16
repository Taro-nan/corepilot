# Precision Agent 会话交接记录

更新时间：2026-11-12

这份文档用于新会话继续当前 Precision Agent 工作。它记录的是当前仓库真实状态，不代表 G1～G7 或 Precision Agent 全量目标已经完成。

## 当前 Git 与工作区

- 仓库：`D:\Projects\corepilot`
- 分支：`codex/review-engineering-upgrade`
- HEAD：`82456affa7af48efe5a29b29c3077cfe3f78a8c8`
- 工作区存在大量上一阶段/第三阶段未提交修改，包含 Runner、统计、验证、文档和精度 MVP 改动。
- 禁止使用 `reset`、`clean`、强制覆盖或删除这些未提交内容。

新会话开始时先执行：

```powershell
git status --short --untracked-files=all
git branch --show-current
git rev-parse HEAD
```

## 当前任务目标

建设真正可用的 Precision Agent：

```text
网页选择逻辑 API → 确认不同库的实际函数映射 → 统一输入与独立数学参考
→ Windows x64 本机 Runner → ARM64 Runner → 计算误差和小数位保证
→ 展示真实结果 → Agent 分离事实与推测并分析
```

当前明确暂缓：完整 JSON/Markdown 报告导出系统、完整高级异常状态体系、一次性覆盖全部 12 个接口。已有首版 Markdown 下载属于历史 MVP 能力，后续扩展前不要破坏。

## 已有真实实现

- `src/contracts/precision-api.ts`：保存 12 个历史接口的逻辑名和三库函数名映射。只有 `ippiConvert_8s64f_C1R` 当前可执行；其余 11 个接口仅保留历史映射和语义待核状态。
- `src/application/precision-local-service.ts`：Windows x64 本机 Intel IPPI、登记 ARM Runner 上的 IPPI-FT/HMPPI、输入输出摘要校验、Runner/Control 身份校验、三库结果汇总和 Agent 分析。
- `src/application/precision-convert.ts`：当前首个接口的独立 signed-int8 → binary64 参考和唯一误差计算入口。
- `src/application/precision-analysis-store.ts`：按输入/结果摘要持久化 Agent 分析，禁止覆盖不匹配分析。
- `src/application/precision-arm-assets.ts`：校验 ARM 资产声明和摘要格式；格式预检不等于目标机真实执行。
- `src/http/server.ts`：已有 precision APIs、Windows 启动/查询、ARM 启动/查询和 Agent 分析的身份保护 HTTP 路径。
- `web/src/App.tsx`：已接入“精度对比”工作台导航。
- `web/src/PrecisionLocal.tsx`：客户入口选择当前项目函数并上传待比较库包；ARM 资产清单、驱动路径和加载器细节不再要求客户填写。执行通过统一测试入口复用现有测试方案与 Runner。

## 本次最近增量

`src/application/precision-convert.ts` 新增：

- `minimum_decimal_places: number | null`
- `decimal_exact: boolean`

目前按 `floor(-log10(2 * absoluteError))` 计算每个非零误差样本的保守小数位，再用半单位直接比较修正二进制浮点临界值；半单位边界采用包含规则，零误差返回 `minimum_decimal_places: null`、`decimal_exact: true`。这表示数值半单位界限，不替代具体格式化器的舍入规则。

`tests/precision-convert.test.ts` 已增加精确一致、误差和全零参考断言。

`web/src/PrecisionLocal.tsx` 已在结果首屏展示小数位、有效样本覆盖、逐位一致、绝对/相对误差和 ULP；三库表同时展示平台、实际函数、小数位和逐位不一致数。

## 本次会话新增

- `compareSigned8ToFloat64` 返回有界 `point_differences`，保留总不一致数并用 `point_differences_truncated` 标记超过 4096 条的情况；逐点事实包含索引、参考值、实际值、绝对/相对误差和 ULP。
- 结果页提供逐点差异折叠表，并通过受 Control Identity 保护的 `/precision/local/:run_id/raw?library=...` 读取已核对的 Intel、IPPI-FT 或 HMPPI 原始 binary64 输出；读取再次核对长度和 SHA-256。
- ARM Runner 返回的原始输出仍来自已保存的 Runner 命令事实；没有新增执行系统或绕过 Runner Store Identity。
- 新增 `tests/precision-raw-output-api.test.ts`，并补充小数位临界值、逐点差异上限和 ARM 原始字节断言。
- 精度页上传库包复用现有 `TestingAssetService`；继续执行时把项目、函数和已固定 `asset_id` 带入 `/testing/new`，由统一测试页面预选比较库包。
- 精度页已重排为 API 映射、项目函数/库包、可选 Agent 高级设置和底部主操作四个区域；API 映射表保留每个库的实际函数与平台状态，客户不再接触 ARM 清单或 Runner 路径。

## 已完成的真实证据

- 真实浏览器任务 ID：`245a0e4e-4a02-4e29-9fa5-106f59a51589`
- 同一输入 SHA-256：`40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880`
- 三库输出 SHA-256：`532d1d5d6d7cc915fd15d7d901ba62f22b7d7f187922ab4b98cc9d484b34c583`
- 三库组合摘要：`6d8474e63457c33fd9bde383c8e9ed8b638e336f483a0cf0faed3c895c11d221`
- 三库均 256 个元素，逐位不一致 0，最大绝对误差 0，最大相对误差 0，最大 ULP 0。
- 证据目录：`D:\Projects\corepilot\corepilot-data\precision-browser-evidence-245a0e4e-4a02-4e29-9fa5-106f59a51589`

这只是一个接口、一个输入布局和一次真实精度诊断，不能外推到 12 个接口、所有输入、所有平台，也不是性能 Evidence。

## Runner 状态

- Windows Control 同时承担本机 x86-64 Runner；ARM64 使用登记 S5000C Runner。
- 新 ARM Runner 已切换到受控 release，旧 release、旧启动脚本和旧 SQLite 保留备份。
- 已确认能力：`store_identity_guard`、`exclusive_queue`、`resource_matrix`、`balanced_order_v1`、`artifact_path_check`、`revalidation_origin_check`。
- 资源模式：`REQUIRED`。
- ARM 工作区：`/home/chenmn/corepilot-runner/workspace`。
- 正式浏览器验收前仍需重新核对 Runner 身份、资产清单、实际作业状态和跨资源 fencing；不能用历史诊断代替当前证据。

## 最近验证

```powershell
node --import tsx --test --test-concurrency=1 tests/precision-convert.test.ts
npm run typecheck
```

结果：精度转换、ARM 事实、原始输出 API 和身份保护定向测试 8/8 通过；`npm run typecheck`、`npm run build`、`npm run check:repo`、`git diff --check` 和新的精度入口 Playwright 预检通过。此前全量 `npm test` 为 611 项中 610 通过、1 跳过、0 失败；本次网页入口改动尚未重新运行全量回归。真实 Intel→ARM 浏览器证据仍沿用上方既有任务记录，未因本次离线改动重新取得新的硬件证据。

## 下一步顺序

1. ✅ 核对小数位数学定义：已补充半单位、负数、零参考、signed zero、极小误差和非有限值边界测试，并固定包含半单位规则。
2. ✅ 完成结果首屏：主卡显示最少保证小数位、有效样本覆盖、逐位一致、最大绝对/相对误差和 ULP；三库表显示平台、实际函数、小数位和不一致数。
3. ✅ 评估逐点差异和原始输出读取：复用现有 Runner 和存储，新增有界逐点事实与身份保护的只读输出入口。
4. 将统一测试任务的项目函数与上传库包结果接回精度摘要，保留测试任务身份、方案摘要和原始输出，不再使用独立的客户侧 ARM 清单。
5. 建立源码/包自动发现最小闭环：头文件、导出符号、测试调用点、benchmark、CMake/Make；Windows 用 `dumpbin`，Linux 用 `nm/readelf`；输出路径、行号、符号、参数、ABI、发现方法和置信度。
6. 映射语义、边界、stride、饱和或 NaN 不确定时标记 `NEEDS_REVIEW`/`INCOMPATIBLE`，未经人工确认不得构建不可信包。
7. 保留 Windows 本机与 ARM Runner，评估实际可用的 WSL2；按平台保存 CPU、Runner、编译器、库版本和符号身份。
8. 补充浏览器、身份不一致、Runner 离线/恢复、输入摘要不一致和真实三库端到端测试。

## 约束

- 不要把 11 个未核验接口直接开放执行。
- 不要根据函数名自动认定数学语义一致。
- 不要用 Mock、Fixture 或历史性能数据代替真实精度结果。
- 不要把精度结论描述为性能收益。
- 不要修改历史 Evidence、旧失败记录或旧任务身份。
- 不要绕过 Control Identity、Runner Store Identity 或资源约束。
- 不要在没有用户批准的情况下扩大到复杂通用包管理平台。

## 关联文档

- `docs/engineering/precision-agent-mvp.md`
- `docs/engineering/third-stage-master-plan.md`
- `docs/engineering/third-stage-execution.md`
- `docs/engineering/COREPILOT_THIRD_STAGE_GATES_CHECKLIST.md`
- `docs/engineering/COREPILOT_THIRD_STAGE_TASKBOOK.md`
- `AGENTS.md`

新会话应先读取本文件，再从“核对小数位定义与页面展示”继续，不要重新从全仓调查，也不要把本文状态当作验收通过。
