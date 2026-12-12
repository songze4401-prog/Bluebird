/**
 * 设备上下文：把用户已授权的日历 / 通讯录 / 位置 / 文件压成一段纯文本，
 * 随聊天请求单次带给服务端，模型据此回答「我明天有什么安排」这类问题。
 *
 * 边界（刻意为之）：
 * - 只在发送消息时临时读取，不落盘、不写历史、不进日志；服务端只在本次
 *   请求的 messages 里注入，不写会话。
 * - 连接页负责请求权限；发送时只做 `get*PermissionsAsync` 检查，绝不弹窗。
 * - 每类数据都有条数与总长上限，任一项失败都静默跳过，不影响正常聊天。
 * - 文件只上报文件名，不读内容。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  EntityTypes,
  getCalendarPermissionsAsync,
  getCalendarsAsync,
  getEventsAsync,
  requestCalendarPermissionsAsync,
} from 'expo-calendar';
import {
  Fields,
  SortTypes,
  getContactsAsync,
  getPermissionsAsync as getContactsPermissionsAsync,
  requestPermissionsAsync as requestContactsPermissionsAsync,
} from 'expo-contacts';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import {
  Accuracy,
  getCurrentPositionAsync,
  getForegroundPermissionsAsync,
  requestForegroundPermissionsAsync,
} from 'expo-location';
import { Platform } from 'react-native';

export const DEVICE_CONNECTIONS_KEY = 'bluebird.device-connections.v1';
/** 与连接页 id 的对应关系：只映射真正能读的系统能力。 */
export const DEVICE_KIND_BY_CONNECTION = {
  'system-calendar': 'calendar',
  'system-contacts': 'contacts',
  'system-location': 'location',
  'system-files': 'files',
} as const;

export type DeviceKind = (typeof DEVICE_KIND_BY_CONNECTION)[keyof typeof DEVICE_KIND_BY_CONNECTION];

export type DeviceConnectionState = {
  connected: boolean;
  account?: string;
  /** 文件授权时缓存的文件名列表：避免每轮聊天都去读目录。 */
  files?: string[];
  directoryUri?: string | null;
};

export type DeviceConnections = Partial<Record<DeviceKind, DeviceConnectionState>>;

export type DeviceConnectResult = {
  ok: boolean;
  account?: string;
  files?: string[];
  directoryUri?: string | null;
  error?: string;
  /** 权限被系统永久拒绝：只能去系统设置里手动开启。 */
  needsSettings?: boolean;
};

const MAX_OUTPUT_CHARS = 4000;
const CALENDAR_DAYS = 7;
const CALENDAR_EVENTS = 12;
const CONTACTS_LIMIT = 40;
const FILES_LIMIT = 30;

// 意图触发：只有用户这句话确实在问设备相关的事，才去读对应数据。
// 启发式匹配，不追求全，宁可漏判也不要把每条消息都变成一次定位请求。
const DEVICE_INTENT_PATTERNS: { kind: DeviceKind; pattern: RegExp }[] = [
  { kind: 'calendar', pattern: /日程|安排|会议|日历|议程|行程|约了|有空|提醒/ },
  { kind: 'contacts', pattern: /联系人|通讯录|电话|手机号|号码|联系方式|打给/ },
  { kind: 'location', pattern: /在哪|位置|定位|附近|周边|离我多远|坐标/ },
  { kind: 'files', pattern: /文件|文档|目录|pdf|表格|excel|word/i },
];

/** 返回这句话命中的设备能力；空数组表示不需要读任何设备数据。 */
export function detectDeviceIntent(text: string): DeviceKind[] {
  const input = String(text || '').trim();
  if (!input) return [];
  return DEVICE_INTENT_PATTERNS.filter(item => item.pattern.test(input)).map(item => item.kind);
}

function isGranted(status: { granted?: boolean; status?: string } | null | undefined): boolean {
  return Boolean(status?.granted) || status?.status === 'granted';
}

/**
 * 权限被拒时的提示：系统已禁止再次询问（canAskAgain=false）时，
 * 必须明确引导去系统设置，否则再点也不会弹窗，看起来像「点了没反应」。
 */
function deniedMessage(
  permission: { canAskAgain?: boolean } | null | undefined,
  label: string
): string {
  return permission?.canAskAgain === false
    ? `${label}权限已被系统禁止，请到系统设置里允许后重试`
    : `没有获得${label}权限`;
}

