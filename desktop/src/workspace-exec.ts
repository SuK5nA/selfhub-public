import { execFile, spawn } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import {
  workspaceExecAllowedFlags, workspaceExecCommands, workspaceExecDeniedArgs, workspaceExecOutputLimit, workspaceExecTimeoutMs,
  workspaceVerifyCommands, workspaceVerifyTimeoutMs,
  type WorkspaceExecCommand, type WorkspaceVerifyCommand,
} from '../../shared/dist/workspace-exec-rules.js';
import type {
  Workspace, WorkspaceExec, WorkspaceExecResult, WorkspaceVerify, WorkspaceVerifyResult,
} from '../../shared/dist/workspaces.js';
import { assertSafeExecPaths, WorkspaceError } from './workspace-files.js';

// P3-1 / P3-2 command runner. argv goes straight to spawn with shell:false, so shell
// metacharacters (; | && $() `) stay inert arguments instead of becoming syntax.
const win = process.platform === 'win32';

// Only these variables reach the child. Nothing else is inherited, so secrets held by the desktop
// process (tokens, DATABASE_URL, model keys) can never leak into command output.
const passthrough = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP'];
const fixedEnv: Record<string, string> = {
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  PAGER: 'cat',
  TERM: 'dumb',
  NO_COLOR: '1',
  RG_CONFIG_PATH: win ? 'NUL' : '/dev/null',
};
const verifyFixedEnv: Record<string, string> = {
  ...fixedEnv,
  CI: 'true',
  COREPACK_ENABLE_NETWORK: '0',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  COREPACK_ENABLE_STRICT: '0',
  npm_config_yes: 'false',
};
const rgBlockedGlobs = [
  '--glob=!.git/**', '--glob=!.ssh/**', '--glob=!.gnupg/**', '--glob=!.aws/**', '--glob=!.azure/**',
  '--glob=!.kube/**', '--glob=!.env', '--glob=!.env.*', '--glob=!*.pem', '--glob=!*.key', '--glob=!*.p12',
  '--glob=!*.pfx', '--glob=!id_rsa*', '--glob=!id_dsa*', '--glob=!id_ecdsa*', '--glob=!id_ed25519*',
];

const forbidden = (message: string) => new WorkspaceError(403, 'workspace_exec_forbidden', message);

function checkArg(arg: string, command?: WorkspaceExecCommand) {
  if (!arg || arg.length > 200 || arg.includes('\0')) throw forbidden('参数包含无效字符');
  if (arg.startsWith('-')) {
    if (command && workspaceExecAllowedFlags[command]?.includes(arg)) return;
    throw forbidden('参数不在只读白名单内');
  }
  if (workspaceExecDeniedArgs.includes(arg)) throw forbidden('参数不在白名单内');
}

// 统一用物理路径与内置敏感目录校验路径参数，拒绝任何符号链接/junction/排除项逃逸。
async function assertInside(workspace: Workspace, paths: readonly string[]) {
  for (const arg of paths) {
    if (/^[a-z]:/i.test(arg) || arg.startsWith('/') || arg.startsWith('\\') || arg.startsWith('~')) {
      throw forbidden('不接受绝对路径或主目录路径');
    }
  }
  try {
    await assertSafeExecPaths(workspace, paths);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'workspace_path_forbidden') {
      throw forbidden(error.message);
    }
    throw error;
  }
}

function buildRgGlobs(excludes: readonly string[]) {
  const globs = [...rgBlockedGlobs];
  for (const entry of excludes) {
    if (!/[\\/:*?!{}\[\]\x00]/.test(entry)) {
      globs.push(`--glob=!${entry}`, `--glob=!${entry}/**`);
    }
  }
  return globs;
}

