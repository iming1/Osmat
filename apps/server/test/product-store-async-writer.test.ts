import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ProductStoreAsyncWriter, safeFileSlug } from '../src/product-store-io.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSession(sessionId: string, title: string): PersistentChatSession {
  const now = new Date().toISOString();
  return {
    sessionId,
    title,
    mode: 'auto',
    createdAt: now,
    updatedAt: now,
    entries: [],
    todos: [],
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProductStoreAsyncWriter retry backoff and ENOENT recovery', () => {
  it('retries failed background drains with backoff after a transient ENOTDIR error', async () => {
    const dir = makeTempDir('osmat-writer-enotdir-');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let session = makeSession('s-enotdir', 'v1');
    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => (id === session.sessionId ? session : undefined),
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({}),
        getSkills: () => [],
      },
      15,
    );

    const sessionsDir = join(dir, 'sessions');
    const sessionPath = join(sessionsDir, `${safeFileSlug(session.sessionId)}.json`);

    writer.markSessionDirty(session.sessionId);
    await writer.flush();
    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v1');

    // Inject transient ENOTDIR by replacing sessions/ with a regular file
    rmSync(sessionsDir, { recursive: true, force: true });
    writeFileSync(sessionsDir, 'blocker', 'utf8');

    session = makeSession('s-enotdir', 'v2-after-enotdir');
    writer.markSessionDirty(session.sessionId);

    // Wait for the initial debounced background drain to fail and log a warning
    await waitUntil(() => warnSpy.mock.calls.length >= 1, 1_000);

    // Clear the blocker and restore the directory; background retry should persist without flush()
    rmSync(sessionsDir, { force: true });
    mkdirSync(sessionsDir, { recursive: true });

    await waitUntil(() => {
      if (!existsSync(sessionPath)) return false;
      try {
        return JSON.parse(readFileSync(sessionPath, 'utf8')).title === 'v2-after-enotdir';
      } catch {
        return false;
      }
    });

    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v2-after-enotdir');
  });

  it('resets dirsEnsured on ENOENT so background retries recreate missing directories', async () => {
    const dir = makeTempDir('osmat-writer-enoent-bg-');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let session = makeSession('s-enoent-bg', 'v1');
    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => (id === session.sessionId ? session : undefined),
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({}),
        getSkills: () => [],
      },
      15,
    );

    const sessionsDir = join(dir, 'sessions');
    const sessionPath = join(sessionsDir, `${safeFileSlug(session.sessionId)}.json`);

    writer.markSessionDirty(session.sessionId);
    await writer.flush();
    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v1');

    // Remove sessions/ after dirsEnsured has already been latched true
    rmSync(sessionsDir, { recursive: true, force: true });

    session = makeSession('s-enoent-bg', 'v2-enoent-bg');
    writer.markSessionDirty(session.sessionId);

    await waitUntil(() => {
      if (!existsSync(sessionPath)) return false;
      try {
        return JSON.parse(readFileSync(sessionPath, 'utf8')).title === 'v2-enoent-bg';
      } catch {
        return false;
      }
    });

    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v2-enoent-bg');
  });

  it('keeps explicit flush fail-fast on ENOENT while recreating directories on the next flush', async () => {
    const dir = makeTempDir('osmat-writer-enoent-flush-');
    let session = makeSession('s-enoent-flush', 'v1');
    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => (id === session.sessionId ? session : undefined),
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({}),
        getSkills: () => [],
      },
      15,
    );

    const sessionsDir = join(dir, 'sessions');
    const sessionPath = join(sessionsDir, `${safeFileSlug(session.sessionId)}.json`);

    writer.markSessionDirty(session.sessionId);
    await writer.flush();
    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v1');

    rmSync(sessionsDir, { recursive: true, force: true });

    session = makeSession('s-enoent-flush', 'v2-enoent-flush');
    writer.markSessionDirty(session.sessionId);

    await expect(writer.flush()).rejects.toMatchObject({ code: 'ENOENT' });

    // Next explicit flush should recreate sessions/ and persist the re-queued session
    await writer.flush();
    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v2-enoent-flush');
  });

  it('respects pending retry backoff under continuous dirty markings while keeping explicit flush immediate', async () => {
    const dir = makeTempDir('osmat-writer-backoff-dirty-');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = makeSession('s-backoff-dirty', 'v1');
    let failWrites = false;
    let drainAttempts = 0;

    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => {
          if (id !== session.sessionId) return undefined;
          drainAttempts += 1;
          if (failWrites) throw new Error('simulated persistent write failure');
          return session;
        },
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({}),
        getSkills: () => [],
      },
      30,
    );

    // Seed dirsEnsured = true so subsequent failing drains settle deterministically on microtasks
    writer.markSessionDirty(session.sessionId);
    await writer.flush();
    expect(drainAttempts).toBe(1);

    vi.useFakeTimers();
    failWrites = true;
    drainAttempts = 0;

    // t=0ms: mark dirty -> initial debounced drain runs at t=30ms and schedules 200ms retry (t=230ms)
    writer.markSessionDirty(session.sessionId);
    await vi.advanceTimersByTimeAsync(30);
    expect(drainAttempts).toBe(1);

    // Continuously mark dirty during the 200ms backoff window (t=40..229ms)
    for (let step = 0; step < 4; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
      writer.markSessionDirty(session.sessionId);
      await vi.advanceTimersByTimeAsync(30);
      expect(drainAttempts).toBe(1);
    }
    await vi.advanceTimersByTimeAsync(39);
    expect(drainAttempts).toBe(1);

    // t=230ms: first backoff retry fires and schedules 400ms retry (t=630ms)
    await vi.advanceTimersByTimeAsync(1);
    expect(drainAttempts).toBe(2);

    // Continuously mark dirty during the 400ms backoff window (t=240..629ms)
    for (let step = 0; step < 9; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
      writer.markSessionDirty(session.sessionId);
      await vi.advanceTimersByTimeAsync(30);
      expect(drainAttempts).toBe(2);
    }
    await vi.advanceTimersByTimeAsync(39);
    expect(drainAttempts).toBe(2);

    // t=630ms: second backoff retry fires and schedules 800ms retry (t=1430ms)
    await vi.advanceTimersByTimeAsync(1);
    expect(drainAttempts).toBe(3);

    // Explicit flush() must still bypass the pending retryTimer and fail fast
    await expect(writer.flush()).rejects.toThrow('simulated persistent write failure');
    expect(drainAttempts).toBe(4);
  });
});
