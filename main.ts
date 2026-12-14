// Lantern Momentum — entrypoint. The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts, the wire shim in vendor/makefun-bot.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
