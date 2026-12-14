[English](README.en.md) | 日本語 | [中文](README.md)

# dsh-load-rings

[![npm](assets/badges/npm.svg)](https://www.npmjs.com/package/dsh-load-rings)
[![license](assets/badges/license.svg)](LICENSE)
[![stars](assets/badges/stars.svg)](https://github.com/Shirakawa-ori/dsh-load-rings)
[![downloads](assets/badges/downloads.svg)](https://www.npmjs.com/package/dsh-load-rings)

DeepSeek Harness のサーバー側ハードウェア負荷リング。入力欄の下に **DSH を動かしている
マシン** の CPU・メモリ・GPU 使用率を 3 つのリングで表示します。ホバー（タッチではタップ）
すると VRAM と正確な数値が見られます。

![3 つのリングとホバーパネル](assets/diagram.png)

## なぜサーバー側なのか

ブラウザのページからはサーバーのハードウェアを読めません。そこでこのプラグインは
2 つの半分に分かれています。

- **Host 半**（`index.js`）は DSH プロセスの中でホストをサンプリングし、読み取り専用の
  ルート `GET /api/plugin/dsh-load-rings/stats` を 1 本だけ登録します。
- **Client 半**（`client.js`）はそのルートをポーリングして、入力欄の下に描画します。

そのため、ローカルで `http://127.0.0.1:3080` を開いても、別のパソコンから同じ DSH に
アクセスしても、表示されるのは**サーバー**の数値です。見ている人のマシンの数値では
ありません。

## 表示内容

```
│  CPU ◯   RAM ◯   GPU ◯
```

3 つのリングはそれぞれ CPU 使用率・メモリ使用率・GPU 使用率で、入力欄の下にもともと
あるコンテキストメーターと同じ形（14px、線幅 2px、同系色）で描いています。VRAM は
ホバーパネルにだけ出ます。

行にホバーすると正確な数値が開きます。

```
ホスト       server-a
システム     linux/x64 · 16 コア
CPU          42%
RAM          11.7/32.0G (37%)
GPU          12%
型番         NVIDIA GeForce RTX 4090
vRAM         3.2/24.0G (13%)
DSH プロセス 512M
```

- GPU の行は使用率、型番は独立した行、VRAM は vRAM の行に出ます。
- 使用率が 80% 以上でリングが琥珀色、95% 以上で赤になります。それ以外はコンテキスト
  メーターと同じ色です。
- VRAM はホバーパネルにだけ表示します。上限が分からないとき（内蔵 GPU の共有メモリ、
  仮想ディスプレイアダプタ）は使用量だけを「共有」と添えて表示します。
- 15 秒以上サンプリングが途切れると GPU リングを隠し、パネルに「GPU データが古い」と
  出します。古い値を現在値として見せることはしません。

## 対応プラットフォーム

| プラットフォーム | CPU / メモリ | GPU / VRAM |
| --- | --- | --- |
| Windows | 対応 | 対応。システム標準の GPU パフォーマンスカウンターを使用し、**CUDA も NVIDIA ドライバも不要**。Intel / AMD / NVIDIA すべて可 |
| Linux | 対応 | `nvidia-smi` がある場合に対応 |
| macOS | 対応 | 未対応。GPU の 2 行は自動的に隠れます |

使える GPU データソースがない場合、GPU と VRAM は表示されず、それ以外は通常どおり
動きます。原因の調べ方は[トラブルシューティング](#トラブルシューティング)を参照して
ください。

## インストール

npm から:

```bash
dsh plugin --profile web add dsh-load-rings
```

リポジトリから直接:

```bash
dsh plugin --profile web add github:Shirakawa-ori/dsh-load-rings
```

リポジトリの URL を使う場合:

```bash
dsh plugin --profile web add https://github.com/Shirakawa-ori/dsh-load-rings
```

インストール後に `dsh web` を再起動すると、どのセッションでも入力欄の下にこの行が
現れます。

## アンインストール

```bash
dsh plugin --profile web remove dsh-load-rings
```

`remove` は profile の依存と、それに対応するレイヤーの両方を外します。そのあと
`dsh web` を再起動してください。リポジトリから入れた場合は、パッケージ名の代わりに
`github:Shirakawa-ori/dsh-load-rings` かリポジトリの URL を指定します。

## 実装の説明

- CPU とメモリは Node の `os` モジュールから取得し、コアごとの時間の差分で 1 秒ごとに
  計算します。
- Windows の GPU データは、常駐する `typeperf` がサンプリングするシステムの
  パフォーマンスカウンター（`GPU Engine` / `GPU Adapter Memory`）から取ります。インスタンス
  一覧は 30 秒ごとに取り直します。使用率は同じエンジン上の各プロセスの合計を取り、
  もっとも忙しいエンジンを採用します。詳しくは[実装の詳細](docs/DETAIL.md)（中国語）を
  参照してください。
- Linux では `nvidia-smi` を使い、複数枚あるときはもっとも忙しい 1 枚を採用、VRAM は
  すべてのカードの合計です。
- ブラウザ側は 2 秒ごとに取得し、ページが非表示の間は停止、1 回の取得は 5 秒でタイム
  アウトします。取得に失敗したときは最後の数値を残し、行全体を薄く表示します。
- データの収集や送信は一切行いません。ルートが返すのはリソースの数値だけです。

## 既知の制限

- ルートは読み取り専用ですが、**独自の認証は追加していません**。准入（アクセス可否）は
  DSH Web サービス自体の既定に従うため、未ログインのリクエストにはデータではなく 401
  が返ります。DSH を外部に公開する場合は、リバースプロキシかネットワーク層でアクセス
  制御をかけてください。
- サンプリングは秒単位で、傾向を見るためのものです。課金用途の精度はありません。
- GPU の数値はタスクマネージャーと同じ考え方（もっとも忙しいエンジン）ですが、ドライバ
  のインスタンス名や複数 GPU の状況によって数ポイントの差が出ます。Windows の
  カウンターは 30 秒ごとにインスタンスを取り直すため、新しく起動したプロセスの GPU
  活動は最大 30 秒遅れて現れます。

## トラブルシューティング

### GPU のリングが消え、パネルに「GPU を取得できません」と出る

Windows の GPU の数値は、すべてシステムのパフォーマンスカウンター（PDH）から取って
います。**PDH が壊れている、または無効にされていると `typeperf` がカウンターを起動
できず、GPU の表示がまるごと消えます**。CPU と RAM は Node の `os` モジュール由来で
カウンターを使わないため、そのまま表示されます。

症状: リングが 2 つだけになる。ホバーパネルの GPU 行が「GPU を取得できません」になる。
ルートが `gpu: null` と `gpuError: "typeperf"` を返す。

プラグインではなくカウンター自体の問題かを、まず確認します。

```powershell
typeperf "\GPU Engine(*)\Utilization Percentage" -sc 1
```

正常ならヘッダーと 1 行のデータが表示されます。`No valid counters`（有効なカウンターが
ありません）と出れば PDH が壊れています。よくある原因は 3 つです。

- **パフォーマンスカウンターが無効化されている**: 最適化ツールやグループポリシーが
  `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Perflib` の下に
  `Disable Performance Counters` を書き込みます。値が存在して 0 以外なら無効です。
  この値を削除するか 0 にしてください。
- **カウンターライブラリが壊れている**: 管理者として `lodctr /R` を実行して再構築します
  （必要ならもう一度）。続けて `winmgmt /resyncperf` を試し、システムを再起動します。
- **子プロセスを起動できない**: DSH が制限されたプロセスツリー（サービスアカウント、
  一部のサンドボックス）で動いていると、`typeperf` の起動自体が拒否され、症状は同じに
  なります。

直したあと **DSH の再起動は不要**です。プラグインは 30 秒ごとに `typeperf` を起動し
直すので、数値は自然に戻ります。手動で `typeperf` が動くのにここだけ GPU が出ない
場合は、ルートが返す JSON（`GET /api/plugin/dsh-load-rings/stats`）を添えて issue を
立ててください。

## 開発

```bash
npm run check   # プライバシー検査 + Host ルートのスモークテスト（pre-commit フックも実行）
npm run badges  # README のリングバッジを更新（npm / license / stars / downloads）
```

## License

[WTFPL](LICENSE) — Do What The Fuck You Want To Public License, Version 2。

好きにしてください。使用、改変、再配布、クローズドソース化、商用利用すべて自由で、
クレジット表示も保証もありません。
