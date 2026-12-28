/**
 * Shared local `osmat-runner` auto-bind route, login-generation fencing, and post-bind confirmation helpers.
 * Keeps `routes-agenthub-v3.ts` focused while fencing both manual auto-bind and post-login SSO auto-bind.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentHubRouteContext } from './routes-agenthub-v3.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import {
  doesBindOutcomeMatchTarget,
  normalizeRunnerBindGatewayUrl,
  resolveAutoBindPreflightFailure,
  type DesktopRunnerStatus,
} from './runner-status-probe.js';

export function enrichRunnerAccountBindingStatus(
  status: DesktopRunnerStatus,
  ctx: Pick<AgentHubRouteContext, 'agentHubClient' | 'runnerSidecar'>,
): DesktopRunnerStatus {
  if (typeof ctx.agentHubClient?.getStatusSummary !== 'function') return status;
  const summary = ctx.agentHubClient.getStatusSummary();
  if (!summary.configured || !summary.hasAuth || !summary.baseUrl) {
    return status;
  }
  const confirmed = ctx.runnerSidecar.hasConfirmedBindingFor(summary.baseUrl, summary.authFingerprint);
  const normalizedBound = normalizeRunnerBindGatewayUrl(status.boundGateway);
  const normalizedTarget = normalizeRunnerBindGatewayUrl(summary.baseUrl);
  const sameGatewayBound = Boolean(normalizedBound && normalizedTarget && normalizedBound === normalizedTarget);
  return {
    ...status,
    accountBindingConfirmed: confirmed.bound,
    accountBindingMismatch: sameGatewayBound && !confirmed.bound,
  };
}

export function sendLoginSuperseded(res: ServerResponse): true {
  sendJson(res, 409, { ok: false, error: 'LOGIN_SUPERSEDED', message: '登录已被后续操作取代。' });
  return true;
}

async function finalizeMatchedRunnerBind(
  ctx: AgentHubRouteContext,
  targetGateway: string,
  authFingerprint: string | undefined,
  deviceId: string | null | undefined,
): Promise<void> {
  ctx.runnerSidecar.syncGatewayHint(targetGateway, authFingerprint);
  ctx.localRunnerDirect?.invalidateAccountCaches();
  if (deviceId) {
    await ctx.crossDeviceBridge?.announceLocalRemoteControl(deviceId).catch(() => { /* best effort */ });
  }
}

export async function handleDesktopRunnerAutoBindRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AgentHubRouteContext,
): Promise<true> {
  const { agentHubClient, runnerSidecar } = ctx;
  const body = await readJsonBody(req);
  const forceRebind = body.forceRebind === true;
  const generation = agentHubClient.loginGeneration;
  const current = () => generation === agentHubClient.loginGeneration;
  const summary = agentHubClient.getStatusSummary();
  if (!summary.configured || !summary.hasAuth) {
    sendJson(res, 401, {
      ok: false,
      error: 'AGENTHUB_UNAUTHENTICATED',
      message: '请先使用 AgentHub 账号登录，再一键绑定本机 osmat-runner。',
    });
    return true;
  }
  if (!forceRebind) {
    const confirmed = runnerSidecar.hasConfirmedBindingFor(summary.baseUrl, summary.authFingerprint);
    if (confirmed.bound && confirmed.deviceId) {
      const st = await runnerSidecar.getStatus(false);
      if (!current()) return sendLoginSuperseded(res);
      runnerSidecar.syncGatewayHint(summary.baseUrl, summary.authFingerprint);
      await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
      if (!current()) return sendLoginSuperseded(res);
      sendJson(res, 200, {
        ok: true,
        alreadyBound: true,
        deviceId: confirmed.deviceId,
        boundGateway: confirmed.boundGateway,
        status: enrichRunnerAccountBindingStatus(st, ctx),
        message: '本机 osmat-runner 已绑定至同一平台网关',
      });
      return true;
    }
  }
  const runnerState = await runnerSidecar.getStatus(true);
  if (!current()) return sendLoginSuperseded(res);
  const preflightFailure = resolveAutoBindPreflightFailure(runnerState);
  if (preflightFailure) {
    sendJson(res, preflightFailure.statusCode, preflightFailure);
    return true;
  }
  if (!runnerState.running && !runnerState.runnerStarting && !runnerState.binaryFound) {
    sendJson(res, 502, {
      ok: false,
      status: runnerState,
      error: 'RUNNER_BINARY_MISSING',
      message: '未检测到本机 osmat-runner 程序，无法自动绑定。',
    });
    return true;
  }
  const codeRes = await agentHubClient.createDeviceBindingCode(300);
  if (!current()) return sendLoginSuperseded(res);
  if (!codeRes.ok || !codeRes.bindingCode) {
    sendJson(res, codeRes.status || 502, {
      ok: false,
      error: codeRes.code ?? 'BINDING_CODE_FAILED',
      message: codeRes.message ?? '向平台申请一次性设备绑定码失败。',
    });
    return true;
  }
  const targetGateway = codeRes.baseUrl || summary.baseUrl;
  const bindRes = await runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode, {
    forceRebind,
    authFingerprint: summary.authFingerprint,
    isCurrent: current,
  });
  if (!current()) return sendLoginSuperseded(res);
  if (doesBindOutcomeMatchTarget(bindRes, targetGateway, summary.authFingerprint)) {
    await finalizeMatchedRunnerBind(ctx, targetGateway, summary.authFingerprint, bindRes.deviceId);
  }
  if (!current()) return sendLoginSuperseded(res);
  const responseBody = bindRes.status
    ? { ...bindRes, status: enrichRunnerAccountBindingStatus(bindRes.status, ctx) }
    : bindRes;
  sendJson(res, bindRes.statusCode ?? (bindRes.ok ? 200 : 502), responseBody);
  return true;
}

export async function tryAutoBindRunnerAfterLogin(
  ctx: AgentHubRouteContext,
  outcomeBody: Record<string, unknown>,
  boundBaseUrl: string,
  authFingerprint: string | undefined,
  current: () => boolean,
): Promise<void> {
  const { agentHubClient, runnerSidecar } = ctx;
  const confirmed = runnerSidecar.hasConfirmedBindingFor(boundBaseUrl, authFingerprint);
  if (confirmed.bound) {
    outcomeBody.runnerBinding = { attempted: false, bound: true, alreadyBound: true, deviceId: confirmed.deviceId };
    runnerSidecar.syncGatewayHint(boundBaseUrl, authFingerprint);
    if (confirmed.deviceId) {
      await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
    }
    return;
  }
  const st = await runnerSidecar.getStatus(true);
  if (!current()) return;
  const preflightFailure = resolveAutoBindPreflightFailure(st);
  if (preflightFailure) {
    outcomeBody.runnerBinding = {
      attempted: false,
      bound: false,
      reason: preflightFailure.error,
    };
    return;
  }
  if (!st.running && !st.runnerStarting && !st.binaryFound) return;
  const codeRes = await agentHubClient.createDeviceBindingCode(300);
  if (!current() || !codeRes.ok || !codeRes.bindingCode) return;
  const targetGateway = codeRes.baseUrl || boundBaseUrl;
  const bindRes = await runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode, {
    authFingerprint,
    isCurrent: current,
  });
  const matchedTarget = doesBindOutcomeMatchTarget(bindRes, targetGateway, authFingerprint);
  outcomeBody.runnerBinding = {
    attempted: true,
    bound: matchedTarget,
    alreadyBound: matchedTarget && Boolean(bindRes.alreadyBound),
    deviceId: matchedTarget ? (bindRes.deviceId ?? null) : null,
    ...(bindRes.error ? { reason: bindRes.error } : (!matchedTarget ? { reason: 'BIND_TARGET_MISMATCH' } : {})),
  };
  if (current() && matchedTarget) {
    await finalizeMatchedRunnerBind(ctx, targetGateway, authFingerprint, bindRes.deviceId);
  }
}
