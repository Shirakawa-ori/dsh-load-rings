# Server load rings

在输入框下方用三个环显示**运行 DSH 的那台机器**的 CPU、内存与 GPU 占用，
悬停（或触摸点按）看显存与精确数值。

## 为什么是服务端

浏览器页面本身无法读取服务端硬件。因此这个插件分成两半：

- **Host 半**（`index.js`）在 DSH 进程里采样本机资源，并注册一个只读路由
  `GET /api/plugin/dsh-load-rings/stats`。
- **Client 半**（`client.js`）在输入框下方轮询该路由并渲染。

所以无论是本机打开 `http://127.0.0.1:3080`，还是从另一台电脑访问同一个 DSH，
显示的都是**服务端**的数字。

## 显示内容

```
│  CPU ◯   RAM ◯   GPU ◯
```

三个环依次对应 CPU 利用率、内存占用与 GPU 利用率；环的形状与输入框
下方自带的上下文仪表一致。显存占用只在悬停面板里显示。悬停这一行会弹出精确数值：

```
主机      server-a
系统      linux/x64 · 16 核
CPU       42%
RAM       11.7/32.0G (37%)
GPU       12%
型号      NVIDIA GeForce RTX 4090
vRAM      3.2/24.0G (13%)
DSH 进程   512M
```

面板逐行对应：主机名、系统与核数、CPU 使用率、内存占用、GPU 使用率、显卡型号、
显存占用、DSH 进程 RSS。

占用达到 80% 时环转为琥珀色，95% 时转为红色；其余时间与上下文仪表同色。

## 采样口径

### CPU 与内存

- **CPU**：整机使用率。每秒取一次 `os.cpus()`，把各核的 `user/nice/sys/irq/idle`
  时间差分相加，用 `1 - idle/total` 算比例；结果保留一位小数并夹在 0..100。
- **内存**：`os.totalmem() - os.freemem()` 占 `os.totalmem()` 的比例。与
  `free` 命令一样，Linux 的 buffer/cache 计为已用。
- 面板里的「DSH 进程」是该 Node 进程的 RSS，只作参考，不参与环。

### Windows：GPU 利用率

数据源是系统自带的性能计数器，用常驻的 `typeperf` 每秒采样：

| 计数器 | 用途 |
| --- | --- |
| `GPU Engine(*)\Utilization Percentage` | 每个（进程，引擎）实例的忙碌比例 |
| `GPU Adapter Memory(*)\Dedicated Usage` | 独显显存占用 |
| `GPU Adapter Memory(*)\Shared Usage` | 共享显存占用 |

一个引擎会被多个进程共享，所以实例名里的 `pid_<n>_luid_..._phys_..._eng_<n>` 先按
`luid_phys_eng` 分组（丢掉 pid），把同组各进程的占用相加得到一个引擎的忙碌度，
再取最忙的那个引擎作为 GPU 利用率——这与任务管理器的思路一致。举例：两个进程各占
3D 引擎 40%，读到的是 80%（任务管理器同口径），而不是只取其中某个进程的 40%。

显存按适配器求和；只要独显占用大于 0 就用独显，否则用共享显存，并在面板标注
「共享」。适配器名称与显存容量从显示类注册表键读取，`idd|virtual|parsec|spacedesk|
remote` 之类的虚拟显示设备（远程桌面、投屏驱动）**既不参与命名也不计入容量**。

`typeperf` 在启动时固定列集合，所以每 30 秒重启一次以枚举新出现的实例；重启会带来
约 1 秒的空档。

### Linux：nvidia-smi

存在 `nvidia-smi` 时每 2 秒查询一次 `name, utilization.gpu, memory.used,
memory.total`；多卡时利用率取最忙的一张，显存按全部显卡求和。没有 `nvidia-smi`
时 GPU 两段不显示。

### 陈旧与失败

- 采样中断超过 15 秒（`STALE_AFTER_MS`）时，路由把 GPU 读数置空并带
  `gpuError: "stale"`，前端隐藏 GPU 环并在面板注明「GPU 数据已过期」，不会把
  旧值当成当前值。
