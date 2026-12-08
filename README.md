# BTC Ledger 交易机器人

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/laidian9798/btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/laidian9798/btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

[BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)（$50，前 3 名分奖）的参赛机器人。

## 策略

单仓位 Donchian 突破趋势跟踪：收盘价突破过去 24 根最高收盘价（幅度 > 0.5 × ATR(24)）、站上 EMA(96)、且 3 个资产里至少 2 个动量为正时，买入信号最强的一只资产；硬止损、移动止盈、EMA 出场、保本出场四重退出；权益回撤超 4% 熔断空仓；第 264 步零交易时安全阀买 20% 保参赛资格。详见 [STRATEGY.md](./STRATEGY.md)。

## 文件

- `main.ts` — 机器人本体：单文件、无 import 的 erasable TypeScript，Node 22 直接运行
- `STRATEGY.md` — 策略说明、参数敏感性与压力测试
- `LICENSE` — MIT

## 本地评分

```bash
cd <kit 目录>
node cli/makefun.mjs grade-local --kit . --bot <本仓库路径> --driver process
```

练习窗口（2026-12-01 → 12-04）结果：**得分 1.0434**（最终 1.0692 BTC，最坏回撤 2.41%，3 笔成交，864 个决策零拒绝，两次运行逐字节一致）。