// Resolves the executable and argument list for a whitelisted command. Anything that is not
// exactly one of the three read-only forms is rejected before any process is created.
function resolveCommand(command: WorkspaceExecCommand, argv: readonly string[], excludes: readonly string[]) {
  if (!workspaceExecCommands.includes(command)) throw forbidden('命令不在只读白名单内');
  if (command === 'git status') {
    // Fixed form: any caller argument could turn this into a different subcommand.
    if (argv.length) throw forbidden('git status 不接受参数');
    // -c disables the pager and the fsmonitor daemon, so git never spawns a background process.
    return {
      file: 'git',
      args: ['--no-optional-locks', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--branch'],
    };
  }
  for (const arg of argv) checkArg(arg, command);
  const flags = argv.filter((arg) => arg.startsWith('-'));
  const nonFlags = argv.filter((arg) => !arg.startsWith('-'));
  if (command === 'git diff') {
    return {
      file: 'git',
      args: ['--no-optional-locks', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', ...flags, '--', ...nonFlags],
    };
  }
  if (command === 'git log') {
    if (nonFlags.length > 1) throw forbidden('git log 最多接受 1 个相对路径参数');
    return {
      file: 'git',
      args: [
        '--no-optional-locks', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
        'log', '-n', '15', '--oneline', '--no-decorate', ...flags, ...(nonFlags.length ? ['--', nonFlags[0]!] : []),
      ],
    };
  }
  if (command === 'git show') {
    if (nonFlags.length < 1 || nonFlags.length > 2) throw forbidden('git show 需要提交哈希（及可选相对路径）');
    const ref = nonFlags[0]!;
    if (!/^(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{4,40})$/.test(ref)) {
      throw forbidden('git show 仅接受提交哈希或 HEAD~N');
    }
    return {
      file: 'git',
      args: [
        '--no-optional-locks', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
        'show', '--stat', '--patch', ref, ...(nonFlags[1] ? ['--', nonFlags[1]] : []),
      ],
    };
  }
  if (command === 'ls') return { file: 'ls', args: [...nonFlags] };
  // rg needs a pattern; without one it would read stdin and hang until the timeout.
  if (!nonFlags.length) throw new WorkspaceError(400, 'workspace_invalid_request', 'rg 需要至少一个参数');
  return { file: 'rg', args: ['--no-config', '--color=never', '--max-columns=200', ...buildRgGlobs(excludes), ...flags, ...nonFlags] };
}

function canRunFile(path: string) {
  try {
    accessSync(path, win ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name: string) {
  const raw = process.env.PATH ?? '';
  const suffix = win ? '.exe' : '';
  for (const dir of raw.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name + suffix);
    if (canRunFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveVerifyCommand(command: WorkspaceVerifyCommand, argv: readonly string[]) {
  if (!workspaceVerifyCommands.includes(command)) throw forbidden('命令不在验证白名单内');
  if (command === 'node --test') {
    for (const arg of argv) checkArg(arg);
    const nodeExe = findExecutable('node');
    if (!nodeExe) throw new WorkspaceError(409, 'workspace_exec_unsupported', '本机找不到 node 可执行文件');
    return { file: nodeExe, args: ['--test', ...argv] };
  }
  if (argv.length) throw forbidden(`${command} 不接受额外参数`);
  if (command === 'npm test') {
    const nodeExe = findExecutable('node');
    if (nodeExe) {
      const npmCli = join(dirname(nodeExe), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (canRunFile(npmCli)) return { file: nodeExe, args: [npmCli, 'test'] };
    }
    if (!win) {
      const npmBin = findExecutable('npm');
      if (npmBin) return { file: npmBin, args: ['test'] };
    }
    throw new WorkspaceError(409, 'workspace_exec_unsupported', '本机找不到 npm 验证入口');
  }
  const sub = command.slice('pnpm '.length);
  const pnpmExe = findExecutable('pnpm');
  if (pnpmExe) return { file: pnpmExe, args: [sub] };
  const nodeExe = findExecutable('node');
  if (nodeExe) {
    const corepack = join(dirname(nodeExe), 'node_modules', 'corepack', 'dist', 'corepack.js');
    if (canRunFile(corepack)) return { file: nodeExe, args: [corepack, 'pnpm', sub] };
  }
  throw new WorkspaceError(409, 'workspace_exec_unsupported', '本机找不到 pnpm 验证入口');
}

async function spawnCommand<T extends string>(
  workspace: Workspace,
  command: T,
  argc: number,
  file: string,
  args: readonly string[],
  baseEnv: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
  onChunk?: (chunk: string) => void,
) {
  const env: Record<string, string> = { ...baseEnv };
  for (const name of passthrough) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  if (win) env.GIT_CONFIG_GLOBAL = 'NUL';

  const started = Date.now();
  const child = spawn(file, args, {
    cwd: workspace.path, env, shell: false, windowsHide: true, detached: !win,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  const collect = (chunk: Buffer) => {
    if (size >= workspaceExecOutputLimit) { truncated = true; return; }
    const room = workspaceExecOutputLimit - size;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    chunks.push(part);
    size += part.length;
    if (part.length < chunk.length) truncated = true;
    if (part.length && onChunk) onChunk(part.toString('utf8'));
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  let timedOut = false;
  // Kill the whole tree: Windows needs taskkill /T to terminate nested grandchildren (e.g. pnpm/node test children).
  const killTree = () => {
    if (child.pid === undefined || child.exitCode !== null) return;
    if (win) {
      execFile('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      });
      return;
    }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { child.kill('SIGKILL'); }
  };
  const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
  const onAbort = () => killTree();
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code) => resolveExit(code));
    });
    return {
      command, argc,
      exit_code: timedOut || exitCode === null ? null : Math.max(0, Math.min(255, exitCode)),
      duration_ms: Math.min(Date.now() - started, timeoutMs + 5_000),
      truncated, timed_out: timedOut,
      output: Buffer.concat(chunks).toString('utf8'),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceError(409, 'workspace_exec_unsupported', '本机找不到该命令');
    }
    throw new WorkspaceError(502, 'workspace_exec_failed', '命令执行失败');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    killTree();
  }
}

export function workspaceExec(workspace: Workspace, signal: AbortSignal, onChunk?: (chunk: string) => void) {
  return async function exec(input: WorkspaceExec): Promise<WorkspaceExecResult> {
    signal.throwIfAborted();
    if (input.workspace_id !== workspace.id) {
      throw new WorkspaceError(404, 'workspace_not_found', '当前运行时找不到该工作区');
    }
    const { command, argv } = input;
    const { file, args } = resolveCommand(command, argv, workspace.excludes);
    const nonFlags = argv.filter((arg) => !arg.startsWith('-'));
    const paths = command === 'rg' || command === 'git show'
      ? nonFlags.slice(1)
      : command === 'ls' || command === 'git diff' || command === 'git log'
        ? nonFlags : [];
    await assertInside(workspace, paths);
    return spawnCommand(workspace, command, argv.length, file, args, fixedEnv, workspaceExecTimeoutMs, signal, onChunk);
  };
}

export function workspaceVerify(workspace: Workspace, signal: AbortSignal, onChunk?: (chunk: string) => void) {
  return async function verify(input: WorkspaceVerify): Promise<WorkspaceVerifyResult> {
    signal.throwIfAborted();
    if (input.workspace_id !== workspace.id) {
      throw new WorkspaceError(404, 'workspace_not_found', '当前运行时找不到该工作区');
    }
    if (workspace.tier !== 'write') {
      throw new WorkspaceError(403, 'workspace_readonly', '工作区当前为只读');
    }
    const { command, argv } = input;
    const { file, args } = resolveVerifyCommand(command, argv);
    const paths = command === 'node --test' ? argv : [];
    await assertInside(workspace, paths);
    const baseEnv = { ...verifyFixedEnv };
    if (process.env.LOCALAPPDATA) {
      const corepackHome = join(process.env.LOCALAPPDATA, 'node', 'corepack');
      if (canRunFile(corepackHome)) baseEnv.COREPACK_HOME = corepackHome;
    }
    return spawnCommand(workspace, command, argv.length, file, args, baseEnv, workspaceVerifyTimeoutMs, signal, onChunk);
  };
}