- Windows 上 `typeperf` 不可用时带 `gpuError: "typeperf"`，面板显示「GPU 不可用」。
  这里同时覆盖三种原因：PDH 性能计数器库损坏或被组策略/优化工具禁用、计数器没有
  `GPU Engine` 实例，以及受限进程树拒绝启动子进程（`spawn` 同步抛 `EPERM`）。
  排查步骤见 [README 的故障排除](../README.md#故障排除)。
- 浏览器拉取失败（服务端未响应）时保留最后一次读数、整行变淡，恢复后自动刷新。
- 读数是错误码而不是英文句子，因此面板文案跟随界面语言。

## 路由响应

`GET /api/plugin/dsh-load-rings/stats`（只读，`no-store`）：

```json
{
  "host": { "hostname": "server-a", "platform": "win32", "arch": "x64", "cpus": 16 },
  "cpu": { "usage": 42.3 },
  "mem": { "totalBytes": 34359738368, "freeBytes": 21642608640, "usedBytes": 12717129728, "usage": 37 },
  "gpu": {
    "source": "windows-perfcounter",
    "name": "NVIDIA GeForce RTX 4090",
    "usage": 12.5,
    "vramUsedBytes": 3435973836,
    "vramTotalBytes": 25769803776,
    "vramShared": false,
    "sampledAt": 1765272003123
  },
  "gpuError": null,
  "process": { "rssBytes": 536870912 },
  "sampledAt": 1765272004000
}
```

- `gpu.sampledAt` 是这条读数到达的时间，`sampledAt` 是这份快照的序列化时间；
  前者可能比后者旧（GPU 每秒一条，CPU 每秒一条）。
- `gpuError` 为 `null` / `"typeperf"` / `"stale"`。
- 没有 GPU 数据源时 `gpu` 为 `null`、`gpuError` 为 `null`，前端整体隐藏 GPU 段。
- 准入由 DSH 决定：插件注册路由时不传 `auth`，因此跟随 DSH 的默认策略——0.2.2-rc.2
  起为 `required`，未认证请求得到 401，浏览器端已登录时同源轮询得到 200。

## 平台支持

| 平台 | CPU / 内存 | GPU / 显存 |
| --- | --- | --- |
| Windows | 支持 | 支持（系统性能计数器） |
| Linux | 支持 | `nvidia-smi` 存在时支持 |
| macOS | 支持 | 暂不支持（GPU 段自动隐藏） |

`engines.dsh` 只声明最低版本 `>=0.2.2-alpha.2`，不设上界：0.2、0.3 及其后的版本
（含预发布）都接受，新版本 DSH 发布时不会被版本声明挡在门外。在 `0.3.0-rc.1` 上
核对过宿主 `webServer.register`、`conversation.composer.dock` slot 与 locale 接口，
代码无需改动。

## 已知限制

- 采样周期：CPU 1 秒、GPU 1 秒（Host 内部），浏览器每 2 秒拉取一次，页面隐藏时暂停
  轮询。用于观察趋势，不适合计费。
- GPU 口径与任务管理器同思路，但实例命名、多显卡、驱动差异下可能有几个百分点出入；
  需要精确对齐时请以任务管理器为准。
- Windows 计数器每 30 秒重新枚举实例列表，新启动进程的 GPU 活动最多延迟 30 秒出现。
- 该路由只读、只返回资源占用，不含会话内容；但它**不额外鉴权**，准入与暴露面都继承
  DSH Web 服务本身（默认要求已登录，见「路由响应」）。如果把 DSH 绑定到公网地址，
  请自行用反向代理或网络层做访问控制。
- 数据来自宿主机的实时采样，不做历史留存。

## 开发

提交前运行 `npm run check`，它会依次：

1. 扫描工作区，拦截真实主机名、用户名、绝对路径、IP、令牌与图片文本元数据；
2. 用假 ctx 挂载路由并真实请求一次，校验 Client 依赖的 JSON 契约。

`scripts/hooks/pre-commit` 会自动执行这两步；用
`git config core.hooksPath scripts/hooks` 启用。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半：采样、GPU 数据源、`/api/plugin/.../stats` 路由 |
| `client.js` | Client 半：三个环、悬停/点按面板、i18n 词典 |
| `cordis.patch.yml` | 插件 bundle 的加载补丁 |
| `locale/*.json` | 插件市场的标题/描述元数据 |
| `scripts/` | 检查脚本（隐私、Host 路由冒烟）与 pre-commit 钩子 |
