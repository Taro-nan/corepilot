# Precision Agent：首版接口与实际验证范围

首版使用已有的 `convert_8s64f_accuracy_20261021/driver.cpp`，只执行 `ippiConvert_8s64f_C1R`。逻辑输入为一个 256 元素行，覆盖所有有符号 8 位整数；独立参考直接将每个字节解释为 −128～127 的整数，再转换为 IEEE binary64。每个整数可精确表示。输入步长 256 字节、输出步长 2048 字节；当前结果不覆盖其他 ROI、步长、非法参数或不同平台。

调用参数依次为源指针、源字节步长、目标指针、目标字节步长和 `IppiSize`；返回状态须为 0。Windows 驱动还检查输入、输出保护区和舍入模式。FT 声明位于 `D:/Projects/phytium/ippi/ippi-ft/src/header/armi.h` 的 `ippiConvert_8s64f_C1R`；现有专项驱动的 Windows 分支调用 Intel 的 `ippiConvert_8s64f_C1R`，Linux 分支分别加载 FT 的 C++ 符号 `_Z21ippiConvert_8s64f_C1RPKaiPdi8IppiSize` 和 HMPPI 的 `HMPPI_Convert_8s64f_C1R`。这些本地资产不随本仓库交付，需由使用者提供。驱动使用硬编码 CPU 亲和性，目标 CPU 不可用时会失败，不能据此判定算法错误。

再次核对 Intel `ippi.h:10727` 为 `const Ipp8s* / int / Ipp64f* / int / IppiSize`；HMPPI 包中 `hmppi.h:359` 为 `const int8_t* / int32_t / double* / int32_t / HmppiSize`，`hmpp_type.h:333–336` 将 `HmppiSize` 定义为两个 `int32_t`（width、height）。首版仅按已审核驱动和当前目标平台执行，声明相似不单独证明其他平台 ABI 或全部非法参数行为一致。

## 历史接口名称映射

名称来自 FT `armi.h`、Intel 头文件和 HMPPI 安装包内 `HMPP/include/hmppi.h`，并对照历史专项驱动。下表只说明声明和现有驱动的名称对应，不代表每一项的参数、边界语义或二进制兼容性已经完成独立验证。除首行以外目前均不可执行。

| 统一逻辑 API | IPPI-FT | HMPPI | Intel IPPI |
| --- | --- | --- | --- |
| Convert_8s64f_C1R | ippiConvert_8s64f_C1R | HMPPI_Convert_8s64f_C1R | ippiConvert_8s64f_C1R |
| Mean_16s_C3R | ippiMean_16s_C3R | HMPPI_Mean_16s_C3R | ippiMean_16s_C3R |
| Mean_32f_C1R | ippiMean_32f_C1R | HMPPI_Mean_32f_C1R | ippiMean_32f_C1R |
| Mean_32f_C3CMR | ippiMean_32f_C3CMR | HMPPI_Mean_32f_C3CMR | ippiMean_32f_C3CMR |
| Sub_32f_C1R | ippiSub_32f_C1R | HMPPI_Sub_32f_C1R | ippiSub_32f_C1R |
| Add_32f_C3R | ippiAdd_32f_C3R | HMPPI_Add_32f_C3R | ippiAdd_32f_C3R |
| Mean_StdDev_32f_C1R | ippiMean_StdDev_32f_C1R | HMPPI_Mean_StdDev_32f_C1R | ippiMean_StdDev_32f_C1R |
| Convert_32s32f_C1R | ippiConvert_32s32f_C1R | HMPPI_Convert_32s32f_C1R | ippiConvert_32s32f_C1R |
| Mean_8u_C3CMR | ippiMean_8u_C3CMR | HMPPI_Mean_8u_C3CMR | ippiMean_8u_C3CMR |
| DistanceTransform_3x3_8u32f_C1R | ippiDistanceTransform_3x3_8u32f_C1R | HMPPI_DistanceTransform_3x3_8u32f_C1R | ippiDistanceTransform_3x3_8u32f_C1R |
| ScaleC_64f_C1R | ippiScaleC_64f_C1R | HMPPI_ScaleC_64f_C1R | ippiScaleC_64f_C1R |
| Dilate3x3_64f_C1R | ippiDilate3x3_64f_C1R | HMPPI_Dilate3x3_64f_C1R | ippiDilate3x3_64f_C1R |

历史九接口驱动为 `D:/Projects/phytium/ippi/ippi-ft/benchmark/nine_functions_accuracy_20261023/driver.cpp`。其中 HMPPI 的距离变换权重需要展开为 3×3 布局，不能原样复用其他库的参数。其余接口扩展前还须各自核实减法操作数顺序、均值 hint/掩码、统计定义、转换舍入、邻域边界和特殊浮点值；不能仅凭名称判断语义相同。

## 平台及当前缺口

本机已找到并真实执行 Windows x64 Intel IPPI DLL；现有 HMPPI 安装包为 Linux AArch64，FT 源码含 ARM NEON 依赖，不能假设这两者可在 Windows x64 直接运行。当前 WSL 未发现已安装发行版；不能把 WSL 当作已经可用的运行环境。ARM 两库的二进制、依赖、机器身份和实际调用仍须在目标 Runner 上重新核验；历史测试不构成本次结果。

