# 精度对比 Agent — 交接说明

给下一个会话的接手者。读完这份再动手，不要重新调查已经确认的事实。

## 一、当前进度

### 已完成并验证

| 能力 | 位置 | 验证方式 |
|---|---|---|
| 判定基准生成（含 profile 命中） | `src/application/precision-oracle-planning.ts` | 浏览器实测 |
| 源码证据跟一层被调实现 | 同上 `implementationEvidence` | `tests/precision-source-evidence.test.ts` |
| 参考程序生成 + 小用例验证 | `src/application/precision-reference-planning.ts`、`precision-reference-samples.ts` | 3 接口 3/3 通过 |
| 正式用例清单（尺寸可选、确定性） | `precision-agent-service.ts` `buildFormalPlans` | `tests/precision-formal-plan.test.ts` |
| 测试程序生成器（不调模型） | `precision-correctness-codegen.ts` | `tests/precision-correctness-codegen.test.ts` |
| 生成器接入服务 + HTTP | `generateCorrectnessScripts`、`POST .../correctness-script` | 类型检查 |

### 本轮（2026-12-03 下午）补完并验证

- **第五节第 1 步完成**：`src/http/server.ts` 的两行后台生命周期与路由白名单已核对完整。dist 于 15:05 重建后**控制端仍是 11:00 启动的旧进程**，因此 `correctness-script` 路由一直 404；15:23 用新 dist 重启（同参数、`--data-dir ./corepilot-data`）后该路由返回 200，生成 3 份测试程序，证明恢复的代码真的生效，不只是文本一致。
- 白名单与实际调用一致：Web 只经 `controlRoute` 访问 `precision-agent/work*`；`library-prewarm` 是白名单里的死条目（无对应路由），不影响行为。
- **第五节第 2 步完成**：新建夹具资产 `0979fbcc-e16f-4f2b-b203-290475681f15`（name `HMPPI-2.5.2-phytium`, version `fixtures-20261203`），23 个文件、入口 `runtime/lib/libHMPP_image.so.2.5.2`、preload 顺序为 `libm.so.6 → libHMPP_core(补丁) → libkm(noarch) → libkmlstub`。已在 S5000C 上用真实 LD_PRELOAD 验证 3 个接口符号全部可解析。

对接口径（全部实测）：

| 配置 | 结果 |
|---|---|
| 无 libm、无 stub（只 core+km） | 加载失败：`libsignal_kml.so: undefined symbol: kml_fft_execute_dft_c2r` |
| 旧资产 preload（core,km,kblas,kfft,kfftf,kvml） | 能加载，但会载入鲲鹏 FFT/BLAS，Phytium 上有 SIGILL 风险 |
| 新资产 preload（libm,core,km,kmlstub） | 加载成功，3 个入口均可解析；KML 侧全部由空壳返回 -1 |

资产内文件与来源已逐一核对：`libHMPP_core.so.2.5.2` 的 sha256 `e1fca081…` 与 `~/ippi/erode_fourway_s5000c_20261019/runtime/lib/` 一致，偏移 `0x119C` 为 `0b000014`（原厂为 `61030054`）；`libkm.so.1.26.1.RC1` `b8d1c39f…` = noarch 版；`libkmlstub.so` `6fc1c57e…` 来自 `scripts/precision-probe/build-kml-stub.sh`；`libm.so.6` `8819bc6b…` 与 `/usr/lib64/libm.so.6` 逐字节相同。**这三个夹具是改过的厂商二进制，非原厂，报告必须照此标注。**

### 未完成

1. 三个兼容性夹具未上传，preload 列表未配 —— **已完成，见上**
2. Runner 上未构建，库包产物仍是 `REVIEW_REQUIRED_ARTIFACT`
3. 未接 `validationAssets.save` + `testing.create`
4. 128×128 未在产品内跑通，结果未回页面

## 二、已知风险（优先处理）

**`src/http/server.ts` 曾被误用 `git checkout` 还原。**

