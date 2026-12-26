import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  assignRemoteSessionsToGroup,
  clearRemoteGroupAssignmentsForGroup,
  getActiveRemoteGroupScope,
  getRemoteSessionGroupId,
  isUnsupportedGroupGatewayError,
  readCollapsedSessionGroups,
  readRemoteSessionGroupAssignments,
  removeCollapsedSessionGroup,
  resetSessionGroupsStoreForTests,
  syncRemoteGroupScope,
  toggleCollapsedSessionGroup,
} from '../src/state/sessionGroupsStore';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
}

describe('sessionGroupsStore', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    resetSessionGroupsStoreForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('assigns, reads, unassigns, and clears remote session group mappings without touching workstation files', () => {
    const refA = { runnerId: 'r1', providerSessionId: 'Prov-1', hubSessionId: 'hub-1' };
    const refB = { runnerId: 'r1', providerSessionId: 'Prov-2', hubSessionId: 'hub-2' };

    expect(assignRemoteSessionsToGroup([refA, refB], 'grp_work')).toBe(2);
    expect(getRemoteSessionGroupId(refA, readRemoteSessionGroupAssignments())).toBe('grp_work');
    expect(getRemoteSessionGroupId({ runnerId: 'r1', providerSessionId: 'prov-1' }, readRemoteSessionGroupAssignments())).toBe('grp_work');

    expect(assignRemoteSessionsToGroup([refA], null)).toBe(1);
    expect(getRemoteSessionGroupId(refA, readRemoteSessionGroupAssignments())).toBeNull();
    expect(getRemoteSessionGroupId(refB, readRemoteSessionGroupAssignments())).toBe('grp_work');

    expect(clearRemoteGroupAssignmentsForGroup('grp_work')).toBeGreaterThan(0);
    expect(getRemoteSessionGroupId(refB, readRemoteSessionGroupAssignments())).toBeNull();
  });

  it('isolates remote group mappings per account scope and resets on platform tenant cache reset', () => {
    const ref = { runnerId: 'r1', hubSessionId: 'h1' };

    syncRemoteGroupScope('acct-a', 'https://hub.example.com', 'alice');
    assignRemoteSessionsToGroup([ref], 'grp_alice');
    expect(getRemoteSessionGroupId(ref, readRemoteSessionGroupAssignments())).toBe('grp_alice');
    const aliceScope = getActiveRemoteGroupScope();

    syncRemoteGroupScope('acct-b', 'https://hub.example.com', 'bob');
    expect(getActiveRemoteGroupScope()).not.toBe(aliceScope);
    expect(getRemoteSessionGroupId(ref, readRemoteSessionGroupAssignments())).toBeNull();

    clearPlatformTenantCaches();
    expect(getActiveRemoteGroupScope()).toBe('osmat.remoteSessionGroups.v1');
    expect(getRemoteSessionGroupId(ref, readRemoteSessionGroupAssignments())).toBeNull();
  });

  it('never treats business 404 (session_not_found / device_not_found / runner_not_found) as unsupported gateway', () => {
    expect(isUnsupportedGroupGatewayError({ status: 404, code: 'session_not_found' })).toBe(false);
    expect(isUnsupportedGroupGatewayError({ status: 404, payload: { error: 'device_not_found' } })).toBe(false);
    expect(isUnsupportedGroupGatewayError({ status: 404, payload: { code: 'runner_not_found' } })).toBe(false);

    expect(isUnsupportedGroupGatewayError({ status: 404, code: 'route_not_found' })).toBe(true);
    expect(isUnsupportedGroupGatewayError({ status: 405 })).toBe(true);
    expect(isUnsupportedGroupGatewayError({ status: 501 })).toBe(true);
  });

  it('persists collapsed folder state per device', () => {
    expect(readCollapsedSessionGroups().size).toBe(0);
    expect(toggleCollapsedSessionGroup('grp_1')).toBe(true);
    expect(readCollapsedSessionGroups().has('grp_1')).toBe(true);
    expect(toggleCollapsedSessionGroup('grp_1')).toBe(false);
    expect(readCollapsedSessionGroups().has('grp_1')).toBe(false);

    toggleCollapsedSessionGroup('grp_2');
    removeCollapsedSessionGroup('grp_2');
    expect(readCollapsedSessionGroups().has('grp_2')).toBe(false);
  });
});
