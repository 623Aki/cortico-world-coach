/**
 * How to reach the client, and the read side of its HTTP API.
 *
 * Every request goes to 127.0.0.1 on the port the client names, with its password as basic auth; the
 * certificate is the client's own, so verification is off for these calls only.
 *
 * Two ways to get that port and password, in order:
 *   1. the lockfile the client writes next to itself — this is how stock Riot installations work;
 *   2. the command line of `LeagueClientUx.exe` (`--app-port` / `--remoting-auth-token`) — the WeChat/
 *      WeGame build used in mainland China ships **zero-byte placeholder lockfiles**, so this is the
 *      only channel that works there. Measured on a WeGame install: both `lockfile` and `lockfile_`
 *      were 0 bytes, dated 2024, while the live port and token sat in the process arguments.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { LOCKFILE_FALLBACKS } from './config.ts';
import { CREDENTIAL_PROCESSES } from './game.ts';

/** Everything needed to talk to the client, plus where it came from. */
export interface ClientCredentials {
  pid: number;
  port: number;
  password: string;
  protocol: string;
  /** Which channel produced this. Reported by `coach_health`; the password never is. */
  source: 'lockfile' | 'command-line';
  /** The lockfile this was read from; empty when it came from the command line. */
  file: string;
}

/** What an attempt at getting credentials produced, including what was tried, for the health report. */
export interface CredentialResult {
  credentials: ClientCredentials | null;
  /** Short account of each channel tried, in order. Safe to show: no password. */
  tried: string[];
}

/** `LeagueClient:123:456:secret:https` → fields. Returns null when the line is empty or malformed. */
export function parseLockfile(text: string, file: string): ClientCredentials | null {
  const parts = text.trim().split(':');
  if (parts.length < 5) return null;
  // `Number('')` is 0, which would pass an integer check and hand back port 0 — the pattern decides, not the cast.
  if (!/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) return null;
  const pid = Number(parts[1]);
  const port = Number(parts[2]);
  const password = parts[3];
  const protocol = parts[4];
  if (port <= 0 || !password) return null;
  return { pid, port, password, protocol, source: 'lockfile', file };
}

/** The first lockfile that is non-empty and parses, from `configured` and then the known install paths. */
export async function credentialsFromLockfiles(configured: string): Promise<ClientCredentials | null> {
  const candidates = configured ? [configured] : [...LOCKFILE_FALLBACKS];
  for (const file of candidates) {
    try {
      const text = await readFile(file, 'utf8');
      // A 0-byte lockfile is the WeGame placeholder, not a lockfile we failed to read.
      if (text.trim().length === 0) continue;
      const parsed = parseLockfile(text, file);
      if (parsed) return parsed;
    } catch {
      // A missing path is the normal case for every installation but one.
    }
  }
  return null;
}

/**
 * Pull the port and the token out of the client's arguments. Pure, so the shapes can be pinned
 * without a client: `--app-port=61165` and `--app-port 61165` are both accepted.
 *
 * TFT 的独立客户端（国服 `TFTTencentClient.exe`）用的是另一套参数名、单横线：
 * `-LeagueClientPort=49212 -LeagueClientAuthToken=HIgH...`，而且它连的是**同一个** LCU 端口
 * （实测与 LoL 客户端的 `--app-port` 相等）。两条形态都认，纯 TFT 启动时才拿得到凭据。
 */
export function parseClientCommandLine(
  pid: number,
  commandLine: string,
): { pid: number; port: number; password: string } | null {
  const port = /--app-port[= ]"?(\d{2,5})/.exec(commandLine) ?? /-LeagueClientPort=(\d{2,5})/.exec(commandLine);
  const token = /--remoting-auth-token[= ]"?([\w-]+)/.exec(commandLine) ?? /-LeagueClientAuthToken=([\w-]+)/.exec(commandLine);
  if (!port || !token) return null;
  const value = Number(port[1]);
  if (!Number.isInteger(value) || value <= 0) return null;
  return { pid, port: value, password: token[1] };
}

/** The PowerShell that lists one process's id and command line. ASCII-only, so encoding cannot bite. */
export function clientProcessScript(imageName = 'LeagueClientUx.exe'): string {
  // The name is spliced into a filter expression, so anything but a plain file name is refused.
  if (!/^[\w.-]+$/.test(imageName)) throw new Error(`不认识的进程名：${imageName}`);
  return [
    '$ProgressPreference = "SilentlyContinue"',
    `Get-CimInstance Win32_Process -Filter "Name='${imageName}'" | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CommandLine }`,
  ].join('; ');
}

/** The script for the client itself. */
export const CLIENT_PROCESS_SCRIPT = clientProcessScript();

/**
 * 客户端的进程名，按顺序试。名单与 `game.ts` 的进程检查共用一份：
 *   - 国服 WeGame 版英雄联盟：`LeagueClientUx.exe`，参数 `--app-port` / `--remoting-auth-token`；
 *   - 海外独立云顶：`TFT.exe`，参数形态同上；
 *   - 国服独立云顶（实测 2026-11）：`TFTTencentClient.exe`，参数 `-LeagueClientPort` /
 *     `-LeagueClientAuthToken`，端口与 LoL 客户端相同（它复用同一个 LCU）。
 * 三种形态都能解析；找不到的那几个只是多一次空的 PowerShell 调用。
 */