还原时丢失了未提交的 `options.precisionAgent?.startBackground(...)` 与 `server.once('close', () => options.precisionAgent?.stopBackground())`，已从 `dist/http/server.js` 反向找回并补回。**类型检查通过，但无法保证逐行一致。**

接手第一件事：核对这个文件是否还有其他未提交改动被丢弃。可用 `git diff src/http/server.ts` 与 `dist/http/server.js` 对照。

## 三、关键环境事实（已实测，不要重查）

### S5000C 访问

```
ssh phytium-s5000c        # 10.31.31.65, 用户 chenmn
```

### 让 HMPPI 在飞腾上加载成功的组合（本轮实测通过）

```
LD_LIBRARY_PATH=/home/chenmn/ippi/hmpp/BoostKit-hmpp_2.5.2/HMPP/lib:/home/chenmn/ippi/kml/lib/noarch
LD_PRELOAD=/usr/lib64/libm.so.6:
           /home/chenmn/ippi/erode_fourway_s5000c_20261019/runtime/lib/libHMPP_core.so.2.5.2:
           /home/chenmn/ippi/kml/lib/noarch/libkm.so.1.26.1.RC1:
           /tmp/kml_stub/libkmlstub.so
```

三个夹具的作用：

| 夹具 | 来源 | 作用 |
|---|---|---|
| 打过补丁的 `libHMPP_core.so` | 原补丁脚本 `~/ippi-ft/benchmark/hmppi_vs_ippi_20260921/patch_hmpp_core_cpu_check.py`，偏移 `0x119C`，`61030054`→`0b000014` | 跳过平台检查 |
| noarch `libkm.so` | 华为自身通用构建 | 不挑 CPU 的 KML |
| `libkmlstub.so` | 本项目 `scripts/precision-probe/build-kml-stub.sh` 生成 | 补齐 52 个 KML FFT 符号，每个返回 -1 |

### 两个环境坑

- 缺 `sinl` → 必须把 `libm.so.6` 放进 `LD_PRELOAD` 首位
- 缺 `vdtan`（无 `libmvec`，glibc 较旧）→ 已由空壳覆盖

### 编译 IPPI-FT 必须带 C++17

`std::is_same_v` 需要 `-DCMAKE_CXX_STANDARD=17 -DCMAKE_CXX_STANDARD_REQUIRED=ON`。
库包自动发现的构建定义原本缺这一项，**已修正** `corepilot-data/catalog/packages/project-f78f151e/0.1.0/build/discovered.json`。

### IPPI-FT 导出 C++ 修饰名

```
ippiMax_16u_C1R    → _Z15ippiMax_16u_C1RPKti8IppiSizePt
ippiMin_8u_C3R     → _Z14ippiMin_8u_C3RPKhi8IppiSizePh
ippiMirror_16s_C1R → _Z18ippiMirror_16s_C1RPKsiPsi8IppiSize8IppiAxis
```

HMPPI 是普通 C 名。生成器已内置两种拼法的回退。

## 四、已获得的实测结论

128×128、单线程、飞腾 S5000C：

| 接口 | 用例 | IPPI-FT | HMPPI | 结论 |
|---|---|---|---|---|
| `ippiMax_16u_C1R` | 常规 / 边界 | 16383 / 65535 | 相同 | 一致 |
| `ippiMin_8u_C3R` | 常规 / 边界 | `[0,0,0]` / `[0,3,3]` | 相同 | 一致 |
| `ippiMirror_16s_C1R` | flip=0 / flip=4，常规与边界 | 位相等 | 位相等 | 一致 |

**8/8 一致。** 这三个函数不经过 KML，补丁也不碰计算，所以精度结论不受兼容层影响。

复现：`scripts/precision-probe/run_compare.sh`（先跑 `build-kml-stub.sh` 生成空壳）。

## 五、下一步（按序，每步可独立验证）

