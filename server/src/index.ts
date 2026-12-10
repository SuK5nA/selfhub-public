/**
 * server 入口：读环境变量、起监听。路由定义在 app.ts。
 *
 * 环境变量从哪来：Node 22 内置的 --env-file-if-exists（写在 package.json 的 dev / start 脚本里），
 * 不装 dotenv（R3：不引入 P0 之外的依赖）。
 * .env 放在仓库根目录；pnpm 跑脚本时工作目录是 server/，所以脚本里写 ../.env。
 */
import { buildApp } from './app.js';

// 密钥与配置只从环境变量读（铁律 R9），这里给本地开发默认值。
//
// 这里必须用 || 而不是 ??：.env 里留空键（PORT=）时，--env-file-if-exists 会把它定义成
// 空字符串 ''，而 ?? 只在 null/undefined 时才走默认值，空串会漏过去 —— Number('') 得 0，
// 服务器会去监听随机端口。用 || 空串也走默认值，手动清空值时同样安全。
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

const app = buildApp();

app.listen({ port, host }).catch((err: unknown) => {
  app.log.error(err);
  process.exit(1);
});
