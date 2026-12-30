/**
 * 数据源装配层：把 9 个 live 数据源一次性组装成 v9 页面需要的 props。
 *
 * 这一层只做装配，不含映射规则——映射都在各自的适配器里，可单测。
 * 未配置 `EXPO_PUBLIC_API_URL` 时每个工厂返回 `undefined`，页面回落演示数据。
 */
import type {
  V9AppInfoSource,
  V9AgentPolicySource,
  V9ApprovalSource,
  V9CallSource,
  V9ChatSource,
  V9DeviceSource,
  V9FileSource,
  V9HistorySource,
  V9MemorySource,
  V9ModelSource,
  V9OfficeSource,
  V9MonitoringSource,
  V9ProfileSource,
  V9ServerConnectionSource,
  V9TaskSource,
  V9UsageSource,
  V9VoiceSource,
  V9WechatSource,
} from '../../app/v9/backend/types';

import { createAppInfoSource } from './app-info';
import { createAgentPolicySource } from './agent-policy';
import { createCallSource } from './call';
import { createChatSource } from './chat';
import { createDeviceSource } from './devices';
import { createWorkspaceFileSource } from './files';
import { createHistorySource } from './history';
import { createMemorySource } from './memory';
import { createOfficeTaskSource } from './office-files';
import { createModelSource } from './models';
import { createMonitoringSource } from './monitoring';
import { createProfileSource } from './profile';
import { createServerConnectionSource } from './server-connection';
import { createApprovalSource, createTaskSource } from './tasks';
import { createUsageSource } from './usage';
import { createVoiceSource } from './voice';
import { createWechatSource } from './wechat';

export type LiveSources = {
  appInfoSource?: V9AppInfoSource;
  agentPolicySource?: V9AgentPolicySource;
  memorySource?: V9MemorySource;
  modelSource?: V9ModelSource;
  monitoringSource?: V9MonitoringSource;
  usageSource?: V9UsageSource;
  historySource?: V9HistorySource;
  chatSource?: V9ChatSource;
  callSource?: V9CallSource;
  profileSource?: V9ProfileSource;
  fileSource?: V9FileSource;
  taskSource?: V9TaskSource;
  approvalSource?: V9ApprovalSource;
  voiceSource?: V9VoiceSource;
  deviceSource?: V9DeviceSource;
  wechatSource?: V9WechatSource;
  officeSource?: V9OfficeSource;
  serverConnectionSource?: V9ServerConnectionSource;
};

export function createLiveSources(): LiveSources {
  return {
    appInfoSource: createAppInfoSource(),
    agentPolicySource: createAgentPolicySource(),
    memorySource: createMemorySource(),
    modelSource: createModelSource(),
    monitoringSource: createMonitoringSource(),
    usageSource: createUsageSource(),
    historySource: createHistorySource(),
    chatSource: createChatSource(),
    callSource: createCallSource(),
    profileSource: createProfileSource(),
    fileSource: createWorkspaceFileSource(),
    taskSource: createTaskSource(),
    approvalSource: createApprovalSource(),
    voiceSource: createVoiceSource(),
    deviceSource: createDeviceSource(),
    wechatSource: createWechatSource(),
    officeSource: createOfficeTaskSource(),
    serverConnectionSource: createServerConnectionSource(),
  };
}

// 纯映射函数与工厂一并导出：单测直接验证规则，不需要装配整个 Root。
export { createAppInfoSource, readServerVersion } from './app-info';
export { createAgentPolicySource } from './agent-policy';
export { createCallSource } from './call';
export { createChatSource, toHistoryPage } from './chat';
export {
  createDeviceSource,
  DEVICE_STATUS_LABEL,
  formatDeviceLastSeen,
  toV9Device,
} from './devices';
export { createWorkspaceFileSource, toFileEntry } from './files';
export { formatChatTime, formatFileDate, formatFileSize, agentBadge } from './format';
export { createHistorySource, groupSessionsByDate } from './history';
export { isLive } from './live';
export { createOfficeTaskSource } from './office-files';
export {
  createMemorySource,
  MEMORY_STATUS_LABEL,
  MEMORY_TYPE_LABEL,
  MEMORY_WRITE_ACTION_LABEL,
  toV9Memory,
  toV9MemoryWrite,
} from './memory';
export { createModelSource, prettyModelName, readProviderPayload, toV9Model } from './models';
export {
  createMonitoringSource,
  formatClock,
  formatDateTime,
  formatDuration,
  formatMonitoringValue,
  formatTokenCount,
  monitoringUnitLabel,
  toAlertView,
  toHealthHead,
  toMonitoringCards,
  toStorageRows,
  toTraceDetailView,
  toTraceView,
  toTrendView,
} from './monitoring';
export { createProfileSource, toProfileView } from './profile';
export { createServerConnectionSource } from './server-connection';
export { buildUsageWindow, createUsageSource, toUsageSnapshot } from './usage';
export {
  APPROVAL_LABEL,
  createApprovalSource,
  createTaskSource,
  loadAgentNames,
  loadTasks,
  parseResultFrame,
  TASK_ACTIVE_STATUS,
  TASK_STATUS_LABEL,
  toApprovalView,
  toTaskView,
} from './tasks';
export { createVoiceSource } from './voice';
export { createWechatSource } from './wechat';