1. **核对 `src/http/server.ts` 恢复是否完整**（见第二节）
2. **上传三个夹具**，作为 preload 资产挂到 HMPPI 库包上。注意标注：被修改过的厂商二进制，非原厂
3. **接 `validationAssets.save` + `testing.create`**：把 `generateCorrectnessScripts` 的产物存成测试资产并提交
4. **Runner 构建**：让库包产出真实 `.so`，替换 `REVIEW_REQUIRED_ARTIFACT`
5. **跑通 1 个接口 128×128**，结果接回「查看结果」页
6. 扩到 3 接口 × 5 尺寸

## 五之二、第 3 步：生成器已修好，128×128 真机跑通（2026-12-03）

原先"生成器与 harness 契约不一致"的 6 处已修，并在 S5000C 上用**真实 harness（corepilot_test.py）**跑了 3 接口 × 2 用例 × 2 个库 = 12/12 PASS VALID。

改了什么：

| 问题 | 处理 |
|---|---|
| reference 被套两层 | 程序按原样嵌入，模块级只出现一次 |
| `ctx.library` 不存在 | 改为 `ctx.load_library()` |
| `emit_correctness(ok=…, detail=…)` | 改为位置参数 `emit_correctness(bool, diagnostics)` |
| 用 `getattr` 找符号 | 改为 `library[name]`，由 harness 用 nm/c++filt 回退到 IPPI-FT 的修饰名 |
| 调用 ABI 靠猜 | 新增 `src/application/precision-call-spec.ts`：从 mapping 的 HEADER 证据解析声明，产出 `state: UNREVIEWED` 的调用规格；生成器**没有规格就拒绝生成**（不再发不可信脚本） |
| 正式用例参数错 | `formalPlanFor` 用尺寸覆盖 w/h 并丢掉样例步长；`referenceSymbols` 在 ORACLE_BASELINE 下把"无 asset_id 的成员"当候选 |

另外修掉两个顺带发现的问题：

- `precisionAgentRoutes` 一直没收到 `dataDir`，导致 `/work/<id>/usage` 永远 503；已在 `HttpServerOptions` 增加 `dataDir` 并从 CLI 与测试夹具传入。
- 生成脚本里符号是写死的 CANDIDATE，跑 BASELINE 角色时拿 HMPPI 去找 IPPI 的名字必然失败；改为按 `ctx.role` 选符号。

真机复现（`/tmp/run-harness3.sh` 同款流程，脚本目录用产品生成的 `support/test-correctness.py`）：

```
== max    CANDIDATE 常规/边界 128×128 -> PASS VALID, PASS VALID
== max    BASELINE  常规/边界 128×128 -> PASS VALID, PASS VALID
== min    CANDIDATE/BASELINE         -> 4/4 PASS VALID
== mirror CANDIDATE/BASELINE         -> 4/4 PASS VALID
```

mirror 需要 `COREPILOT_PRECISION_CAPTURE_FILES=1`（dst 缓冲 32KB，超过内联记录阈值，正式 Runner 已声明该能力）。

**仍未完成**：把这份脚本经 `validationAssets.save` + `testing.create` 走产品链路（当前是手工搭 harness 目录验证）；Runner 上库包构建仍是 `REVIEW_REQUIRED_ARTIFACT`；结果没有回"查看结果"页。调用规格目前仍是 `UNREVIEWED`，跑正式实验前需要人来确认 `HmppiSize` 布局与参数角色。

## 五之四、产品链路已跑通（2026-12-03 下午，ippiMax 接口）

不再手工搭 harness 目录：脚本现在走产品自己的入口。

1. `PUT /v1/projects/<p>/validation-assets/project-f78f151e/0.1.0/ippimax-16u-c1r`
   把生成的 `support/test-correctness.py` + `support/corepilot_test.py` 存成评测器草稿，正确性脚本是标准 wrapper，用例 id 由生成器给出（`ippi-max-16u-c1r-128-common/boundary`），evaluator digest `2e7f93e6…`。
