/**
 * Sidebar gateway status and error banner (`SidebarStatusBanner.tsx`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep files under the 800-line ceiling and
 * render concise bilingual offline-cached feedback even when `hub.error` is empty.
 * Author: Tanner
 */
import { useMemo } from 'react';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGatewayPhase } from '../state/agentHubFsm';

export interface ResolvedSidebarStatusBanner {
  kind: 'error' | 'offline';
  summary: string;
  detail: string;
}

export function resolveSidebarStatusBanner(
  error: string,
  gatewayPhase: AgentHubGatewayPhase | undefined,
  isEn: boolean,
): ResolvedSidebarStatusBanner | null {
  if (error.trim()) {
    const formatted = formatAgentHubBannerError(error, isEn);
    if (!formatted.summary) return null;
    return { kind: 'error', summary: formatted.summary, detail: formatted.detail };
  }
  if (gatewayPhase === 'offline_cached') {
    return {
      kind: 'offline',
      summary: isEn ? 'Offline · showing cached sessions' : '当前离线 · 正在显示已缓存会话',
      detail: '',
    };
  }
  if (gatewayPhase === 'auth_required') {
    return {
      kind: 'error',
      summary: isEn ? 'Sign-in required · please sign in again' : '需要重新登录 · 请重新登录后继续',
      detail: '',
    };
  }
  if (gatewayPhase === 'error') {
    return {
      kind: 'error',
      summary: isEn ? 'Gateway error · retrying connection' : '网关连接异常 · 正在后台重试',
      detail: '',
    };
  }
  return null;
}

export interface SidebarStatusBannerProps {
  error: string;
  gatewayPhase?: AgentHubGatewayPhase;
  isEn: boolean;
}

export function SidebarStatusBanner({ error, gatewayPhase, isEn }: SidebarStatusBannerProps) {
  const banner = useMemo(
    () => resolveSidebarStatusBanner(error, gatewayPhase, isEn),
    [error, gatewayPhase, isEn],
  );
  if (!banner) return null;
  if (banner.kind === 'offline') {
    return (
      <div className="sidebar-ws-error ah-sb-error-card ah-sb-offline-card" role="status">
        <span className="ah-sb-offline-summary">{banner.summary}</span>
      </div>
    );
  }
  return (
    <div className="sidebar-ws-error ah-sb-error-card" role="alert">
      <span className="ah-sb-error-summary">{banner.summary}</span>
      {banner.detail && banner.detail !== banner.summary ? (
        <details className="ah-sb-error-details">
          <summary>{isEn ? 'Details' : '详情'}</summary>
          <p className="ah-sb-error-detail-text">{banner.detail}</p>
        </details>
      ) : null}
    </div>
  );
}
