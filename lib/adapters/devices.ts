/**
 * 设备中心数据源：把 /devices 的服务端状态映射为 v9 设备卡片。
 *
 * 映射是纯函数，单独导出便于固定文案与时间格式；
 * 后端不可用或未配置时返回本机降级项，不阻塞设备页。
 */
import type {
  V9DeviceSource,
  V9DeviceStatus,
  V9DeviceView,
} from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';
import { isLive } from './live';
import type { DeviceDescriptor } from '../device-identity';

// 设备身份依赖 AsyncStorage / expo-device 等原生模块；只在真正调用设备页时
// 动态加载，避免仅导入适配层（如纯映射单测）就拉起原生依赖。
async function readIdentity(): Promise<DeviceDescriptor> {
  const { readDeviceDescriptor } = await import('../device-identity');
  return readDeviceDescriptor('foreground');
}

type LiveDevice = {
  id?: string;
  name?: string;
  model?: string;
  platform?: string;
  osName?: string;
  osVersion?: string;
  appVersion?: string;
  status?: string;
  lastSeenAt?: string | null;
};

export const DEVICE_STATUS_LABEL: Record<V9DeviceStatus, string> = {
  online: '在线',
  background: '后台',
  offline: '离线',
};

const STATUS_ORDER: Record<V9DeviceStatus, number> = {
  online: 0,
  background: 1,
  offline: 2,
};

function normalizeStatus(value: string | undefined): V9DeviceStatus {
  return value === 'online' || value === 'background' || value === 'offline'
    ? value
    : 'offline';
}

/** 用服务端时间做相对展示，避免手机时钟偏差。 */
export function formatDeviceLastSeen(
  serverTime: string,
  lastSeenAt?: string | null
): string {
  if (!lastSeenAt) return '';

  const now = Date.parse(serverTime);
  const seen = Date.parse(lastSeenAt);

  if (!Number.isFinite(now) || !Number.isFinite(seen)) return '';

  const diff = Math.max(0, now - seen);

  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / (60 * 1000))} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) {
    return `${Math.floor(diff / (60 * 60 * 1000))} 小时前`;
  }
  if (diff < 7 * 24 * 60 * 60 * 1000) {
    return `${Math.floor(diff / (24 * 60 * 60 * 1000))} 天前`;
  }

  const date = new Date(seen);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function toV9Device(
  raw: LiveDevice,
  currentId: string,
  serverTime: string
): V9DeviceView {
  const id = typeof raw.id === 'string' ? raw.id : '';
  const status = normalizeStatus(raw.status);
  const model = typeof raw.model === 'string' ? raw.model : '';
  const system = [raw.osName, raw.osVersion].filter(Boolean).join(' ');

  return {
    id,
    name: raw.name || model || '未知设备',
    model,
    system,
    appVersion: typeof raw.appVersion === 'string' ? raw.appVersion : '',
    status,
    statusLabel: DEVICE_STATUS_LABEL[status],
    lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : null,
    lastSeenLabel: formatDeviceLastSeen(serverTime, raw.lastSeenAt),
    isCurrent: Boolean(id) && id === currentId,
  };
}

function localView(
  identity: DeviceDescriptor,
  notice?: string
): V9DeviceView {
  return {
    id: identity.deviceId,
    name: identity.name,
    model: identity.model,
    system: [identity.osName, identity.osVersion].filter(Boolean).join(' '),
    appVersion: identity.appVersion,
    status: 'online',
    statusLabel: '本机',
    lastSeenAt: new Date().toISOString(),
    lastSeenLabel: '刚刚',
    isCurrent: true,
    ...(notice ? { notice } : {}),
  };
}

export function createDeviceSource(): V9DeviceSource {
  return {
    async local() {
      return localView(await readIdentity());
    },

    async list() {
      const identity = await readIdentity();

      if (!isLive()) {
        return [localView(identity)];
      }

      try {
        const response = await apiFetch(API_PATHS.devices);
        const payload: unknown = await response.json();
        const data =
          payload && typeof payload === 'object'
            ? (payload as {
                devices?: LiveDevice[];
                serverTime?: string;
                disabled?: boolean;
              })
            : {};

        if (data.disabled) {
          return [localView(identity, '设备中心未启用')];
        }

        const serverTime =
          typeof data.serverTime === 'string'
            ? data.serverTime
            : new Date().toISOString();
        const rows = Array.isArray(data.devices) ? data.devices : [];
        const devices = rows
          .map((row) => toV9Device(row, identity.deviceId, serverTime))
          .filter((device) => device.id)
          .sort(
            (a, b) =>
              Number(b.isCurrent) - Number(a.isCurrent) ||
              STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
          );

        // 心跳可能还没落库：当前设备不在列表时补一条本机项，保证本机行始终可见。
        if (!devices.some((device) => device.isCurrent)) {
          devices.unshift(
            localView(identity, devices.length ? '本机尚未登记' : '还没有设备登记')
          );
        }

        return devices;
      } catch {
        return [localView(identity, '设备服务暂不可用')];
      }
    },
  };
}
