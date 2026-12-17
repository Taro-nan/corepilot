# Phyopt

Phyopt 是一个面向 CPU 基础算法库的 Agent 优化工作台。它把源码仓库、执行机器、模型配置、优化任务、实时输出和结果总览集中在一个 Web 控制台中，通过 SSH 驱动执行机上的 `phy-agent-optimize` 完成批量函数优化。

当前版本：`v0.1.0`（首个公开版本）。项目仍在快速演进，接口、界面和数据结构可能变化。

## 功能

- **项目概览**：查看最新运行的项目信息、函数进度、平均加速比、优化结果分布、近期趋势和最近运行记录。
- **源码优化**：上传 `prompt.txt`，选择执行机器、源码仓库、分支、模型和 NUMA 配置，实时查看输出，支持中断和按剩余清单继续。
- **精度对比**：选择待测对象和对比库包，按 API 查看精度对比结果。
- **源码与库包**：登记源码仓库，上传和管理二进制库包，并查看远端 ELF 信息。
- **模型中心**：管理 OpenAI-compatible 模型配置。
- **执行机器**：登记 SSH 执行机及其访问配置。
- **用户管理**：管理员维护用户、角色和账号状态。

## 架构

```text
浏览器
  │ HTTP / SSE
Phyopt 控制端（Node.js + TypeScript + React + SQLite）
  │ SSH
执行服务器（Linux）
  ├─ 源码仓库
  ├─ phy-agent-optimize / uv / Python 环境
  ├─ 优化结果与 .final_optimized_* 产物
  └─ .phyopt-control/<attempt>/terminal-* 运行日志
```

控制端负责配置、任务记录、调度和状态同步，实际优化在执行服务器上运行。优化进程不依赖浏览器连接：关闭页面不会停止任务；只要控制端和执行服务器仍在运行，后台会继续同步状态。

完整的运行日志保存在执行服务器，控制端按需通过 SSH 读取并在详情页显示，不把完整日志写入控制端数据库。

## 环境要求

- 控制端：Node.js >= 22.19.0、npm 和现代浏览器。
- 执行机：可通过 SSH 访问的 Linux 主机，安装 `git`、`bash`、`python3`、`uv`、`numactl`，并配置好可运行的 `phy-agent-optimize` 环境。
- 源码仓库：包含 `phy_tests/` 目录，并具备读取和写入权限。
- 模型服务：可访问的 OpenAI-compatible API。

> 当前 `0.1.0` 中，执行机的默认目录、Python 环境激活脚本等路径集中定义在 `src/config/optrun-config.ts`。如果部署环境和开发环境路径不同，需要先修改这些默认值并重新构建。

## 快速开始

### 安装和构建

```bash
npm ci
npm run build
```

### 启动控制端

```bash
node dist/entry.js web --host 127.0.0.1 --port 4317 --data-dir ./phyopt-data
```

浏览器打开 `http://127.0.0.1:4317`。

首次启动会创建管理员账号：

- 用户名：`root`
- 初始密码：`root`

登录后请立即修改密码。管理员创建的用户首次登录时使用初始密码 `123456`，同样应在首次登录后修改。

### 接入模型和执行机器

1. 在「模型中心」添加一个 OpenAI-compatible 模型，填写基础地址、模型名和 API Key。
2. 在「执行机器」登记一台 Linux 执行机的 SSH 地址、用户名、端口和认证信息。
3. 在「源码与库包」登记源码仓库；如果使用库包对比，再上传对应的二进制库包。

### 创建源码优化

1. 打开「源码优化 → 新建优化」。
2. 选择执行机器、源码仓库、分支、模型、思考模式和 NUMA 分配方式。
3. 选择 `prompt.txt`。页面会读取文件中的「项目位置」，并与当前算法库源码路径进行比对。
4. 如果两者不一致，需要修改项目位置；也可以点击「使用当前算法库路径」自动填入。
5. 点击「上传并解析清单」。上传成功后，再点击「启动优化」。

`prompt.txt` 的头部格式示例：

```text
项目位置: /path/to/your/source-repository
机器名: S5000C
编译选项:
函数列表:
  -ippiSomeFunction: 优化要求
  -ippiAnotherFunction: 优化要求
```

「项目位置」必须是执行机上当前算法库源码仓库的实际路径，并且与页面选择的源码仓库一致。后端会在保存前把这一行改写为最终确认的路径；如果文件中没有这一行，会自动补上。当前清单解析以 `ippi*` 函数名为主。

### 运行详情、中断和继续

