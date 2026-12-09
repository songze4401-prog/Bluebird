/**
 * 本机设备身份：安装级 UUID + 设备描述。
 *
 * 只读设备型号/系统/应用版本等展示信息，不读 Android ID / IDFV 等硬件标识；
 * UUID 持久化在 AsyncStorage，卸载重装会生成新的安装身份。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import { Platform } from 'react-native';

export const DEVICE_ID_STORAGE_KEY = 'bluebird.deviceId';

export type DevicePlatform = 'ios' | 'android' | 'web' | 'other';
export type DeviceAppState = 'foreground' | 'background';

export type DeviceDescriptor = {
  deviceId: string;
  name: string;
  model: string;
  platform: DevicePlatform;
  osName: string;
  osVersion: string;
  appVersion: string;
  appState: DeviceAppState;
};

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

let volatileId: string | null = null;

function platformOf(): DevicePlatform {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  if (Platform.OS === 'web') return 'web';
  return 'other';
}

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes.slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const variant = (
    (parseInt(hex.slice(16, 18), 16) & 0x3f) |
    0x80
  )
    .toString(16)
    .padStart(2, '0');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function createDeviceId(): string {
  try {
    const value = Crypto.randomUUID();
    if (UUID_RE.test(value)) return value;
  } catch {
    /* 回退到随机字节 */
  }

  try {
    return uuidFromBytes(Crypto.getRandomBytes(16));
  } catch {
    // 最后兜底：仅保证本次运行内唯一，不承诺跨进程稳定。
    return uuidFromBytes(
      Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))
    );
  }
}

/** 读取或生成安装级设备 ID；AsyncStorage 不可用时退化为进程内稳定 ID。 */
export async function getOrCreateDeviceId(): Promise<string> {
  if (volatileId) return volatileId;

  try {
    const saved = await AsyncStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (saved && UUID_RE.test(saved)) return saved;
  } catch {
    /* 读取失败继续生成 */
  }

  const next = createDeviceId();
  volatileId = next;

  try {
    await AsyncStorage.setItem(DEVICE_ID_STORAGE_KEY, next);
  } catch {
    /* 写失败只影响跨重启稳定性 */
  }

  return next;
}

/** 同步可读的设备展示信息（不含设备 ID）。 */
export function describeDeviceBase(): Omit<DeviceDescriptor, 'deviceId' | 'appState'> {
  const platform = platformOf();
  const modelName = Device.modelName ?? '';
  const deviceName = Device.deviceName ?? '';
  const manufacturer = Device.manufacturer ?? '';

  const name =
    modelName ||
    deviceName ||
    (platform === 'web' ? '浏览器' : '未知设备');
  const model =
    [manufacturer, modelName].filter(Boolean).join(' ').trim() ||
    modelName ||
    deviceName;
  const osName =
    platform === 'ios'
      ? 'iOS'
      : platform === 'android'
        ? 'Android'
        : platform === 'web'
          ? 'Web'
          : Device.osName || Platform.OS;
  const osVersion =
    Device.osVersion ||
    (Platform.Version !== undefined ? String(Platform.Version) : '');
  const appVersion = Constants.expoConfig?.version ?? '';

  return {
    name,
    model,
    platform,
    osName,
    osVersion,
    appVersion,
  };
}

export async function readDeviceDescriptor(
  appState: DeviceAppState = 'foreground'
): Promise<DeviceDescriptor> {
  return {
    deviceId: await getOrCreateDeviceId(),
    ...describeDeviceBase(),
    appState,
  };
}
