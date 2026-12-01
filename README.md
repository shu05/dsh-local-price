# dsh-local-price

A [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) plugin that answers one question:
**what would this development have cost on paid models?**

**По-русски.** Плагин для DeepSeek Harness, который отвечает на один вопрос: **во сколько обошлась бы
эта разработка, работай ты на платных моделях?** Локальная модель делает работу бесплатной — но токены
считаются как обычно. Плагин достаёт реальный расход из журналов сессий и считает его по настраиваемой
таблице тарифов: отдельной строкой весь чат (лид), каждый агент и итог сразу по всем тарифам. Счётчик
живёт в строке композера рядом с токенами; клик по нему открывает панель с разбивкой — она не исчезает,
пока не кликнёшь мимо, и текст можно скопировать. Закрытые сессии считаются один раз и переживают рестарт.


Running dsh on a local model server (Basalt, strata, llama.cpp, Ollama) makes work feel free. It is not.
This plugin folds the real token usage out of your session logs and prices it against a
configurable table of reference rates — so you can see, per chat and across every subagent,
what the same work would have cost on Claude Sonnet or any other metered model.

## What you see

A compact readout in the composer dock, next to the token counters:

```
≈ $1.72 @qwen3.8-flash
```

Click it and a panel opens above the price: the lead session, every agent that ever ran
under it, and totals at all configured rates at once. The panel stays open until you click
away, so the numbers can be selected and copied.

## How it counts

- Every session's full event log is replayed once (`sessionQuery.readSession`), live and closed
  sessions alike; closed folds are cached on disk and survive restarts.
- Usage reports are deduplicated per step, so streaming samples never double-count.
- The whole family is priced together: walk up to the root session, then down to every
  descendant — lead plus agents, each line and the total.
- Reference rates are plain config: USD per million tokens for uncached input, cache read,
  cache write and output. Add your own rate name and it appears in the panel next to the others.

## Configuration

The bundle config row (edit in the plugin manager) accepts:

```yaml
activeRate: qwen3.8-flash
rates:
  qwen3.8-flash: { input: 0.15, cacheRead: 0.016, cacheWrite: 0.2, output: 0.47 }
  deepseek-v4-flash: { input: 0.15, cacheRead: 0.003, cacheWrite: 0, output: 0.6 }
  claude-sonnet-4: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }
```

`activeRate` only decides which price the dock readout shows; the panel always lists every rate.

## HTTP surface

`GET /api/plugins/dsh-local-price/summary?sessionId=<id>` returns the whole tree as JSON —
tokens per session and money at every rate — for scripts and dashboards.

License: MIT.