- 运行中：详情页显示实时运行输出。
- 已中断 / 已完成 / 失败：默认显示紧凑的运行摘要，历史日志按需点击「查看历史运行日志」加载。
- 中断后：如果执行机生成了 `prompt_remain.txt`，可以点击「继续（剩余清单）」。

继续操作会：

- 保持同一个运行 ID 和同一条优化记录
- 生成新的内部 attempt，启动新的 worker 和 `phy-agent-optimize` 进程
- 只处理剩余清单中的函数，界面进度从当前进度继续
- 剩余清单固定在：`<项目位置>/phy_tests/prompt_remain.txt`

中断或继续时，已成功优化的函数会从剩余清单中移除；失败的函数会保留下来继续重试。

### 项目概览

「项目概览」统计的是最近一次运行的数据，而不是把历史结果文件中的所有旧结果都算进来。

- **已优化函数**：最近一次运行中状态为有效的函数数。
- **平均加速比**：最近一次运行中有效结果的加速比几何平均值。
- **优化结果分布**：最近一次运行中已优化、优化失败和未处理函数的分布。
- **函数处理趋势**：最近一次运行按结果更新时间统计的近期累计处理数量。

数据来自执行机源码仓库下的 `phy_tests/optimize_results.json` 和 `phy_tests/function_failures.json`。

## 执行与数据位置

- 控制端数据目录：由启动参数 `--data-dir` 指定，默认示例为 `./phyopt-data`。
- 控制端数据目录包含 SQLite 数据库、登录会话密钥、模型凭据、源码仓库副本等运行数据，不应提交到 Git。
- 源码优化在远端执行机的源码仓库中运行。
- 远端运行日志：`<执行机工作目录>/.phyopt-control/<attempt>/terminal-*`。
- 剩余清单、优化结果和 `.final_optimized_*` 产物保存在远端源码仓库或项目位置下。
- NUMA 占用按节点判断；同一个节点不会并发启动两个源码优化，自动分配会选择空闲节点。
- 浏览器关闭后任务仍继续运行；控制端重启后会自动重新核对运行状态。

## 配置

常用环境变量：

| 变量 | 用途 |
| --- | --- |
| `PHYOPT_SECRET_KEY` | 浏览器会话签名密钥；未设置时自动生成并保存在数据目录 |
| `PHYOPT_SERVER_TOKEN` | 脚本访问控制 API 的 Bearer Token；监听非回环地址时必填 |
| `PHYOPT_SOURCE_ROOT` | 控制端源码仓库副本的存放目录 |
| `PHYOPT_ASSET_ROOT` | 控制端库包存储目录 |
| `PHYOPT_CATALOG_DIR` | 控制端 catalog 数据目录 |
| `PHYOPT_OPTRUN_TARGET` | 可选的 SSH 执行机注册，格式 `user@host:port` |
| `PHYOPT_OPTRUN_SSH_ASKPASS` | 可选的 SSH 密码认证辅助程序路径 |
| `PHYOPT_OPTRUN_SSH_ASKPASS_TARGET` | 使用上述密码认证辅助程序时匹配的执行机身份 |

Linux 部署示例见：

- `deploy/linux/phyopt.service`
- `deploy/linux/phyopt.env.example`
- `deploy/linux/nginx.conf.example`
- `deploy/linux/Caddyfile.example`

非回环地址监听需要设置 `PHYOPT_SERVER_TOKEN`；建议在反向代理后提供 HTTPS，并限制管理接口访问范围。

## 开发

```bash
npm ci
npm run build
npm run typecheck
npm run check:repo
npm test
npx playwright install chromium
npm run test:web
```

开发时：

```bash
npm run dev
npm run dev:web
```

- `npm run dev` 启动控制端。
- `npm run dev:web` 启动 Vite 前端开发服务器，前端默认监听 `127.0.0.1:5173` 并代理 `/v1` 到控制端 `127.0.0.1:4317`。

## 目录结构

```text
src/           控制端、执行器、存储和 HTTP API
web/           React 前端工作台
tests/         后端单元测试和测试辅助设施
web/tests/     浏览器端 Playwright 测试
deploy/        Linux systemd 和反向代理示例
scripts/       构建、检查和发布辅助脚本
```

## 当前限制

- 源码优化目前依赖 Linux 执行机、SSH、`phy-agent-optimize` 以及固定的执行环境路径；需要根据实际部署修改 `src/config/optrun-config.ts`。
- 当前 `prompt.txt` 的函数名约定以 `ippi*` 为主。
- `v0.1.0` 是首个公开版本，暂不保证接口和持久化格式的向后兼容性。

## 许可证

当前仓库尚未包含 LICENSE 文件。对外分发或再使用前，请先补充明确的许可证声明。
