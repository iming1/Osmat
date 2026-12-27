/**
 * Host capability probing & workspace operations pool (`host-capabilities.ts`).
 * - `getOrCreateWorkspaceOps`: bounded LRU-like pool for registered workspace roots
 * - `probeHostCapabilities`: TTL-cached, in-flight deduplicated git + ADB + driver probe
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import type { ProductHostCapabilities } from '@osmat/protocol';
import { listConnectedAdbDevicesFast } from './android-apk-inspector.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

const HOST_CAPS_TTL_MS = 3_000;
const hostCapsCache = new Map<string, { at: number; value: ProductHostCapabilities }>();
const hostCapsInFlight = new Map<string, Promise<ProductHostCapabilities>>();
const customWorkspacePool = new Map<string, NodeWorkspaceOperations>();

export function getOrCreateWorkspaceOps(
  rootDir: string,
  defaultWorkspace: NodeWorkspaceOperations,
  dataDir?: string | null,
): NodeWorkspaceOperations {
  const absRoot = resolve(rootDir);
  const normKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const defKey = process.platform === 'win32' ? resolve(defaultWorkspace.rootDir).toLowerCase() : resolve(defaultWorkspace.rootDir);
  if (normKey === defKey) return defaultWorkspace;
  const cached = customWorkspacePool.get(normKey);
  if (cached) return cached;
  const created = new NodeWorkspaceOperations(absRoot, { dataDir });
  if (customWorkspacePool.size >= 24) {
    const oldest = customWorkspacePool.keys().next().value;
    if (oldest !== undefined) customWorkspacePool.delete(oldest);
  }
  customWorkspacePool.set(normKey, created);
  return created;
}

function execGitReadOnly(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolveOut) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 1_500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      resolveOut(err ? null : typeof stdout === 'string' ? stdout : String(stdout ?? ''));
    });
  });
}

export async function probeHostCapabilities(
  options: OsmatProductRouteOptions,
  workspaceRootOverride?: string,
): Promise<ProductHostCapabilities> {
  const targetRoot = workspaceRootOverride?.trim() || options.workspace.rootDir;
  const cacheKey = `${targetRoot}::${options.skipAdbProbe ? '1' : '0'}`;
  if (!options.adbRunner) {
    const cached = hostCapsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < HOST_CAPS_TTL_MS) return { ...cached.value };
    const inFlight = hostCapsInFlight.get(cacheKey);
    if (inFlight) return { ...(await inFlight) };
  }

  const runProbe = async (): Promise<ProductHostCapabilities> => {
    const platform: ProductHostCapabilities['platform'] =
      process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'browser';

    // Single `git status --porcelain=v1 -b` replaces 2 separate git spawns (branch + dirty count).
    const [gitStatusRaw, adbDevices] = await Promise.all([
      execGitReadOnly(targetRoot, ['status', '--porcelain=v1', '-b']),
      options.skipAdbProbe && !options.adbRunner
        ? Promise.resolve([])
        : listConnectedAdbDevicesFast({
            skipAdbProbe: false,
            adbBinPath: options.adbBinPath,
            adbRunner: options.adbRunner,
          }),
    ]);

    let gitBranch: string | undefined;
    let gitDirtyCount: number | undefined;
    if (gitStatusRaw !== null) {
      const lines = gitStatusRaw.split(/\r?\n/);
      let dirty = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (i === 0 && line.startsWith('## ')) {
          const rest = line.slice(3).trim();
          const dots = rest.indexOf('...');
          const rawBranch = (dots === -1 ? rest : rest.slice(0, dots)).replace(/^No commits yet on /, '').trim();
          if (rawBranch && !rawBranch.startsWith('HEAD (')) gitBranch = rawBranch;
          else if (rawBranch.startsWith('HEAD (')) gitBranch = 'HEAD';
        } else if (line.trim().length > 0) {
          dirty += 1;
        }
      }
      gitDirtyCount = dirty;
    }

    const result: ProductHostCapabilities = {
      platform,
      workspaceRoot: targetRoot,
      ...(gitBranch ? { gitBranch } : {}),
      ...(gitDirtyCount !== undefined ? { gitDirtyCount } : {}),
      desktopDriverAvailable: options.desktopBridge.resolveDriverBinaryPath() !== null,
      adbDevicesCount: adbDevices.filter((d) => d.state === 'device').length,
    };
    if (!options.adbRunner) {
      hostCapsCache.set(cacheKey, { at: Date.now(), value: result });
      if (hostCapsCache.size > 32) {
        const oldestKey = hostCapsCache.keys().next().value;
        if (oldestKey) hostCapsCache.delete(oldestKey);
      }
    }
    return result;
  };

  if (!options.adbRunner) {
    const p = runProbe().finally(() => { hostCapsInFlight.delete(cacheKey); });
    hostCapsInFlight.set(cacheKey, p);
    return { ...(await p) };
  }
  return { ...(await runProbe()) };
}
