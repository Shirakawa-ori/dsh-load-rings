English | [日本語](README.ja.md) | [中文](README.md)

# dsh-load-rings

[![npm](assets/badges/npm.svg)](https://www.npmjs.com/package/dsh-load-rings)
[![license](assets/badges/license.svg)](LICENSE)
[![stars](assets/badges/stars.svg)](https://github.com/Shirakawa-ori/dsh-load-rings)
[![downloads](assets/badges/downloads.svg)](https://www.npmjs.com/package/dsh-load-rings)

Server-side hardware load rings for DeepSeek Harness: three rings under the composer show
the CPU, memory and GPU usage of **the machine that runs DSH**; hover (or tap, on touch) for
VRAM and exact figures.

![The three rings and the hover panel](assets/diagram.png)

## Why the server side

A browser page cannot read the hardware of the server. So the plugin comes in two halves:

- the **Host half** (`index.js`) samples the host inside the DSH process and registers one
  read-only route, `GET /api/plugin/dsh-load-rings/stats`;
- the **Client half** (`client.js`) polls that route and renders the line under the composer.

So whether you open `http://127.0.0.1:3080` locally or reach the same DSH from another
computer, you see the **server's** numbers, not those of the visitor's own machine.

## What it shows

```
│  CPU ◯   RAM ◯   GPU ◯
```

The three rings stand for CPU utilisation, memory usage and GPU utilisation, drawn like the
context meter that already sits under the composer (14px, 2px stroke, same colours). VRAM
appears in the hover panel only.

Hovering the line opens the exact figures:

```
Host         server-a
System       linux/x64 · 16 cores
CPU          42%
RAM          11.7/32.0G (37%)
GPU          12%
Model        NVIDIA GeForce RTX 4090
vRAM         3.2/24.0G (13%)
DSH process  512M
```

- The GPU row is utilisation; the card model gets its own row and VRAM lives in the vRAM row.
- From 80% a ring turns amber, from 95% red; otherwise it keeps the context meter's colour.
- VRAM shows in the hover panel only; when the total is unknown (shared memory on integrated
  GPUs, virtual display adapters) only the used amount appears, marked "shared".
- After 15 seconds without a reading the GPU ring hides and the panel says "GPU reading
  stale", rather than presenting the old number as current.

## Platform support

| Platform | CPU / memory | GPU / VRAM |
| --- | --- | --- |
| Windows | Supported | Supported through the built-in GPU performance counters — **no CUDA or NVIDIA driver needed**, Intel / AMD / NVIDIA alike |
| Linux | Supported | Supported when `nvidia-smi` is present |
| macOS | Supported | Not yet; the GPU sections hide automatically |

With no usable GPU data source, GPU and VRAM stay hidden and everything else keeps working;
see [Troubleshooting](#troubleshooting) for the reasons.

## Installation

From npm:

```bash
dsh plugin --profile web add dsh-load-rings
```

Or straight from the repository:

```bash
dsh plugin --profile web add github:Shirakawa-ori/dsh-load-rings
```

Or through the repository URL:

```bash
dsh plugin --profile web add https://github.com/Shirakawa-ori/dsh-load-rings
```

Restart `dsh web` after installing, and the line appears under the composer of any session.

## Uninstall

```bash
dsh plugin --profile web remove dsh-load-rings
```

`remove` drops both the profile dependency and the layer it installed; restart `dsh web`
afterwards. If you installed from the repository, pass `github:Shirakawa-ori/dsh-load-rings`
or the repository URL instead of the package name.

## How it works

- CPU and memory come from Node's `os` module, computed from per-core time deltas and
  sampled once a second.
- On Windows the GPU data comes from the system performance counters (`GPU Engine` /
  `GPU Adapter Memory`), sampled by a long-running `typeperf` whose instance list is
  re-enumerated every 30 seconds. Utilisation sums the processes of one engine and takes the
  busiest engine; see the [implementation details](docs/DETAIL.md) (in Chinese).
- On Linux it uses `nvidia-smi`, takes the busiest card and sums VRAM across all cards.
- The browser polls every 2 seconds, pauses while the page is hidden and times out after 5
  seconds; on failure it keeps the last reading and fades the whole line.
- Nothing is collected or reported anywhere; the route returns resource readings only.

## Known limitations

- The route is read-only but adds **no authentication of its own**: admission follows the
  DSH Web service default, so an unauthenticated request gets a 401 instead of data. If you
  expose DSH publicly, add access control in a reverse proxy or at the network layer.
- Sampling is per second, for observing trends rather than billing-grade numbers.
- The GPU figure follows the Task Manager idea (busiest engine) but may differ by a few
  points depending on driver instance naming and multiple GPUs; the Windows counters
  re-enumerate instances every 30 seconds, so GPU activity of a newly started process may
  take up to 30 seconds to appear.

## Troubleshooting

### The GPU ring is gone and the panel says "GPU unavailable"

On Windows every GPU figure comes from the system performance counters (PDH). **When PDH is
broken or disabled, `typeperf` cannot bring the counters up and the whole GPU section
disappears** — CPU and RAM keep working, because they come from Node's `os` module and never
touch the counters.

Symptoms: only two rings left; the GPU row of the hover panel reads "GPU unavailable"; the
route returns `gpu: null` with `gpuError: "typeperf"`.

First check whether the counters themselves are broken rather than the plugin:

```powershell
typeperf "\GPU Engine(*)\Utilization Percentage" -sc 1
```

Normally it prints a header and one data row. If it reports `No valid counters`, PDH is
broken. Three common causes:

- **Performance counters were switched off**: tuning tools or Group Policy write
  `Disable Performance Counters` under
  `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Perflib`; a value that exists and is not
  0 disables them. Delete it, or set it to 0.
- **The counter library is corrupted**: run `lodctr /R` as administrator to rebuild it (a
  second time if needed), then try `winmgmt /resyncperf`, and reboot.
- **The process cannot start children**: when DSH runs in a restricted process tree (service
  account, some sandboxes), `typeperf` is refused outright and the symptoms are identical.

No DSH restart is needed after a fix: the plugin relaunches `typeperf` every 30 seconds, so
readings come back on their own. If `typeperf` works by hand and this plugin still shows no
GPU, open an issue with the JSON the route returns
(`GET /api/plugin/dsh-load-rings/stats`).

## Development

```bash
npm run check   # privacy scan + host route smoke test; the pre-commit hook runs them too
npm run badges  # refresh the README ring badges (npm / license / stars / downloads)
```

## License

[WTFPL](LICENSE) — Do What The Fuck You Want To Public License, Version 2.

Do whatever you want: use, modify, redistribute, keep it closed-source or sell it, without
attribution and without any warranty.