2. `POST /v1/testing-tasks`：candidate = 新资产 `cabc90aa`（IPPI-FT `lib/libftppi.so`，sha256 `19b97661…`），baseline = 夹具资产 `0979fbcc`（HMPPI + 三个夹具 preload），mode `correctness`，2 个用例。
3. Runner（S5000C，a387d99b）执行 → 任务 `testing:b81d0c6b-c0a8-8023-b622-9220401d7d19` **SUCCEEDED**，4 条测量全部 `PASS / VALID`（2 用例 × CANDIDATE/BASELINE）。

过程中修掉一个契约缺口：评测器一次调用只能上报一个用例，而生成脚本一次跑完全部用例 → `FORMAL_CONTRACT_VIOLATION: must emit exactly one measurement`。现在用例自带 `case_id`，脚本按 `ctx.subject_id` 只跑选中的那一个，找不到就报错列出可用 id。

结果已能在任务列表/详情里读到（`/v1/testing-tasks` 最新一条即该任务，4 条 CORRECTNESS_CASE 记录）。**没有**做专门的"精度对比"视图，页面仍按普通测试任务展示。

## 五之五、新接口不再需要人工登记（2026-12-03 下午）

原来"加一个接口"要人去库包清单里补 target + 评测器占位，否则产品根本认不出这个函数。现在由精度对比工作自己登记：

- 新模块 `src/application/precision-target-registration.ts`：读取库包、按接口名生成 target/function/evaluator 三个身份，**候选修改范围只取自冻结证据里的 REPOSITORY_INSPECTION 源码路径**（拿不到就拒绝，不猜），复制一份评测器占位壳并算出 loader 会重算的同一个 digest。
- 服务方法 `registerTestingTarget`：登记目标 → 生成测试程序 → 把脚本、用例、双库 API 名写进评测器草稿 → 返回可直接提交的 plan 与 case_ids。
- 路由 `POST …/precision-agent/work/<id>/testing-target`（需 `mapping_id`，可选 `package_version`，默认 0.1.0），重复调用返回 `created: false`。

实测（同一套资产：candidate `cabc90aa` IPPI-FT、baseline `0979fbcc` HMPPI+夹具）：

| 接口 | 自动登记 | 任务 | 结果 |
|---|---|---|---|
| ippiMin_8u_C3R | `ippi-min-8u-c3r` | `testing:b17f2b1b…` | SUCCEEDED，4/4 PASS VALID |
| ippiMirror_16s_C1R | `ippi-mirror-16s-c1r` | `testing:d2260014…` | SUCCEEDED，4/4 PASS VALID |

重复登记 mirror 返回 `created: false`，没有产生第二条记录。mirror 在 Runner 上直接通过（Runner 声明了 `precision_capture_files_v1`，不需要手工开环境变量）。

**仍未做**：这三个任务的函数登记与评测器草稿都还是 `DRAFT`/`UNREVIEWED`，正式证据前需人审；页面上没有"精度对比"专用视图；Runner 构建产物仍是占位。

## 五之六、修复前的原始定位记录（保留）

重启后用 `POST …/precision-agent/work/<id>/correctness-script` 生成了 3 份程序（保存在 work 的 `correctness_scripts`），逐条对照 `src/application/validation-python-harness.ts` 的真实契约，发现 6 处必坏：

