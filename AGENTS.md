# AGENTS.md

给在本仓库工作的 agent 与开发者的操作手册。改代码前先读这里；它与
[README](README.md)（用户视角）和 [docs/DETAIL.md](docs/DETAIL.md)（实现细节）互补。

## 这个仓库是什么

DSH（DeepSeek Harness）插件：在输入框下方用三个环显示 **运行 DSH 的那台机器** 的
CPU、内存、GPU 占用，悬停/点按看显存与精确值。仓库是插件的全部源码，没有构建步骤，
没有运行时依赖。

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 半：采样、GPU 数据源、只读路由 |
| `client.js` | Client 半：浏览器里渲染三个环与面板，含 i18n 词典 |
| `scripts/check-privacy.mjs` | 提交前的隐私/脱敏检查 |
| `scripts/smoke.mjs` | Host 路由冒烟检查（假 ctx + 真实请求） |
| `scripts/badges.mjs` | 生成 README 的圆环徽章（npm/license/stars/downloads） |
| `scripts/hooks/pre-commit` | 提交时自动跑上面两个检查 |
| `.agent-workspace/` | 中间产物目录（临时脚本、抓样、截图、草稿），被 git 忽略 |
| `cordis.patch.yml` | bundle 加载补丁 |
| `locale/*.json` | 插件市场元数据（标题/描述/详情链接） |
| `screenshots.json` | 商店/目录的截图清单（仓库内相对路径的数组），随包发布 |
| `docs/DETAIL.md` | 实现细节（口径、路由、错误码） |
| `assets/` | 示意图与图标（必须是 mock 数据） |

## 架构与数据流

```
DSH host process
  index.js  ── CpuSampler (1s)          ─┐
            ── WindowsGpuSampler / NvidiaGpuSampler ─┤→ createGpuState()
            ── readGpu(): 陈旧判定                  │
            ── GET /api/plugin/dsh-load-rings/stats ┘
                                  │  JSON (no-store)
                                  ▼
browser (client.js)
  useStats() 每 2s 轮询；页面隐藏暂停；5s 超时
  Sysmon → 三个 Ring + hover/tap 面板
```

- **为什么分两半**：浏览器读不到服务端硬件，所以采样必须在 Host 进程里做，浏览器
  只轮询结果；远程访问时看到的是服务端，不是访客自己的机器。
- **GPU 数据源**：Windows 走系统性能计数器（`typeperf` 常驻，`-si 1`）；Linux 走
  `nvidia-smi`；macOS 没有数据源，GPU 段隐藏。
- **GPU 利用率口径**：把同一引擎上各进程的占用按 `luid_phys_eng` 分组求和，再取最忙
  的引擎（等价于任务管理器思路）。显存按适配器求和，独显优先，否则用共享显存。
- **虚拟显示适配器**（远程桌面/投屏驱动）既不能命名 GPU 也不能计入显存总量。
- **陈旧**：GPU 读数超过 15 秒没更新就置空并给 `gpuError: "stale"`，前端隐藏
  GPU 环，不把旧值当当前值。
- **布局**：条款挂在 `conversation.composer.dock`，`order: 4`；根元素 `order: 1`
  是为了排在内置的 ContextMeter（dock 的最后一个直接子节点，不是 slot）之后。

## 路由契约

`GET /api/plugin/dsh-load-rings/stats`，只读，`cache-control: no-store`。

| 字段 | 含义 |
| --- | --- |
| `host` | hostname / platform / arch / 逻辑核数 |
| `cpu.usage` | 整机使用率，0–100，一位小数 |
| `mem` | total/free/used 字节 + usage 百分比 |
| `gpu` | `{ source, name, usage, vramUsedBytes, vramTotalBytes, vramShared, sampledAt }` 或 `null` |
| `gpuError` | `null` / `"typeperf"` / `"stale"` |
| `process.rssBytes` | 本进程 RSS，仅供面板展示 |
| `sampledAt` | 快照序列化时刻 |

改字段必须同步三处：`index.js` 的 `snapshot()`、`client.js` 的渲染、`DETAIL.md` 的
示例。路由路径在 `index.js` 与 `client.js` 各有一份字符串，改一端必须改另一端。

## 代码规范

- 风格：2 空格缩进、单引号、**不写分号**、尾逗号，`const` 优先。
- Host 是普通 Node ESM；Client 是 `window.__ModuleLoader__.load({ factory })` 的
  模块工厂，用 `require('react')`，**不要用 JSX**（没有构建步骤）。
- **不要引入依赖或构建/打包步骤**；能用标准库就用标准库。
- 注释解释 *为什么*，代码注释用英文；文档以中文为主（README 另有 en/ja 译本，见下条）。
- 所有进 UI 的数字先 clamp（0–100、显存百分比）；采样计时器一律 `.unref()`。
- 子进程必须 `try/catch`：受限进程树里 `spawn`/`execFile` 会**同步抛** `EPERM`
  （已在 `index.js` 遇到并处理），失败要降级为「该段隐藏/报错」，不能拖垮宿主。