/**
 * 运行环境缺少原生模块（典型：expo-calendar 在 Expo Go 里不可用）时，
 * 原始报错是英文的 "Cannot find native module"，直接透给用户等于没说。
 */
function unavailableMessage(kind: DeviceKind): string {
  return kind === 'calendar'
    ? '当前是 Expo Go 运行环境，不包含 expo-calendar 原生模块；日历连接需要开发构建（development build）'
    : '当前运行环境缺少对应的原生模块，请改用开发构建（development build）后重试';
}

function friendlyConnectError(error: unknown, kind: DeviceKind): string {
  const raw = error instanceof Error ? error.message : String(error || '');
  if (/Cannot find native module|not available on|UnavailabilityError/i.test(raw)) {
    return unavailableMessage(kind);
  }
  return raw || '授权失败';
}

function formatEventStart(value: string | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (input: number) => String(input).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export async function loadDeviceConnections(): Promise<DeviceConnections> {
  try {
    const raw = await AsyncStorage.getItem(DEVICE_CONNECTIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as DeviceConnections) : {};
  } catch {
    return {};
  }
}

export async function saveDeviceConnections(state: DeviceConnections): Promise<void> {
  try {
    await AsyncStorage.setItem(DEVICE_CONNECTIONS_KEY, JSON.stringify(state));
  } catch {
    /* 本地持久化失败不影响当前会话 */
  }
}

async function connectCalendar(): Promise<DeviceConnectResult> {
  const permission = await requestCalendarPermissionsAsync();
  if (!isGranted(permission)) {
    return {
      ok: false,
      error: deniedMessage(permission, '日历'),
      needsSettings: permission?.canAskAgain === false,
    };
  }
  const calendars = await getCalendarsAsync(EntityTypes.EVENT);
  return { ok: true, account: `已授权 · ${calendars.length} 个日历` };
}

async function connectContacts(): Promise<DeviceConnectResult> {
  const permission = await requestContactsPermissionsAsync();
  if (!isGranted(permission)) {
    return {
      ok: false,
      error: deniedMessage(permission, '通讯录'),
      needsSettings: permission?.canAskAgain === false,
    };
  }
  const page = await getContactsAsync({ pageSize: CONTACTS_LIMIT, fields: [Fields.Name] });
  const count = page.data?.length ?? 0;
  return { ok: true, account: `已授权 · 已读取 ${count} 位联系人` };
}

async function connectLocation(): Promise<DeviceConnectResult> {
  const permission = await requestForegroundPermissionsAsync();
  if (!isGranted(permission)) {
    return {
      ok: false,
      error: deniedMessage(permission, '定位'),
      needsSettings: permission?.canAskAgain === false,
    };
  }
  const position = await getCurrentPositionAsync({ accuracy: Accuracy.Balanced });
  const { latitude, longitude } = position.coords;
  return { ok: true, account: `已授权 · ${latitude.toFixed(3)}, ${longitude.toFixed(3)}` };
}

async function connectFiles(): Promise<DeviceConnectResult> {
  if (Platform.OS === 'android') {
    const result = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
    if (!result.granted) return { ok: false, error: '没有获得目录访问权限' };
    const uris = await FileSystem.StorageAccessFramework.readDirectoryAsync(result.directoryUri);
    const files = uris
      .map(uri => decodeURIComponent(uri.split('/').pop() || ''))
      .filter(Boolean)
      .slice(0, FILES_LIMIT);
    return {
      ok: true,
      account: `已授权 · ${files.length} 个文件`,
      files,
      directoryUri: result.directoryUri,
    };
  }

  if (Platform.OS === 'ios') {
    const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: false });
    if (picked.canceled) return { ok: false, error: '已取消选择' };
    const files = (picked.assets || []).map(asset => asset.name).filter(Boolean).slice(0, FILES_LIMIT);
    return { ok: true, account: `已选择 · ${files.length} 个文件`, files, directoryUri: null };
  }

  return { ok: false, error: '当前平台不支持文件授权' };
}

