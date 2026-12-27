import type { ExecutionPlane, ModelCapabilityTier } from './model.js';
import type { GuardrailId, HarnessMode } from './harness.js';

/**
 * Decoupled Plugin Ecosystem (Magpie, AgentHub, Hermes, Custom MCP/DIY) & Self-Hosted DIY Config.
 */

export type PluginCategory =
  | 'gateway'
  | 'workstation-fleet'
  | 'cloud-runtime'
  | 'mobile-edge'
  | 'mcp-capability'
  | 'artifact-bridge';

export type OsmatPluginSettingsFieldType =
  | 'boolean'
  | 'text'
  | 'url'
  | 'secret'
  | 'select'
  | 'number';

export interface OsmatPluginSettingsSelectOption {
  value: string;
  label: string;
  labelEn?: string;
}

export interface OsmatPluginSettingsFieldBase {
  key: string;
  type: OsmatPluginSettingsFieldType;
  label: string;
  labelEn?: string;
  description?: string;
  descriptionEn?: string;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  placeholderEn?: string;
}

export interface OsmatPluginBooleanField extends OsmatPluginSettingsFieldBase {
  type: 'boolean';
  defaultValue?: boolean;
}

export interface OsmatPluginTextField extends OsmatPluginSettingsFieldBase {
  type: 'text';
  defaultValue?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface OsmatPluginUrlField extends OsmatPluginSettingsFieldBase {
  type: 'url';
  defaultValue?: string;
  allowedProtocols?: readonly ('http:' | 'https:')[] | ('http:' | 'https:')[];
}

export interface OsmatPluginSecretField extends OsmatPluginSettingsFieldBase {
  type: 'secret';
  hasValue?: boolean;
  maskedPreview?: string;
  allowClear?: boolean;
}

export interface OsmatPluginSelectField extends OsmatPluginSettingsFieldBase {
  type: 'select';
  defaultValue?: string;
  options: readonly OsmatPluginSettingsSelectOption[] | OsmatPluginSettingsSelectOption[];
}

export interface OsmatPluginNumberField extends OsmatPluginSettingsFieldBase {
  type: 'number';
  defaultValue?: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
}

export type OsmatPluginSettingsField =
  | OsmatPluginBooleanField
  | OsmatPluginTextField
  | OsmatPluginUrlField
  | OsmatPluginSecretField
  | OsmatPluginSelectField
  | OsmatPluginNumberField;

export type OsmatPluginSettingsValue = boolean | string | number;
export type OsmatPluginSettingsValues = Record<string, OsmatPluginSettingsValue>;

export type OsmatPluginUiSlotKind = 'settings' | 'usage' | 'header' | 'stage';

export interface OsmatPluginUiSlotDescriptor {
  slot: OsmatPluginUiSlotKind;
  title: string;
  titleEn?: string;
  detail?: string;
  detailEn?: string;
  icon?: string;
  order?: number;
  requiredCapability?: string;
  subViewId?: string;
  stageId?: string;
  shortcutHint?: string;
}

export interface OsmatPluginManifest {
  id: string;
  name: string;
  version: string;
  category: PluginCategory;
  installed?: boolean;
  enabled: boolean;
  status: 'ready' | 'degraded' | 'disconnected' | 'disabled';
  endpoint?: string;
  description: string;
  capabilities: string[];
  redlineNote?: string;
  settingsSchema?: readonly OsmatPluginSettingsField[] | OsmatPluginSettingsField[];
  uiSlots?: readonly OsmatPluginUiSlotDescriptor[] | OsmatPluginUiSlotDescriptor[];
}

export interface MagpieRouteHop {
  candidate: string;
  effort?: string;
  status: 'selected' | 'rate_limited_429' | 'timeout' | 'healthy_fallback';
  latencyMs: number;
}

export interface MagpieRouteTelemetry {
  sessionId: string;
  askedModel: string;
  resolvedModel: string;
  resolvedProvider: string;
  cacheAffinityHit: boolean;
  ttftMs: number;
  hops: MagpieRouteHop[];
  mountedMcpRelays: string[];
}

export interface AgentHubWorkstation {
  runnerId: string;
  deviceName: string;
  platform: 'windows' | 'linux' | 'android';
  online: boolean;
  hostGeneration: string;
  availableAgents: string[];
  workspaces: Array<{
    workspaceId: string;
    label: string;
    activeSessions: number;
  }>;
  pendingApprovals: number;
}

export interface AgentHubRemoteSession {
  hubSessionId: string;
  runnerId: string;
  workspaceLabel: string;
  provider: 'codex' | 'claude' | 'antigravity' | 'osmat';
  title: string;
  controlState: 'preview_readonly' | 'taken_over' | 'released';
  updatedAt: string;
}

export interface DiyConfigDiagnostic {
  path: string;
  message: string;
  action: 'pruned_invalid_leaf' | 'applied_fallback';
}

export interface OsmatDiyProfile {
  profileName: string;
  selfHostedSiteUrl: string;
  defaultExecutionPlane: ExecutionPlane;
  defaultHarnessMode: HarnessMode;
  liveApiEndpoint: string;
  liveApiKey: string;
  compactionThresholdPct: number;
  enableModelSelfCompaction: boolean;
  enableHashlineOnWeakModels: boolean;
  customSystemPreamble: string;
  tierOverrides: Record<string, ModelCapabilityTier>;
  forcedGuards: GuardrailId[];
  enabledPlugins: string[];
}
