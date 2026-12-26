/**
 * Regression tests for `BackgroundProcessManager` (`bg-process-manager.ts`).
 * Covers POSIX launcher-shell grandchild cleanup, history retention while groups are alive,
 * idempotent stops, and confined `cwd` validation in Unicode/space workspaces.
 *
 * Author: Tanner
 */
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';

const tempDirs: string[] = [];

function makeUnicodeTempDir(prefix = 'osmat-bg-工作区 测试-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function buildLauncherCommand(pidFile: string): string {
  const sq = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${sq(process.execPath)} -e 'setInterval(() => {}, 1000)' </dev/null >/dev/null 2>&1 & echo $! > ${sq(pidFile)}`;
}

async function waitForPidFile(pidFile: string): Promise<number> {
  let parsed = 0;
  await expect
    .poll(
      () => {
        try {
          const raw = readFileSync(pidFile, 'utf8').trim();
          const n = Number(raw);
          if (Number.isInteger(n) && n > 0) {
            parsed = n;
            return true;
          }
          return false;
        } catch {
          return false;
        }
      },
      { timeout: 4000 },
    )
    .toBe(true);
  return parsed;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('BackgroundProcessManager cwd validation & Chinese/space workspaces', () => {
  it('rejects regular files, broken symlinks, and missing paths with structured errors without throwing', async () => {
    const ws = makeUnicodeTempDir();
    const regularFile = join(ws, 'readme-说明.txt');
    writeFileSync(regularFile, 'hello', 'utf8');
    const brokenLink = join(ws, '悬空 链接');
    let hasBrokenLink = false;
    try {
      symlinkSync(join(ws, '不存在的目标'), brokenLink);
      hasBrokenLink = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
    const validSubdir = join(ws, '子目录 空间');
    mkdirSync(validSubdir);

    const mgr = new BackgroundProcessManager();
    const runtime = buildBgProcessToolsRuntime({ workspaceRoot: ws, manager: mgr });
    try {
      const fileRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'readme-说明.txt' });
      expect(fileRes.ok).toBe(false);
      if (!fileRes.ok) expect(fileRes.error).toMatch(/not a directory/i);

      const nestedUnderFile = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'readme-说明.txt/sub' });
      expect(nestedUnderFile.ok).toBe(false);
      if (!nestedUnderFile.ok) {
        expect(nestedUnderFile.error).toMatch(
          process.platform === 'win32' ? /not a directory|does not exist/i : /not a directory/i,
        );
      }

      if (hasBrokenLink) {
        const brokenRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: '悬空 链接' });
        expect(brokenRes.ok).toBe(false);
        if (!brokenRes.ok) expect(brokenRes.error).toMatch(/does not exist/i);
      }

      const missingRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'missing-目录' });
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) expect(missingRes.error).toMatch(/does not exist/i);

      const toolFileRes = await runtime.execute({
        name: 'bg_process',
        input: { action: 'start', command: 'echo ok', cwd: 'readme-说明.txt' },
      });
      expect(toolFileRes?.ok).toBe(false);
      expect(toolFileRes?.isError).toBe(true);
      const parsed = JSON.parse(toolFileRes!.content) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/not a directory/i);

      const okCommand =
        process.platform === 'win32'
          ? `& '${process.execPath.replaceAll("'", "''")}' -e "console.log('UNICODE_CWD_OK')"`
          : `${JSON.stringify(process.execPath)} -e "console.log('UNICODE_CWD_OK')"`;
      const okRes = mgr.startTask({
        workspaceRoot: ws,
        command: okCommand,
        cwd: '子目录 空间',
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        await expect
          .poll(() => {
            const logs = mgr.getLogs(okRes.task.taskId, 4000, ws);
            return logs.ok ? logs.logs : '';
          }, { timeout: 8000 })
          .toContain('UNICODE_CWD_OK');
      }
    } finally {
      await mgr.stopAll();
    }
  });
});

