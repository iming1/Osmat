import { induceSkillFromTrace, scrubSkillForSharing, type RawTraceEvent } from '@osmat/mobile-bridge';
import type { InducedMobileSkill, MobileScenarioId } from '@osmat/protocol';

interface TapNode {
  id: number;
  label: string;
  x: number;
  y: number;
}

interface TapSurface {
  packageName: string;
  displayId: number;
  width: number;
  height: number;
  nodes: TapNode[];
}

export interface TapTrace {
  packageName: string;
  displayId: number;
  width: number;
  height: number;
  scenario: MobileScenarioId;
  events: RawTraceEvent[];
}

const navigation = new Set(['搜索', '搜索栏', '搜索框', '购物车', '播放', '下一节', '返回', '首页', '课程', '比价']);

export function readTapSurface(payload: Record<string, unknown> | null): TapSurface | null {
  if (payload?.ok !== true || payload.armed !== true || payload.code !== 'OK' || payload.cashierBlocked || payload.cashierDetected) return null;
  const screen = payload.screen as Record<string, unknown> | undefined;
  if (screen?.mode !== 'main_screen' || !Array.isArray(screen.elements)) return null;
  const { packageName, width, height, displayId } = screen;
  if (typeof packageName !== 'string' || !packageName || displayId !== 0 ||
      /^(dev\.tanner\.osmat|com\.android\.|com\.google\.android\.permissioncontroller)/.test(packageName) ||
      typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height) ||
      width <= 0 || height <= 0) return null;
  const nodes: TapNode[] = [];
  for (const item of screen.elements) {
    if (!item || item.packageName !== packageName || !Number.isInteger(item.id) || item.id < 1 ||
        item.clickable !== true || item.editable !== false || !Array.isArray(item.bounds) ||
        item.bounds.length !== 4 || !item.bounds.every(Number.isInteger)) continue;
    const [left, top, right, bottom] = item.bounds as [number, number, number, number];
    if (left < 0 || top < 0 || right > width || bottom > height || left >= right || top >= bottom) continue;
    const label = item.text || item.desc;
    if (!navigation.has(label)) continue;
    const safe = scrubSkillForSharing({ skillName: 'Navigation', appPackage: packageName, entryTexts: [label], rawNotes: '' });
    if (safe.blockedHighRisk || safe.exportedPackage !== packageName || safe.sanitizedEntryChecks[0] !== label) continue;
    nodes.push({ id: item.id, label, x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) });
  }
  return { packageName, displayId, width, height, nodes };
}

export function beginTapTrace(surface: TapSurface, scenario: MobileScenarioId): TapTrace {
  const { packageName, displayId, width, height } = surface;
  return { packageName, displayId, width, height, scenario, events: [] };
}

export function confirmedTap(
  surface: TapSurface, node: TapNode, result: Record<string, unknown>,
): RawTraceEvent | null {
  const after = readTapSurface(result);
  const receipt = Array.isArray(result.steps) && result.steps.length === 1 ? result.steps[0] : null;
  if (!after || after.packageName !== surface.packageName || after.displayId !== surface.displayId ||
      receipt?.ok !== true || receipt.action !== `tap #${node.id}` || receipt.x !== node.x || receipt.y !== node.y) return null;
  return { kind: 'tap', x: node.x, y: node.y, timestampMs: Date.now(), uiLabel: node.label, isSoftKeyboard: false };
}

export function compileTapTrace(trace: TapTrace): InducedMobileSkill {
  if (!trace.events.length) throw new Error('Empty tap trace');
  return induceSkillFromTrace({
    name: 'Navigation', scenarioId: trace.scenario, targetPackage: trace.packageName,
    recordedWidth: trace.width, recordedHeight: trace.height, rawEvents: trace.events,
  });
}

export function resolveReplayTap(skill: InducedMobileSkill, index: number, surface: TapSurface | null) {
  const anchor = skill.anchors[index];
  if (!surface || skill.targetPackage !== surface.packageName || !anchor || skill.steps[index + 1]?.op !== 'tap_norm_anchor') return null;
  const matches = surface.nodes.filter(node => node.label === anchor.label);
  const node = matches[0];
  if (!node || matches.length !== 1 || Math.abs(node.x / surface.width - anchor.xNorm) > 0.04 ||
      Math.abs(node.y / surface.height - anchor.yNorm) > 0.04) return null;
  return node;
}