- 子进程输出按行缓冲，并限制缓冲上限（防止不换行的输出撑爆内存）。
- 新增文案：`client.js` 的 `en/zh/ja` 三份词典必须同时加；`locale/*.json` 只放
  插件市场元数据。`t('key')` 用到的键必须存在于三份词典，三份键集合保持一致。
- **README 三语同步**：`README.md`（中文，默认）、`README.en.md`（English）、
  `README.ja.md`（日本語）内容一一对应；改一份就同步另外两份，顶部语言切换行保持
  一致（当前语言用纯文本，其余做链接），文内锚点按各自语言的标题写。

## 中间产出目录

仓库根目录的 `.agent-workspace/` 是 agent 与开发者的工作区，**一切中间产物都放这里**：

- 临时脚本、探针、一次性验证代码；
- 抓样文件（typeperf / nvidia-smi 输出、JSON 快照）、日志；
- 截图、录屏、图示草稿；
- 未完成的文档草稿、试验性补丁。

约定：

1. 中间产物只写进 `.agent-workspace/`，不要散落在仓库根目录或源码目录。
2. 该目录已加入 `.gitignore`，**不提交**，也不写进 `package.json` 的 `files`。
3. 隐私检查会跳过此目录（因为不会入库）；但**最终交付物不能只放在这里**——要进库的
   内容必须移回源码/文档目录，再重新跑检查。
4. 建议按 `YYYY-MM-DD-<主题>/` 分子目录，便于区分多次任务。
5. 任务结束前清理不需要的文件；`git status` 里不应出现该目录（已被忽略）。

## 安全护栏（必须遵守）

1. **只读、最小暴露**：路由只返回上表列出的负载数字。禁止新增写入、会话内容、
   环境变量、命令行、进程列表、用户名、磁盘路径等任何额外信息。
2. **不做遥测**：不收集、不上报、不落盘任何数据；日志里不要输出主机标识。
3. **不新增鉴权假设**：该路由继承 DSH Web 的暴露面，README 已声明；不要以为它
   是私有的，也不要加「安全靠前端」的逻辑。
4. **命令面固定**：`typeperf` / `nvidia-smi` 的参数是常量，不接受任何外部输入。
5. **数值护栏**：CPU/GPU/内存/显存比例必须 clamp；陈旧读数必须隐藏；采样频率与
   子进程生命周期（重启/停止）保持不变，除非有充分理由并同步更新文档。
6. **隐私**：不要提交真实主机名、用户名、邮箱、绝对路径、IP、令牌、密钥；
   截图与示意图必须是 mock 数据（见 `assets/diagram.png` 的「示意图」标注），
   PNG 不能带文本元数据。
7. **提交前门禁**：`npm run check` 必须通过（隐私 + 路由冒烟）；钩子位于
   `scripts/hooks/pre-commit`，首次运行 `git config core.hooksPath scripts/hooks`
   启用。

## 提交前检查清单

1. `npm run check` —— 隐私检查 + Host 路由冒烟全绿。
2. 看图：新增或替换的图片是否包含真实主机名、路径、头像、会话内容或真实读数；
   换掉示意图时同步 `screenshots.json` 里的条目。
3. 文档同步：README 三份语言版本 / docs/DETAIL.md / 路由示例 / 错误码 /
   版本号（semver）/ `engines.dsh`（换了 DSH 版本后要重新核对并放宽范围）。
4. 不提交 `node_modules/`、`.agents/`、`.agent-workspace/`、临时文件与本地探针脚本；
   中间产物只放在 `.agent-workspace/`（已被忽略）。
5. 提交信息用 Conventional Commits 风格（`feat:` / `fix:` / `docs:` / `chore:`）。

## 常见坑

- **`order: 1`** 依赖 composer dock 的 flex 结构；ContextMeter 是直接子节点而非
  slot，所以插件只能靠 CSS `order` 排到它右边。
- **typeperf 列集合在启动时固定**，所以每 30 秒重启一次重新枚举实例；新进程的 GPU
  活动最多延迟 30 秒出现，重启本身有约 1 秒空档。
- **显存 total 可能为 null**（核显/虚拟适配器不报 `qwMemorySize`）：面板只显示已用
  容量并标注「共享」。
- **`Response.json` 需要 Node ≥ 22**；`useSyncExternalStore` 需要 React ≥ 18。
- **本地隐私检查会扫工作区**（`.agent-workspace/` 除外）：新增文档里出现本机路径/
  主机名会直接被拦下，属预期。
- **改采样逻辑**时同时看 `readGpu()` 的陈旧分支与 DETAIL 的口径说明，别让
  `gpuError` 语义漂移。
- **`engines.dsh` 是硬门槛**：范围不含运行版本时 DSH 会拒绝加载整个 bundle，行在
  插件列表里显示 `incompatible-version`。这里只写最低版本（`>=0.2.2-alpha.2`），
  **不设上界**，否则新版本 DSH 一发布就会被声明挡掉；升到新版本时重新核对兼容性，
  真遇到不兼容的接口再提高最低版本。
- **路由准入随 DSH 变**：`webServer.register` 从 0.2.2-rc.2 起默认 `auth: 'required'`，
  插件不写 `auth` 就跟随 DSH 默认策略；未登录探测得到 401 属正常，不要据此判断路由
  没注册。
