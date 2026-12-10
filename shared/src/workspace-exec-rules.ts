// 零第三方依赖的工作区命令执行器规则常量。
// 桌面端打包的 extraResources 只复制无依赖脚本，因此这里禁止导入 zod 或其他三方包。
export const workspaceExecCommands = ['git status', 'git diff', 'git log', 'git show', 'ls', 'rg'] as const;
export type WorkspaceExecCommand = typeof workspaceExecCommands[number];
export const workspaceExecArgvLimit = 16;
export const workspaceExecArgLength = 200;
export const workspaceExecOutputLimit = 64 * 1024;
export const workspaceExecTimeoutMs = 10_000;

// 固定无参数的命令：调用方传入任何 argv 一律拒绝，避免 git status 被参数改写成别的子命令。
export const workspaceExecFixedArgv: Partial<Record<WorkspaceExecCommand, readonly string[]>> = {
  'git status': [],
};

// 允许的纯只读安全标志，仍拒绝其余一切以 - 开头的参数。
export const workspaceExecAllowedFlags: Partial<Record<WorkspaceExecCommand, readonly string[]>> = {
  rg: ['-i', '-n', '-F', '-w'],
  'git diff': ['--stat', '--name-only'],
  'git log': ['--stat'],
};

// 会执行外部程序、读取任意文件或改写行为的参数一律拒绝（rg 的 --pre 系列会启动外部预处理器）。
export const workspaceExecDeniedArgs = [
  '--pre', '--pre-glob', '--pre-glob=', '--iglob', '--file', '-f', '--exec', '--exec=', '--type-list',
  '--generate', '--host', '--hostname-bin', '--replace', '-r', '--files', '--files-with-matches',
  '--follow', '--one-file-system', '--search-zip', '-z', '--no-ignore', '--hidden', '--debug',
];

// P3-2/3 write 档受控验证命令白名单：仅允许确定性的测试与构建入口。
export const workspaceVerifyCommands = [
  'node --test',
  'pnpm test',
  'pnpm typecheck',
  'pnpm build',
  'npm test',
] as const;
export type WorkspaceVerifyCommand = typeof workspaceVerifyCommands[number];
export const workspaceVerifyArgvLimit = 8;
export const workspaceVerifyTimeoutMs = 15_000;
export const workspaceVerifyFixedArgv: Partial<Record<WorkspaceVerifyCommand, readonly string[]>> = {
  'pnpm test': [],
  'pnpm typecheck': [],
  'pnpm build': [],
  'npm test': [],
};