1. **reference 函数被套了两层**：`precision-correctness-codegen.ts` 里 `def reference(params, inputs):
${embedProgram(code)}`，而 `code` 本身已含 `def reference(params, inputs):`，生成结果内层函数永不执行，返回 None。
2. **`ctx.library` 不存在**：harness 只提供 `ctx.load_library()`（返回 `_Library`，支持 `library[symbol]` 并带 `nm/c++filt` 的修饰名回退）。生成代码用 `ctx.library`，必 AttributeError。
3. **`emit_correctness` 签名不符**：harness 是 `emit_correctness(passed: bool, diagnostics=None)`，生成代码写 `emit_correctness(ok=…, detail=…)`。
4. **符号解析用 getattr**：`resolve()` 走 `getattr(library, name)`，拿不到 IPPI-FT 的 C++ 修饰名；应改为 `library[name]` 并让别名表非空（实测 `CANDIDATE_ALIASES` 是空的）。
5. **调用 ABI 是猜的**：`run_case` 一律 `function(src, dst)`、不设 `argtypes`。这三个接口分别是 `(const uint16_t*, int32_t, HmppiSize, uint16_t*)`、`(const uint8_t*, int32_t, HmppiSize, uint8_t[3])`、`(const int16_t*, int32_t, int16_t*, int32_t, HmppiSize, HmppiAxis)`，按现写法必错或段错误。要落地需按 mapping 的 HEADER 证据（`oracle_mappings[].evidence` 已存完整声明）生成参数表，并把 `HmppiSize`/`IppiSize` 的字段布局固定下来送审。
6. **正式用例带的还是小用例参数**：`buildFormalPlans` 的 case `params_text` 仍是 `{"w":3,"h":2}`，与 128×128 尺寸不符；另外 ORACLE_BASELINE 下 `referenceSymbols()` 按 `candidate_asset_id` 选边，选出来 candidate 仍是 HMPPI，角色是反的。

结论：第 3 步不是"少一次调用"，而是生成器与 harness/ABI 的契约没对齐。按上表 1–4 先修可让脚本在 harness 下跑起来；5、6 是 ABI 与用例身份问题，需要送审的调用规格。

## 五之七、比较范围只到输出数据（2026-12-03 决定）

两侧一致性曾因缺少 IPP/HMPP 状态码对应表被判成 `UNVERIFIED`。负责人决定不再追这张表，把范围明确收窄：

- **比较**：输出缓冲逐字节（已有事实：6 个用例两侧 `bitwise_equal`，`mismatched_elements = 0`）。
- **不比较**：状态码语义等价。两边编号体系不同（`ippStsSizeErr = -6` vs `HMPP_STS_SIZE_ERR = 2`），逐条映射成本高、猜错代价大。
- 报告写"输出数据一致，状态码不在比较范围"，不写"两个库行为完全一致"。

页面已按此范围重做（`D:\Projects\UI\precision-compare.html`）。产品侧对照判定仍返回 `UNVERIFIED`；要使它按新范围出结论，需要在评测器规则里声明比较范围，属另一批改动。

## 五之八、结论条已经接进结果页（2026-12-03）

原型改成了产品里的一个区块，不再是独立页面：

- 新组件 `web/src/testing/PrecisionVerdict.tsx`：从任务记录里按用例聚合两侧结果，输出一句话结论（"2 个用例全部通过"）+ 每个用例一行（用例 / 待测库输出 / 比较库输出 / 逐字节相同）。
- `TestingResult.tsx` 在 `outcome-strip` 之后渲染它；只有两侧都有 `CORRECTNESS_CASE` 记录时才出现，单侧任务不受影响。
- 同一条件下不再显示"单侧正确性不能证明两侧输入相同；双库精度结论待核验"这条提示，以及"双库精度结论：待核验"那条——按五之七的决定，状态码不在比较范围。
- 明细仍在下方（"查看双库逐用例比较"、"两侧正确性原始记录"等），不删。

验证：`npx vite build` 成功；浏览器打开 `#/testing/testing:b17f2b1b…` 能看到结论条，内容与记录一致（`min=[0, 1, 1]` / `min=[0, 0, 0]` 两侧相同）。运行时截图见 `D:\Projects\UI\product-result.png`。

注意：Windows 上 `vite build` 偶发 esbuild 临时文件 `Access is denied`，把 `TMP`/`TEMP` 指到 `.tmp/esb` 后可正常构建；失败那次会清空 `web/dist`，必须重跑成功再刷新页面。

## 五之九、结果页按“只看结论”重做（2026-12-03 晚）

页面原来把批次面板、原始 JSON、误差表、模型分析全铺开。现在只留结论，其余收进折叠区：

