# 基准与实测

基准测试位于 `tests/bench/`，使用独立的 `vitest.bench.config.ts` 运行。普通 `pnpm test` 不会执行这些用例。

## 运行方式

```bash
# 10,000 轮 / 500k 上下文，确定性 LLM，不消耗 API
pnpm bench:scale

# 真实 API：100 轮串行 + 10 会话 × 10 轮并发
set -a; source .env; set +a
pnpm bench:live

# 运行全部基准
RUN_BENCH_SCALE=1 RUN_LIVE_BENCH=1 pnpm bench
```

结果默认写入 `/tmp/mini-agent-bench-*.json`，可用 `BENCH_OUT=/path/report.json` 覆盖。

## 2026-12-25 实测

环境：`deepseek-chat`，Node.js 26.13.0，SQLite WAL 持久化，`GptTokenEstimator`。

### 真实 API 串行 100 轮

| 指标 | 数值 |
| :--- | ---: |
| 总轮数 | 100 |
| 墙钟耗时 | 112.1 s |
| 吞吐 | 0.89 turn/s |
| Turn 延迟 p50 / p95 / p99 | 1,059 / 1,965 / 2,417 ms |
| LLM 调用 | 150 |
| 工具调用 | 50（0 失败） |
| Prompt / Completion tokens | 1,759,350 / 5,636 |
| 缓存命中率 | 97.92% |
| 持久化消息 / 待办 | 300 / 10 |
| 磁盘重载一致性 | true |
| 结构不变量错误 | 0 |
| 峰值 RSS | 237.6 MB |

### 真实 API 并发：10 会话 × 10 轮

| 指标 | 数值 |
| :--- | ---: |
| 总轮数 | 100 |
| 墙钟耗时 | 8.5 s |
| 吞吐 | 11.71 turn/s |
| Turn 延迟 p50 / p95 / p99 | 674 / 1,481 / 1,731 ms |
| LLM 调用 | 120 |
| 工具调用 | 20（0 失败） |
| 缓存命中率 | 92.15% |
| 每会话消息 / 待办 | 24 / 2 |
| 会话隔离 | 10/10 通过 |
| 峰值 RSS | 245.7 MB |

### 确定性规模基准校准

`scale-10k` 默认运行 10,000 轮、500,000 token 预算。已记录的 1,000 轮校准结果：

| 指标 | 数值 |
| :--- | ---: |
| 总轮数 | 1,000 |
| 墙钟耗时 | 60.3 s |
| 吞吐 | 16.58 turn/s |
| Prompt token p50 / max | 459,493 / 489,401 |
| 压缩次数 | 22 |
| 峰值 RSS | 363.1 MB |

10,000 轮完整测试入口为 `pnpm bench:scale`，结果写入独立报告文件。