describe.skipIf(process.platform === 'win32')('BackgroundProcessManager POSIX process-group cleanup', () => {
  async function startLauncherAndAwaitExit(mgr: BackgroundProcessManager, ws: string, pidFile: string) {
    const started = mgr.startTask({
      workspaceRoot: ws,
      label: 'launcher-worker',
      command: buildLauncherCommand(pidFile),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);

    const grandchildPid = await waitForPidFile(pidFile);
    await expect
      .poll(() => mgr.listTasks(ws).find((t) => t.taskId === started.task.taskId)?.status, { timeout: 4000 })
      .toBe('exited');
    expect(isPidAlive(grandchildPid)).toBe(true);
    return { taskId: started.task.taskId, shellPid: started.task.pid!, grandchildPid };
  }

  it('reaps launcher-shell grandchildren on stopTask and keeps repeated stops idempotent', async () => {
    const ws = makeUnicodeTempDir();
    const mgr = new BackgroundProcessManager();
    let grandchildPid = 0;
    try {
      const launched = await startLauncherAndAwaitExit(mgr, ws, join(ws, 'grandchild-stopTask.pid'));
      grandchildPid = launched.grandchildPid;

      const firstStop = await mgr.stopTask(launched.taskId, ws);
      expect(firstStop.ok).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(false);

      const killSpy = vi.spyOn(process, 'kill');
      const secondStop = await mgr.stopTask(launched.taskId, ws);
      expect(secondStop.ok).toBe(true);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });

  it('reaps launcher-shell grandchildren only for the target workspace on stopTasksForWorkspace', async () => {
    const wsA = makeUnicodeTempDir('osmat-bg-工作区A ');
    const wsB = makeUnicodeTempDir('osmat-bg-工作区B ');
    const mgr = new BackgroundProcessManager();
    let pidA = 0;
    let pidB = 0;
    try {
      const taskA = await startLauncherAndAwaitExit(mgr, wsA, join(wsA, 'gc-a.pid'));
      const taskB = await startLauncherAndAwaitExit(mgr, wsB, join(wsB, 'gc-b.pid'));
      pidA = taskA.grandchildPid;
      pidB = taskB.grandchildPid;

      await mgr.stopTasksForWorkspace(wsA);
      expect(isPidAlive(pidA)).toBe(false);
      expect(isPidAlive(pidB)).toBe(true);

      await mgr.stopTasksForWorkspace(wsB);
      expect(isPidAlive(pidB)).toBe(false);
    } finally {
      await mgr.stopAll();
      for (const pid of [pidA, pidB]) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it('reaps launcher-shell grandchildren on stopAll even after history pruning threshold is exceeded', async () => {
    const ws = makeUnicodeTempDir('osmat-bg-清理 测试-');
    const mgr = new BackgroundProcessManager();
    let grandchildPid = 0;
    try {
      const launched = await startLauncherAndAwaitExit(mgr, ws, join(ws, 'gc-prune.pid'));
      grandchildPid = launched.grandchildPid;

      // Start and finish > 24 short tasks to trigger pruneHistory().
      for (let i = 0; i < 26; i += 1) {
        const res = mgr.startTask({ workspaceRoot: ws, command: 'true' });
        expect(res.ok).toBe(true);
        if (res.ok) {
          await expect
            .poll(() => mgr.listTasks(ws).find((t) => t.taskId === res.task.taskId)?.status, { timeout: 3000 })
            .toBe('exited');
        }
      }

      // Launcher task must still be retained while its process group is alive.
      expect(mgr.listTasks(ws).some((t) => t.taskId === launched.taskId)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      await mgr.stopAll();
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      await mgr.stopAll();
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });
});

describe('BackgroundProcessManager POSIX process-group ownership (pure mock)', () => {
  it('does not send any termination signal after parent exit, natural descendant exit, and PGID reuse', async () => {
    const ws = makeUnicodeTempDir('osmat-bg-mock-');
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    try {
      const reusedPid = 42424;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const statusPipe = new PassThrough();
      const fakeGuardian = Object.assign(new EventEmitter(), {
        pid: reusedPid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin,
        stdout,
        stderr,
        stdio: [stdin, stdout, stderr, statusPipe],
      }) as unknown as ChildProcess;

      const mockSpawn = vi.fn(() => fakeGuardian) as unknown as typeof spawn;
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      const mgr = new BackgroundProcessManager({ spawnProcess: mockSpawn });
      const started = mgr.startTask({ workspaceRoot: ws, command: 'worker &', label: 'mock-launcher' });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error(started.error);
      expect(started.task.pid).toBe(reusedPid);

      // 1. Parent launcher shell exits while descendants are still alive (guardian stays alive).
      statusPipe.write('0\n');
      const afterParentExit = mgr.listTasks(ws).find((t) => t.taskId === started.task.taskId);
      expect(afterParentExit?.status).toBe('exited');
      expect(afterParentExit?.exitCode).toBe(0);

      // 2. Descendants exit naturally -> sentinel pipe closes -> guardian exits and releases ownership.
      (fakeGuardian as unknown as { exitCode: number | null }).exitCode = 0;
      statusPipe.end();
      fakeGuardian.emit('exit', 0, null);
      fakeGuardian.emit('close', 0, null);

      // 3. OS reuses numeric PID/PGID 42424 for an unrelated live process (killSpy returns true for -42424 / 42424).
      killSpy.mockClear();

      // 4. Stopping the old task (via stopTask and stopAll) must NOT send any signal to the reused PGID.
      const stopRes = await mgr.stopTask(started.task.taskId, ws);
      expect(stopRes.ok).toBe(true);
      await mgr.stopAll();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});

function createFakeChild(pid: number) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const statusPipe = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, statusPipe],
  }) as unknown as ChildProcess;
  return { child, stdin, stdout, stderr, statusPipe };
}

describe('BackgroundProcessManager per-workspace cap, global ceiling, and history pruning', () => {
  it('isolates Workspace B when Workspace A reaches the 6-task per-workspace cap, bounds logs, and leaves zero residual processes', async () => {
    const wsA = makeUnicodeTempDir('osmat-bg-工作区A 隔离-');
    const wsB = makeUnicodeTempDir('osmat-bg-工作区B 隔离-');
    const mgr = new BackgroundProcessManager();
    const rtB = buildBgProcessToolsRuntime({ workspaceRoot: wsB, manager: mgr });
    const spawnedPids: number[] = [];

    const idleCmd =
      process.platform === 'win32'
        ? `& '${process.execPath.replaceAll("'", "''")}' -e "setInterval(() => {}, 1000)"`
        : `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`;
    const bigLogCmd =
      process.platform === 'win32'
        ? `& '${process.execPath.replaceAll("'", "''")}' -e "process.stdout.write('B'.repeat(300 * 1024)); setInterval(() => {}, 1000)"`
        : `${JSON.stringify(process.execPath)} -e "process.stdout.write('B'.repeat(300 * 1024)); setInterval(() => {}, 1000)"`;

    try {
      const wsATaskIds: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = mgr.startTask({ workspaceRoot: wsA, command: idleCmd, label: `wsA-${i}` });
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(res.error);
        wsATaskIds.push(res.task.taskId);
        if (res.task.pid) spawnedPids.push(res.task.pid);
      }

      // Workspace A's 7th start fails with workspace-scoped error.
      const seventhA = mgr.startTask({ workspaceRoot: wsA, command: idleCmd, label: 'wsA-7' });
      expect(seventhA.ok).toBe(false);
      if (!seventhA.ok) {
        expect(seventhA.error).toContain('Maximum 6 concurrent background processes reached for this workspace (6 active)');
      }

      // Invalid cwd is still validated before concurrency counting.
      const badCwdAtCap = mgr.startTask({ workspaceRoot: wsA, command: idleCmd, cwd: 'missing-目录' });
      expect(badCwdAtCap.ok).toBe(false);
      if (!badCwdAtCap.ok) expect(badCwdAtCap.error).toMatch(/does not exist/i);

      // Workspace B sees 0 tasks and cannot read or stop Workspace A's tasks.
      const listBefore = JSON.parse((await rtB.execute({ name: 'bg_process', input: { action: 'list' } }))!.content) as {
        ok: boolean;
        count: number;
      };
      expect(listBefore.ok).toBe(true);
      expect(listBefore.count).toBe(0);

      const crossStop = JSON.parse(
        (await rtB.execute({ name: 'bg_process', input: { action: 'stop', taskId: wsATaskIds[0] } }))!.content,
      ) as { ok: boolean; error: string };
      expect(crossStop.ok).toBe(false);
      expect(crossStop.error).toMatch(/Unknown background taskId/i);

      // Workspace B starts its own task, emits > 256 KiB logs bounded to <= 262144 bytes, and stops cleanly.
      const startB = JSON.parse(
        (await rtB.execute({ name: 'bg_process', input: { action: 'start', command: bigLogCmd, label: 'wsB-worker' } }))!.content,
      ) as { ok: boolean; task?: { taskId: string; pid: number | null } };
      expect(startB.ok).toBe(true);
      expect(startB.task?.taskId).toBeTruthy();
      const taskBId = startB.task!.taskId;
      if (startB.task?.pid) spawnedPids.push(startB.task.pid);

      const listAfter = JSON.parse((await rtB.execute({ name: 'bg_process', input: { action: 'list' } }))!.content) as {
        ok: boolean;
        count: number;
        tasks: Array<{ taskId: string }>;
      };
      expect(listAfter.count).toBe(1);
      expect(listAfter.tasks[0]?.taskId).toBe(taskBId);

      await expect
        .poll(async () => {
          const logRes = JSON.parse(
            (await rtB.execute({ name: 'bg_process', input: { action: 'logs', taskId: taskBId, tailChars: 512 } }))!.content,
          ) as { ok: boolean; logs?: string; task?: { logBytes: number } };
          return logRes.ok && (logRes.logs?.length ?? 0) > 0 ? logRes.task?.logBytes ?? 0 : 0;
        }, { timeout: 8000 })
        .toBeGreaterThan(0);

      const logsB = mgr.getLogs(taskBId, 512, wsB);
      expect(logsB.ok).toBe(true);
      if (logsB.ok) expect(logsB.task.logBytes).toBeLessThanOrEqual(262_144);

      const stopB = await mgr.stopTask(taskBId, wsB);
      expect(stopB.ok).toBe(true);
      expect(mgr.listTasks(wsA).filter((t) => t.status === 'running')).toHaveLength(6);

      await mgr.stopAll();
      for (const pid of spawnedPids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      await mgr.stopAll();
      for (const pid of spawnedPids) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it('reports distinct global-cap diagnostics with current and other workspace counts and counts active POSIX groups', async () => {
    const wsA = makeUnicodeTempDir('osmat-bg-全局A ');
    const wsB = makeUnicodeTempDir('osmat-bg-全局B ');
    const wsC = makeUnicodeTempDir('osmat-bg-全局C ');
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    try {
      let nextPid = 51000;
      const spawned: Array<ReturnType<typeof createFakeChild>> = [];
      const mockSpawn = vi.fn(() => {
        const entry = createFakeChild((nextPid += 1));
        spawned.push(entry);
        return entry.child;
      }) as unknown as typeof spawn;
      vi.spyOn(process, 'kill').mockImplementation(() => true);

      const mgr = new BackgroundProcessManager({
        spawnProcess: mockSpawn,
        maxConcurrentPerWorkspace: 2,
        maxGlobalConcurrent: 4,
      });

      // Start 2 tasks in wsA; simulate launcher shell exit on task 0 while guardian group remains active.
      const a1 = mgr.startTask({ workspaceRoot: wsA, command: 'worker-a1 &' });
      const a2 = mgr.startTask({ workspaceRoot: wsA, command: 'worker-a2' });
      expect(a1.ok && a2.ok).toBe(true);
      spawned[0]!.statusPipe.write('0\n');
      expect(mgr.listTasks(wsA).find((t) => a1.ok && t.taskId === a1.task.taskId)?.status).toBe('exited');

      // Active POSIX group still counts toward wsA's per-workspace cap.
      const a3 = mgr.startTask({ workspaceRoot: wsA, command: 'worker-a3' });
      expect(a3.ok).toBe(false);
      if (!a3.ok) {
        expect(a3.error).toContain('Maximum 2 concurrent background processes reached for this workspace (2 active)');
      }

      // Fill wsB with 2 tasks -> global active reaches 4 (including a1's active POSIX group).
      expect(mgr.startTask({ workspaceRoot: wsB, command: 'worker-b1' }).ok).toBe(true);
      expect(mgr.startTask({ workspaceRoot: wsB, command: 'worker-b2' }).ok).toBe(true);

      // wsC hits global safety ceiling with 0 active in wsC and 4 active in other workspaces.
      const c1Blocked = mgr.startTask({ workspaceRoot: wsC, command: 'worker-c1' });
      expect(c1Blocked.ok).toBe(false);
      if (!c1Blocked.ok) {
        expect(c1Blocked.error).toContain('Global limit of 4 concurrent background processes reached');
        expect(c1Blocked.error).toContain('0 active in this workspace, 4 active in other workspaces');
      }

      // Release a1's POSIX group -> global drops to 3 -> wsC starts 1 task (global = 4).
      spawned[0]!.statusPipe.end();
      spawned[0]!.child.emit('exit', 0, null);
      spawned[0]!.child.emit('close', 0, null);

      const c1Ok = mgr.startTask({ workspaceRoot: wsC, command: 'worker-c1' });
      expect(c1Ok.ok).toBe(true);

      // wsC now has 1 active (under its per-workspace cap of 2), but global is 4 (1 local, 3 other).
      const c2Blocked = mgr.startTask({ workspaceRoot: wsC, command: 'worker-c2' });
      expect(c2Blocked.ok).toBe(false);
      if (!c2Blocked.ok) {
        expect(c2Blocked.error).toContain('Global limit of 4 concurrent background processes reached');
        expect(c2Blocked.error).toContain('1 active in this workspace, 3 active in other workspaces');
      }
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('prunes completed history per workspace (24 each) without evicting other workspaces and enforces global 96 ceiling', () => {
    const wsA = makeUnicodeTempDir('osmat-bg-历史A ');
    const wsB = makeUnicodeTempDir('osmat-bg-历史B ');
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    try {
      let nextPid = 61000;
      const spawned: Array<ReturnType<typeof createFakeChild>> = [];
      const mockSpawn = vi.fn(() => {
        const entry = createFakeChild((nextPid += 1));
        spawned.push(entry);
        return entry.child;
      }) as unknown as typeof spawn;

      const mgr = new BackgroundProcessManager({ spawnProcess: mockSpawn });

      const finishLatest = (logText?: string) => {
        const latest = spawned[spawned.length - 1]!;
        if (logText) latest.stdout.write(Buffer.from(logText, 'utf8'));
        latest.statusPipe.write('0\n');
        latest.statusPipe.end();
        latest.child.emit('exit', 0, null);
        latest.child.emit('close', 0, null);
      };

      // Workspace B finishes 3 tasks with logs.
      const wsBIds: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const res = mgr.startTask({ workspaceRoot: wsB, command: `echo b-${i}` });
        expect(res.ok).toBe(true);
        if (res.ok) wsBIds.push(res.task.taskId);
        finishLatest(`LOG_B_${i}`);
      }

      // Workspace A finishes 28 short tasks -> pruned to 24 for wsA without evicting wsB.
      for (let i = 0; i < 28; i += 1) {
        const res = mgr.startTask({ workspaceRoot: wsA, command: `echo a-${i}` });
        expect(res.ok).toBe(true);
        finishLatest(`LOG_A_${i}`);
      }

      expect(mgr.listTasks(wsA)).toHaveLength(24);
      expect(mgr.listTasks(wsB)).toHaveLength(3);
      for (let i = 0; i < wsBIds.length; i += 1) {
        const logs = mgr.getLogs(wsBIds[i]!, 500, wsB);
        expect(logs.ok).toBe(true);
        if (logs.ok) expect(logs.logs).toContain(`LOG_B_${i}`);
      }

      // Keep 1 active task in wsB, then create 5 more workspaces completing 24 tasks each (> 96 total).
      const activeB = mgr.startTask({ workspaceRoot: wsB, command: 'sleep 60' });
      expect(activeB.ok).toBe(true);
      const extraWorkspaces = Array.from({ length: 5 }, (_, idx) => makeUnicodeTempDir(`osmat-bg-历史G${idx} `));
      for (const ws of extraWorkspaces) {
        for (let i = 0; i < 24; i += 1) {
          const res = mgr.startTask({ workspaceRoot: ws, command: `echo ${i}` });
          expect(res.ok).toBe(true);
          finishLatest();
        }
      }

      const allTasks = mgr.listTasks();
      const inactiveTasks = allTasks.filter((t) => t.status !== 'running');
      expect(inactiveTasks).toHaveLength(96);
      expect(activeB.ok && allTasks.some((t) => t.taskId === activeB.task.taskId)).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});