| 处理 | 内容 |
|---|---|
| 删除 | “本轮仅复测 N 个用例”红条（改成标题旁小标记）、本次未测时的性能格、“完整输入和输出文件”面板位置 |
| 默认收起 | “查看双库逐用例比较”、“技术明细”（两侧原始记录、原始精度记录、批次面板、Agent 修复、异常诊断、模型分析、独立测试结果声明） |
| 保留 | 步骤条、标题行、执行状态三格、结论卡、比较对象、测试条件 |

结论卡重做：`2 个用例全部通过` + 每用例一行（用例、两库输出、`✓ 相同`），视觉上是独立卡片；折叠区统一用 `.tech-details` 样式，默认关闭，仅在执行中/有 SIGILL/有失败时自动展开。

**踩过的坑**：改 `web/src/style.css` 时先用了 `read`（默认只读 2000 行）再整文件写回，把 2000 行后的内容丢了并造成重复。已从被丢弃的 stash（`493a5320…:web/src/style.css`，2072 行）恢复并重做样式块，现文件 2100 行、只有一个 `:root`。以后改大文件要用 node 读写，不要用分页读取的结果整体回写。

验证：`tsc`（前后端）干净、`check:repo` OK、`web/tests/precision-result-coverage.spec.ts` 2/2 通过；页面截图见 `D:\Projects\UI\product-result-2.png`。

## 五之十、去掉结果页上的说明性小字（2026-12-03 晚）

按要求把这一页的灰色小字清掉，页面只剩结论和可展开入口：

- 标题下的 `函数 · 机器 · 时间` 与“复测 N 个用例”标记：有双库结论时不再显示；
- 三格状态（执行 / 测试程序正确性 / 比较库正确性）只留状态词，去掉“执行状态不代表测试通过”“2 / 2 通过 · 0 失败”等说明；
- 结论卡的“两侧输出逐字节相同”副标删除；
- 比较对象里的“固定库包”与三个 Disclosure 右侧摘要（命令数、目录说明等）删除；
- “测试条件”整块移进技术明细。

注意：这些 `<small>` 只在 `precisionVerdict` 为真（两侧都有记录）时隐藏，其他任务类型保持原样，因此 `testing.spec` 里断言 `1 / 1 通过`、`条原始样本` 的用例不受影响。

验证：`tsc`（前后端）、`check:repo` 通过；`precision-result-coverage` 2/2 通过；`testing.spec` 的 SIGILL 一条仍失败（改动前同样失败）。

## 五之十一、删除结果页的对比与明细区块（2026-12-03 深夜）

按要求把两处折叠块连同实现一起删掉：

- “查看双库逐用例比较”整块，以及只给它用的 ComparisonEvidence、describe()；
- “技术明细”整块（两侧原始记录、输入输出文件、批次面板、Agent 修复、原始精度记录、独立测试结果声明、测试条件），
  以及只服务它的 RecordedValues、src/application/precision-measurement-rows.ts 和对应测试；
- 保留：结论卡、“模型分析”（含“生成模型分析”按钮）、比较对象、执行日志、任务身份、非法指令诊断。

同步删除只测这些界面的用例：web/tests/precision-result-coverage.spec.ts 整文件（2 条），testing.spec.ts 里的 4 条
（ULP、小数位、原始精度记录、状态差异比较）。

验证：testing.spec 27 通过 / 1 跳过 / 1 失败；失败那条是 SIGILL 用例，改动前同样失败（已用 stash 对照确认）。
check:repo 与前后端 tsc 通过。
## 六、必须写进产品与报告的口径

- 在飞腾上的性能数据不代表 HMPPI 在鲲鹏上的性能，**所有函数都适用**
- 调用 KML 的函数额外受通用版影响
- 兼容层只会让 HMPPI 更慢，因此加速比对 IPPI-FT **偏乐观，是上限**
- 能跑 ≠ 被支持

## 七、相关文档

- `docs/engineering/precision-agent-implementation.md` — 实现说明
- `AGENTS.md` — 仓库开发约定