本机结果来自 Windows Control 进程内的现有 Runner 执行器和 SQLite，使用用户指定的固定身份驱动及 DLL；结果文件摘要与 Runner 保存的摘要核对。网页显示指标、单库分析和下载记录，模型解释及可能原因单独标记为推断。新任务固定 Control 数据库和数据目录身份；旧记录若缺少身份不能自动补认。身份检查不等于跨资源 fencing。

一次新的 S5000C 临时 Runner 诊断已对同一 256 字节输入执行 FT 和 HMPPI，并用独立参考及 Windows Python 再核对；两库不一致数为 0。原始数据与运行事实见 `corepilot-data/precision-arm-diagnostic-1cb9f73466f34c528418748ead8ceabe/`。此诊断没有接入网页，也不是正式性能 Evidence；提交中断恢复、登记 ARM Runner 调度、三库汇总与分析仍需完成。

若维护者需要重新诊断，可在 Linux arm64 准备经过核对的驱动、两个库、加载器及其运行时文件，并在新目录执行：

```bash
node scripts/verify-precision-arm.mjs /absolute/corepilot/dist /absolute/new/diagnostic-directory /absolute/assets.json
```

`assets.json` 包含 `driver`、`ft`、`hmppi`、`loader` 四个 `{ "path": "绝对路径", "sha256": "小写 SHA-256" }`，`runtime_dir` 为绝对目录，`preloads` 为该目录中的文件名数组，`dependencies` 为上述格式的运行时文件清单；每个预加载库必须出现在清单中。目录必须不存在，当前只接受小端 Linux arm64。脚本在单机临时 Runner 上检查清单中所有文件的执行前后摘要，保存 `runner-facts.json`、输入、两份原始输出和 `summary.json`。它不检查未列入清单的所有动态依赖，也不证明系统级隔离；具体加载器、运行时和驱动 ABI 须由维护者先核实。

## 2026-11-12：Precision Agent MVP 真实浏览器闭环完成

- 已在 S5000C 登记 Runner 上受控切换到新 Runner release，保留原启动脚本备份和原 SQLite；健康检查返回 `store_identity_guard`、`exclusive_queue`、`resource_matrix`、`balanced_order_v1`，资源模式为 `REQUIRED`，实际工作区与登记机器一致。
- 真实浏览器任务 `245a0e4e-4a02-4e29-9fa5-106f59a51589` 先在 Windows 本机执行 Intel IPPI，再由同一任务调度 S5000C ARM Runner 执行 IPPI-FT 和 HMPPI；三库均使用输入摘要 `40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880`，三个输出摘要均为 `532d1d5d6d7cc915fd15d7d901ba62f22b7d7f187922ab4b98cc9d484b34c583`，组合摘要为 `6d8474e63457c33fd9bde383c8e9ed8b638e336f483a0cf0faed3c895c11d221`。
- 三个库分别与独立有符号 int8 → binary64 参考比较：每库 256 个元素，逐位不一致 0，最大绝对误差 0，最大相对误差 0，最大 ULP 0；ARM 命令状态、输入和保护区、输出长度、Base64、摘要及小端条件均通过核对。
- Agent 分析已基于三库真实事实生成并持久化，模型为 `deepseek-flash`，明确把事实与原因推测分开，并明确结果不构成性能 Evidence。原项目的 Mimo 配置余额不足，本次临时使用已有 DeepSeek 项目配置后立即恢复原 Mimo 配置；恢复后的项目配置仍为 Mimo。
- 浏览器证据：`corepilot-data/precision-browser-evidence-245a0e4e-4a02-4e29-9fa5-106f59a51589/browser-result.json`、`precision-three-library.png`、`precision-three-library.md`；其中包含三库结果、Agent 分析、任务身份和下载报告。
- 当前首版接口闭环状态：`ippiConvert_8s64f_C1R` 已完成；其余 11 个历史接口仍只保留映射和语义待核状态，不得在网页中执行。该任务仍是精度诊断，不改变正式性能门槛，也不声称三库整体或其他输入范围已通过。
## 2026-11-11：同一任务的跨环境汇总接线（IMPLEMENTED，待真实 ARM Runner 身份能力）

- Windows 本机结果读取时会检查同一任务下的 ARM 请求；ARM 成功后，将 Intel IPPI、IPPI-FT、HMPPI 三项结果按同一输入和独立有符号整数参考统一汇总。
- ARM Runner 结果在误差计算前必须通过驱动两个输出状态、输入和保护区未改变、固定 256 字节输入、两个 2048 字节输出、原始 Base64 规范化、输入/输出 SHA-256 和目标机小端检查。
- 三库汇总的分析记录按组合摘要命名并绑定，旧的单库分析不会覆盖新的三库分析；模型提示明确区分测量事实与原因推测，并禁止把诊断结果描述为性能 Evidence。
- 浏览器在 ARM 任务完成后刷新 Windows 任务结果，页面和下载报告展示各库逐位不一致、最大绝对误差、最大相对误差、ULP、输出摘要和 ARM 状态。
- 定向验证：`npm run typecheck`、`npm run build`、`npm run check:repo`、`git diff --check` 通过；精度/ARM 事实测试 9/9 通过；ARM 清单预检 Playwright 1/1 通过。
- 当前仍未标记完整 MVP 完成：登记的 S5000C Runner 仍缺少 `store_identity_guard`，所以正式网页 ARM 提交会安全拒绝；已有独立 ARM 诊断结果不能冒充同一网页任务的三库汇总。解除条件是部署并重新核对支持身份保护的新 Runner，再执行一次浏览器真实流程。