/** 连接页调用：请求系统权限并返回展示文案；不会在聊天发送时调用。 */
export async function connectDevice(kind: DeviceKind): Promise<DeviceConnectResult> {
  try {
    if (kind === 'calendar') return await connectCalendar();
    if (kind === 'contacts') return await connectContacts();
    if (kind === 'location') return await connectLocation();
    if (kind === 'files') return await connectFiles();
    return { ok: false, error: '暂不支持' };
  } catch (error) {
    return { ok: false, error: friendlyConnectError(error, kind) };
  }
}

async function readCalendarSection(): Promise<string> {
  const permission = await getCalendarPermissionsAsync();
  if (!isGranted(permission)) return '';
  const calendars = await getCalendarsAsync(EntityTypes.EVENT);
  if (calendars.length === 0) return '';
  const start = new Date();
  const end = new Date(Date.now() + CALENDAR_DAYS * 24 * 60 * 60 * 1000);
  const events = await getEventsAsync(calendars.map(item => item.id), start, end);
  const upcoming = events
    .filter(event => event && event.startDate)
    .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime())
    .slice(0, CALENDAR_EVENTS);
  if (upcoming.length === 0) return `日历（未来 ${CALENDAR_DAYS} 天没有日程）`;
  const lines = upcoming.map(event => `- ${formatEventStart(event.startDate)} ${event.title || '未命名日程'}`);
  return `日历（未来 ${CALENDAR_DAYS} 天 ${upcoming.length} 条）：\n${lines.join('\n')}`;
}

async function readContactsSection(): Promise<string> {
  const permission = await getContactsPermissionsAsync();
  if (!isGranted(permission)) return '';
  const page = await getContactsAsync({
    fields: [Fields.Name, Fields.PhoneNumbers],
    pageSize: CONTACTS_LIMIT,
    sort: SortTypes.FirstName,
  });
  const contacts = (page.data || [])
    .filter(contact => contact && contact.name)
    .slice(0, CONTACTS_LIMIT)
    .map(contact => {
      const phone = contact.phoneNumbers?.find(item => item.number)?.number;
      return phone ? `- ${contact.name} ${phone}` : `- ${contact.name}`;
    });
  if (contacts.length === 0) return '通讯录（没有可读联系人）';
  return `通讯录（列出前 ${contacts.length} 位）：\n${contacts.join('\n')}`;
}

async function readLocationSection(): Promise<string> {
  const permission = await getForegroundPermissionsAsync();
  if (!isGranted(permission)) return '';
  const position = await getCurrentPositionAsync({ accuracy: Accuracy.Balanced });
  const { latitude, longitude, accuracy } = position.coords;
  const precision = typeof accuracy === 'number' ? `，精度约 ${Math.round(accuracy)} 米` : '';
  return `位置（当前）：${latitude.toFixed(4)}, ${longitude.toFixed(4)}${precision}`;
}

function readFilesSection(state: DeviceConnectionState): string {
  const files = Array.isArray(state.files) ? state.files.filter(Boolean).slice(0, FILES_LIMIT) : [];
  if (files.length === 0) return '';
  return `文件（已授权目录，列出前 ${files.length} 个）：\n${files.map(name => `- ${name}`).join('\n')}`;
}

/**
 * 汇总设备上下文。未连接的项、权限被系统撤销的项都直接跳过；
 * `kinds` 非空时只读这几项（意图触发），避免一次普通聊天去定位、读通讯录。
 * 总长度封顶 4000 字，避免把整本通讯录塞进 prompt。
 */
export async function collectDeviceContext(
  state: DeviceConnections,
  kinds?: DeviceKind[]
): Promise<string> {
  const only = kinds && kinds.length > 0 ? new Set(kinds) : null;
  const want = (kind: DeviceKind) => Boolean(state[kind]?.connected) && (!only || only.has(kind));
  const tasks: Promise<string>[] = [];

  if (want('calendar')) {
    tasks.push(readCalendarSection().catch(() => ''));
  }
  if (want('contacts')) {
    tasks.push(readContactsSection().catch(() => ''));
  }
  if (want('location')) {
    tasks.push(readLocationSection().catch(() => ''));
  }

  const sections = (await Promise.all(tasks)).map(item => item.trim()).filter(Boolean);
  if (want('files') && state.files) {
    const files = readFilesSection(state.files);
    if (files) sections.push(files);
  }

  return sections.join('\n\n').slice(0, MAX_OUTPUT_CHARS);
}
