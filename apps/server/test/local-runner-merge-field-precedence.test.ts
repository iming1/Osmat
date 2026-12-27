/**
 * Regression tests for field precedence in `mergeDiscoveryCandidates` and `mergeDedupedRemoteSessions`
 * (`local-runner-merge-field-precedence.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { mergeDedupedRemoteSessions, mergeDiscoveryCandidates } from '../src/local-runner-merge.js';

describe('mergeDiscoveryCandidates subagents precedence', () => {
  it('clears stale Cloud subagents when a fresher local candidate reports explicit subagents: []', () => {
    const merged = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'codex_sub_1',
        title: 'Root session',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_010_000,
        subagents: [{ id: 'sub-cloud-1', execution_state: 'running' }],
      }],
      [{
        provider_session_id: 'codex_sub_1',
        title: 'Root session',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
        subagents: [],
      }],
      [],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.subagents).toEqual([]);
    expect(merged[0]?.execution_state).toBe('idle');
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_020_000);
  });

  it('does not let a stale local subagents: [] clear newer Cloud subagents', () => {
    const cloudSubagents = [{ id: 'sub-cloud-fresh', execution_state: 'running' }];
    const merged = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'codex_sub_2',
        title: 'Root session',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_030_000,
        subagents: cloudSubagents,
      }],
      [{
        provider_session_id: 'codex_sub_2',
        title: 'Root session',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
        subagents: [],
      }],
      [],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.subagents).toEqual(cloudSubagents);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_030_000);
  });

  it('preserves fallback subagents when the fresher candidate omits subagents', () => {
    const fallbackSubagents = [{ id: 'sub-fallback-1', execution_state: 'idle' }];
    const merged = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'codex_sub_3',
        title: 'Root session',
        last_activity_at_ms: 1_700_000_010_000,
        subagents: fallbackSubagents,
      }],
      [{
        provider_session_id: 'codex_sub_3',
        title: 'Root session',
        last_activity_at_ms: 1_700_000_020_000,
      }],
      [],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.subagents).toEqual(fallbackSubagents);
  });
});

describe('mergeDedupedRemoteSessions binding.title precedence', () => {
  it('lets a fresher local binding title replace a stale Cloud title and [附件...] placeholder', () => {
    const merged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider_session_id: 'codex_title_1',
        provider: 'codex',
        host_generation: 'gen-1',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-1',
          provider_session_id: 'codex_title_1',
          host_generation: 'gen-1',
          title: '[附件] old placeholder title',
          last_activity_at_ms: 1_700_000_010_000,
        },
      }],
      'dev_1',
      'gen-2',
      [{
        hub_session_id: 'hub-1',
        provider_session_id: 'codex_title_1',
        provider: 'codex',
        host_generation: 'gen-2',
        title: 'Refactored Auth Middleware',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_020_000,
      }],
      new Map(),
    );

    expect(merged).toHaveLength(1);
    const binding = merged[0]?.binding as Record<string, unknown>;
    expect(binding.title).toBe('Refactored Auth Middleware');
  });

  it('lets a newer host_generation local title replace an older generation Cloud title even if Cloud timestamp is higher', () => {
    const merged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-gen',
        provider_session_id: 'codex_title_gen',
        provider: 'codex',
        host_generation: 'gen-1',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_050_000,
        binding: {
          hub_session_id: 'hub-gen',
          provider_session_id: 'codex_title_gen',
          host_generation: 'gen-1',
          title: 'Stale Gen-1 Cloud Title',
          last_activity_at_ms: 1_700_000_050_000,
        },
      }],
      'dev_1',
      'gen-2',
      [{
        hub_session_id: 'hub-gen',
        provider_session_id: 'codex_title_gen',
        provider: 'codex',
        host_generation: 'gen-2',
        title: 'Fresh Gen-2 Local Title',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      }],
      new Map(),
    );

    expect(merged).toHaveLength(1);
    const binding = merged[0]?.binding as Record<string, unknown>;
    expect(binding.title).toBe('Fresh Gen-2 Local Title');
  });

  it('preserves a fresher Cloud title when the local binding is stale on the same host_generation', () => {
    const merged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider_session_id: 'codex_title_2',
        provider: 'codex',
        host_generation: 'gen-2',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
        binding: {
          hub_session_id: 'hub-2',
          provider_session_id: 'codex_title_2',
          host_generation: 'gen-2',
          title: 'Fresher Cloud Title',
          last_activity_at_ms: 1_700_000_050_000,
        },
      }],
      'dev_1',
      'gen-2',
      [{
        hub_session_id: 'hub-2',
        provider_session_id: 'codex_title_2',
        provider: 'codex',
        host_generation: 'gen-2',
        title: 'Stale Local Title',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      }],
      new Map(),
    );

    expect(merged).toHaveLength(1);
    const binding = merged[0]?.binding as Record<string, unknown>;
    expect(binding.title).toBe('Fresher Cloud Title');
  });

  it('falls back to a non-attachment Cloud title when a fresher local binding carries an [附件...] placeholder or omits title', () => {
    const merged = mergeDedupedRemoteSessions(
      [
        {
          runner_id: 'dev_1',
          hub_session_id: 'hub-3',
          provider_session_id: 'codex_title_3',
          provider: 'codex',
          host_generation: 'gen-2',
          last_activity_at_ms: 1_700_000_010_000,
          binding: {
            hub_session_id: 'hub-3',
            provider_session_id: 'codex_title_3',
            host_generation: 'gen-2',
            title: 'Meaningful Cloud Title',
            last_activity_at_ms: 1_700_000_010_000,
          },
        },
        {
          runner_id: 'dev_1',
          hub_session_id: 'hub-4',
          provider_session_id: 'codex_title_4',
          provider: 'codex',
          host_generation: 'gen-2',
          last_activity_at_ms: 1_700_000_010_000,
          binding: {
            hub_session_id: 'hub-4',
            provider_session_id: 'codex_title_4',
            host_generation: 'gen-2',
            title: 'Retained Cloud Title',
            last_activity_at_ms: 1_700_000_010_000,
          },
        },
      ],
      'dev_1',
      'gen-2',
      [
        {
          hub_session_id: 'hub-3',
          provider_session_id: 'codex_title_3',
          provider: 'codex',
          host_generation: 'gen-2',
          title: '[附件 screenshot.png]',
          last_activity_at_ms: 1_700_000_020_000,
        },
        {
          hub_session_id: 'hub-4',
          provider_session_id: 'codex_title_4',
          provider: 'codex',
          host_generation: 'gen-2',
          last_activity_at_ms: 1_700_000_020_000,
        },
      ],
      new Map(),
    );

    expect(merged).toHaveLength(2);
    const byHub = new Map(merged.map((s) => [s.hub_session_id, s.binding as Record<string, unknown>]));
    expect(byHub.get('hub-3')?.title).toBe('Meaningful Cloud Title');
    expect(byHub.get('hub-4')?.title).toBe('Retained Cloud Title');
  });
});
