[English](README.en.md) | [日本語](README.ja.md) | 中文

# dsh-load-rings

[![npm](assets/badges/npm.svg)](https://www.npmjs.com/package/dsh-load-rings)
[![license](assets/badges/license.svg)](LICENSE)
[![stars](assets/badges/stars.svg)](https://github.com/Shirakawa-ori/dsh-load-rings)
[![downloads](assets/badges/downloads.svg)](https://www.npmjs.com/package/dsh-load-rings)

DeepSeek Harness 的服务端硬件负载环：在输入框下方用三个环显示 **运行 DSH 的那台机器** 的
CPU、内存与 GPU 占用；鼠标悬停（或触摸点按）可看显存与精确数值。

![三个环与悬停面板示意图](assets/diagram.png)

## 为什么是服务端

浏览器页面读不到服务端硬件。所以这个插件分成两半：

- **Host 半**（`index.js`）在 DSH 进程内采样宿主机，注册一个只读路由
  `GET /api/plugin/dsh-load-rings/stats`；
- **Client 半**（`client.js`）在输入框下方轮询该路由并渲染。

因此无论从本机打开 `http://127.0.0.1:3080`，还是从另一台电脑访问同一个 DSH，
看到的都是**服务端**的数字，而不是浏览者自己电脑的。

## 显示内容

```
│  CPU ◯   RAM ◯   GPU ◯
```

三个环依次对应 CPU 利用率、内存占用与 GPU 利用率，环的形状与输入框下方
自带的上下文仪表一致（14px、2px 线宽、同色）。显存占用只在悬停面板里显示。

悬停这一行会弹出精确读数：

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

- GPU 行是使用率，显卡型号单独一行，显存占用在 vRAM 行。
- 占用 ≥80% 时环转琥珀色，≥95% 转红；其余时间与上下文仪表同色。
- 显存只在悬停面板里显示；无法确定上限时（核显共享显存、虚拟显示设备）只显示已用
  容量并标注「共享」。
- 采样中断超过 15 秒时隐藏 GPU 环，面板注明「GPU 数据已过期」，不会把旧读数
  当成当前值。

## 平台支持

| 平台 | CPU / 内存 | GPU / 显存 |
| --- | --- | --- |
| Windows | 支持 | 支持，走系统自带的 GPU 性能计数器，**不需要 CUDA 或 NVIDIA 驱动**，Intel / AMD / NVIDIA 通用 |
| Linux | 支持 | 存在 `nvidia-smi` 时支持 |
| macOS | 支持 | 暂不支持，GPU 两段自动隐藏 |

没有可用的 GPU 数据源时，GPU 与显存不显示，其余照常工作；原因排查见
[故障排除](#故障排除)。

## 安装

从 npm 安装：

```bash
dsh plugin --profile web add dsh-load-rings
```

也可以从仓库直接安装：

```bash
dsh plugin --profile web add github:Shirakawa-ori/dsh-load-rings
```

或使用仓库地址：

```bash
dsh plugin --profile web add https://github.com/Shirakawa-ori/dsh-load-rings
```

安装后重启 `dsh web`，任意会话的输入框下方会出现这一行。

## 卸载

```bash
dsh plugin --profile web remove dsh-load-rings
```

`remove` 会同时移除 profile 的依赖与对应的层；之后重启 `dsh web` 即可。
如果当初是从仓库安装的，把包名换成 `github:Shirakawa-ori/dsh-load-rings` 或仓库
地址即可。

## 实现说明

- CPU 与内存来自 Node 的 `os` 模块，按核心时间差分计算，1 秒采样。
- Windows 的 GPU 数据来自 `typeperf` 常驻采样的系统性能计数器
  （`GPU Engine` / `GPU Adapter Memory`），30 秒重新枚举一次实例列表；
  利用率按「同一引擎上各进程占用之和」聚合后取最忙的引擎，详见
  [实现细节](docs/DETAIL.md)。
- Linux 走 `nvidia-smi`，多卡时取最忙的一张，显存按全部显卡求和。
- 浏览端每 2 秒拉取一次，页面不可见时暂停轮询，单次请求 5 秒超时；拉取失败时保留
  最后一次读数并整行变淡。
- 不收集、不上报任何数据；路由只返回资源读数。

## 已知限制

- 路由是只读的，但**不额外鉴权**：准入跟随 DSH Web 服务本身的默认策略，未登录请求
  得到 401 而不是数据。若要对外暴露，请自行在反向代理或网络层做访问控制。
- 采集周期为秒级，用于观察趋势而非精确计费。
- GPU 口径与任务管理器同思路（最忙引擎），但驱动实例命名、多显卡等情况下可能有
  几个百分点的出入；Windows 计数器每 30 秒重新枚举实例，新进程的 GPU 活动最多延迟
  30 秒出现。

## 故障排除

### GPU 环不见了，面板显示「GPU 不可用」

Windows 上的 GPU 读数全部来自系统性能计数器（PDH）。**PDH 坏了或被禁用时
`typeperf` 拉不起计数器，GPU 段就会整段消失**——但 CPU 与 RAM 照常显示，因为它们
来自 Node 的 `os` 模块，和计数器无关。

症状：只剩两个环；悬停面板的 GPU 行写着「GPU 不可用」；路由返回
`gpu: null` 且 `gpuError: "typeperf"`。

先确认是计数器本身的问题，而不是插件：

```powershell
typeperf "\GPU Engine(*)\Utilization Percentage" -sc 1
```

正常会打印表头加一行数据。如果报 `No valid counters` /「找不到有效的计数器」，
就是 PDH 坏了。常见的三种情况：

- **性能计数器被关掉**：优化工具或组策略会写
  `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Perflib` 下的
  `Disable Performance Counters`，存在且不为 0 即禁用；删掉这个值或置 0。
- **计数器库损坏**：以管理员身份运行 `lodctr /R` 重建（必要时再跑一次），
  再试 `winmgmt /resyncperf`，然后重启系统。
- **进程无法启动子进程**：DSH 跑在受限进程树（服务账户、某些沙箱）里时，
  `typeperf` 会被直接拒绝启动，表现完全相同。

修好后**不需要重启 DSH**：插件每 30 秒会重新拉起一次 `typeperf`，读数会自己回来。
如果 `typeperf` 手动跑得通、这里却仍然没有 GPU，请带上路由返回的 JSON
（`GET /api/plugin/dsh-load-rings/stats`）提 issue。

## 开发

```bash
npm run check   # 隐私脱敏 + Host 路由冒烟；pre-commit 钩子会自动执行
npm run badges  # 刷新 README 的圆环徽章（npm / license / stars / downloads）
```

## License

[WTFPL](LICENSE) — Do What The Fuck You Want To Public License, Version 2。

你爱干啥干啥：可以随意使用、修改、分发、闭源或商用，不需要署名，也不附带任何担保。
