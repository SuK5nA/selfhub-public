import { emitKeypressEvents } from 'node:readline';
import { checkPasswordStrength, initializeAccount, WeakPassword } from './auth-password.js';
import { prisma } from './db/client.js';

function readHiddenPassword(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(prompt);
  emitKeypressEvents(stdin);

  return new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    let password = '';

    function finish() {
      stdin.off('keypress', onKeypress);
      stdin.off('end', onEnd);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write('\n');
    }

    function onEnd() {
      finish();
      reject(new WeakPassword('未读取到完整密码。'));
    }

    function onKeypress(value: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }) {
      if (key.ctrl && key.name === 'c') {
        finish();
        reject(new WeakPassword('已取消初始化。'));
      } else if (key.name === 'return' || key.name === 'enter') {
        finish();
        resolve(password);
      } else if (key.name === 'backspace') {
        password = [...password].slice(0, -1).join('');
      } else if (value && !key.ctrl && !key.meta && !/\p{Cc}/u.test(value)) {
        password += value;
      }
    }

    stdin.setRawMode(true);
    stdin.on('keypress', onKeypress);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

try {
  if (!process.stdin.isTTY) throw new WeakPassword('请在交互式终端运行 auth:init。');
  const password = await readHiddenPassword('输入 self 的初始密码（隐藏输入）：');
  checkPasswordStrength(password);
  if (password !== await readHiddenPassword('再次输入密码：')) {
    throw new WeakPassword('两次输入不一致，初始化已取消。');
  }

  const created = await initializeAccount(prisma, password);
  console.log(created ? '账号 self 初始化成功。' : '账号 self 已存在，初始化跳过。');
} catch (error) {
  console.error(error instanceof WeakPassword ? error.message : '初始化失败，请检查本地数据库连接及迁移。');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