export const CLIENT_PROCESS_NAMES = CREDENTIAL_PROCESSES;

/** Runs a PowerShell one-liner and returns its stdout. Windows only; elsewhere resolves to ''. */
function runPowerShell(script: string, timeoutMs = 6000): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout)),
    );
  });
}

export interface CommandLineOptions {
  /** Replaces the PowerShell call. Used by the tests, which must not depend on a running client. */
  run?: (script: string) => Promise<string>;
  /** Which process to look at. Defaults to the client; anything else is for self-tests. */
  imageName?: string;
}

/**
 * Read the credentials out of the client's own command line. This is the path that works on the
 * mainland China WeGame build; it reads the process arguments only — no memory, no window, no input.
 */
export async function credentialsFromCommandLine(
  options: CommandLineOptions = {},
): Promise<ClientCredentials | null> {
  const run = options.run ?? runPowerShell;
  const output = await run(clientProcessScript(options.imageName));
  for (const line of output.split(/\r?\n/)) {
    const sep = line.indexOf('|');
    if (sep <= 0) continue;
    const pid = Number(line.slice(0, sep).trim());
    if (!Number.isInteger(pid)) continue;
    const parsed = parseClientCommandLine(pid, line.slice(sep + 1));
    if (parsed) {
      return { ...parsed, protocol: 'https', source: 'command-line', file: '' };
    }
  }
  return null;
}

/**
 * Credentials for the running client: lockfile first (cheap, and what stock installations have), then
 * the process command line. `tried` records both outcomes so the person can see which step stopped.
 */
export async function resolveCredentials(
  configured: string,
  options: CommandLineOptions = {},
): Promise<CredentialResult> {
  const tried: string[] = [];

  const fromFile = await credentialsFromLockfiles(configured);
  tried.push(fromFile ? `lockfile 可用（${fromFile.file}）` : 'lockfile 没读到（缺失或 0 字节占位）');
  if (fromFile) return { credentials: fromFile, tried };

  if (process.platform !== 'win32') {
    tried.push('进程命令行：只在 Windows 上有这条通道');
    return { credentials: null, tried };
  }

  // 显式给了进程名就只试那一个（测试与自检用）；否则按候选顺序试，第一个答上参数的就用。
  const names = options.imageName ? [options.imageName] : [...CLIENT_PROCESS_NAMES];
  let fromArgs: ClientCredentials | null = null;
  let hit = '';
  for (const imageName of names) {
    fromArgs = await credentialsFromCommandLine({ ...options, imageName });
    if (fromArgs) {
      hit = imageName;
      break;
    }
  }
  tried.push(fromArgs ? `进程命令行可用（${hit}）` : `进程命令行没读到参数（试过 ${names.join(' / ')}）`);
  return { credentials: fromArgs, tried };
}

export class LcuError extends Error {
  /** The HTTP status the client answered with, when the error was one; `null` for transport/JSON failures. */
  readonly statusCode: number | null;

  constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.name = 'LcuError';
    this.statusCode = statusCode;
  }
}

/** One GET against the client. `path` starts with `/`; timeout covers connect, headers and body. */
export function lcuGet<T>(credentials: ClientCredentials, path: string, timeoutMs = 1500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const auth = Buffer.from(`riot:${credentials.password}`).toString('base64');
    const req = request(
      {
        host: '127.0.0.1',
        port: credentials.port,
        path,
        method: 'GET',
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8');
          if (status >= 400) {
            reject(new LcuError(`${path} answered ${status}`, status));
            return;
          }
          try {
            resolve(JSON.parse(body) as T);
          } catch {
            reject(new LcuError(`${path} did not return JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new LcuError(`${path} timed out`)));
    req.on('error', (err) => reject(err instanceof LcuError ? err : new LcuError(`${path}: ${err.message}`)));
    req.end();
  });
}

/**
 * One POST against the client, with no body.
 *
 * This exists for exactly one endpoint — accepting a ready check — and is the only write request the
 * World makes. Loopback only, same basic auth, same error shape as {@link lcuGet}. The client answers
 * 204 with no body on success, so an empty response resolves to `null` rather than failing as JSON.
 */
export function lcuPost<T = unknown>(credentials: ClientCredentials, path: string, timeoutMs = 2000): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const auth = Buffer.from(`riot:${credentials.password}`).toString('base64');
    const req = request(
      {
        host: '127.0.0.1',
        port: credentials.port,
        path,
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Length': 0 },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8');
          if (status >= 400) {
            reject(new LcuError(`${path} answered ${status}`, status));
            return;
          }
          if (body.trim().length === 0) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(body) as T);
          } catch {
            reject(new LcuError(`${path} did not return JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new LcuError(`${path} timed out`)));
    req.on('error', (err) => reject(err instanceof LcuError ? err : new LcuError(`${path}: ${err.message}`)));
    req.end();
  });
}
