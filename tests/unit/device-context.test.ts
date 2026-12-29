/// <reference types="jest" />

jest.mock('expo-calendar', () => ({
  EntityTypes: { EVENT: 'event' },
  requestCalendarPermissionsAsync: jest.fn(),
  getCalendarPermissionsAsync: jest.fn(),
  getCalendarsAsync: jest.fn(),
  getEventsAsync: jest.fn(),
}));

jest.mock('expo-contacts', () => ({
  Fields: { Name: 'name', PhoneNumbers: 'phoneNumbers' },
  SortTypes: { FirstName: 'firstName' },
  requestPermissionsAsync: jest.fn(),
  getPermissionsAsync: jest.fn(),
  getContactsAsync: jest.fn(),
}));

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));

jest.mock('expo-file-system/legacy', () => ({
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: jest.fn(),
    readDirectoryAsync: jest.fn(),
  },
}));

import * as Calendar from 'expo-calendar';
import * as Contacts from 'expo-contacts';
import * as Location from 'expo-location';

import { collectDeviceContext, connectDevice, detectDeviceIntent, type DeviceConnections } from '../../app/v9/device-context';

const granted = { granted: true, status: 'granted' };
const denied = { granted: false, status: 'denied' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(Calendar.getCalendarPermissionsAsync).mockResolvedValue(granted as never);
  jest.mocked(Calendar.getCalendarsAsync).mockResolvedValue([{ id: 'cal-1', title: '工作' }] as never);
  jest.mocked(Calendar.getEventsAsync).mockResolvedValue([] as never);
  jest.mocked(Contacts.getPermissionsAsync).mockResolvedValue(granted as never);
  jest.mocked(Contacts.getContactsAsync).mockResolvedValue({ data: [], total: 0 } as never);
  jest.mocked(Location.getForegroundPermissionsAsync).mockResolvedValue(granted as never);
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValue({
    coords: { latitude: 31.2304, longitude: 121.4737, accuracy: 25 },
  } as never);
});

test('没有任何连接时返回空字符串', async () => {
  await expect(collectDeviceContext({})).resolves.toBe('');
});

test('意图识别：只有问到设备相关的事才需要读取', () => {
  expect(detectDeviceIntent('我明天有什么安排')).toEqual(['calendar']);
  expect(detectDeviceIntent('张三的电话是多少')).toEqual(['contacts']);
  expect(detectDeviceIntent('我现在在哪')).toEqual(['location']);
  expect(detectDeviceIntent('看看目录里的文件')).toEqual(['files']);
  expect(detectDeviceIntent('今天天气怎么样')).toEqual([]);
  expect(detectDeviceIntent('')).toEqual([]);
});

test.each([
  ['你在哪', false],
  ['你不在服务器，那你在哪', false],
  ['服务器在哪', false],
  ['文件保存在哪', false],
  ['我在哪个文件夹', false],
  ['我当前的位置在哪个文件夹', false],
  ['最近的药店在哪个文件夹', false],
  ['定位一下这个问题', false],
  ['北京附近有什么景点', false],
  ['我附近有一家店，服务器在哪', false],
  ['我当前的位置，文件保存在哪', false],
  ['我在哪', true],
  ['我附近有什么饭店', true],
  ['查一下我当前的位置', true],
  ['最近的加油站在哪', true],
])('定位回归：%s 是否读取定位为 %s', async (text, shouldReadLocation) => {
  const intent = detectDeviceIntent(text);
  await collectDeviceContext({ location: { connected: true } }, intent);

  expect(Location.getForegroundPermissionsAsync).toHaveBeenCalledTimes(shouldReadLocation ? 1 : 0);
  expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(shouldReadLocation ? 1 : 0);
});

test('显式空设备意图表示不读任何设备数据', async () => {
  const state: DeviceConnections = {
    calendar: { connected: true },
    contacts: { connected: true },
    location: { connected: true },
    files: { connected: true, files: ['private.pdf'] },
  };

  await expect(collectDeviceContext(state, [])).resolves.toBe('');
  expect(Contacts.getPermissionsAsync).not.toHaveBeenCalled();
  expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();
});

test('只读意图命中的项：只问日程时不碰通讯录', async () => {
  jest.mocked(Contacts.getContactsAsync).mockResolvedValue({
    data: [{ name: '张三', phoneNumbers: [{ number: '13800000000' }] }],
  } as never);

  const state: DeviceConnections = {
    calendar: { connected: true },
    contacts: { connected: true },
  };
  await collectDeviceContext(state, ['calendar']);

  expect(Contacts.getContactsAsync).not.toHaveBeenCalled();
  expect(Calendar.getEventsAsync).toHaveBeenCalled();
});

test('日历已连接：输出未来日程，权限被撤销时自动跳过', async () => {
  jest.mocked(Calendar.getEventsAsync).mockResolvedValue([
    { title: '产品评审', startDate: '2026-12-13T09:00:00.000Z' },
  ] as never);

  const text = await collectDeviceContext({ calendar: { connected: true } });
  expect(text).toContain('产品评审');
  expect(text).toContain('日历');

  jest.mocked(Calendar.getCalendarPermissionsAsync).mockResolvedValue(denied as never);
  await expect(collectDeviceContext({ calendar: { connected: true } })).resolves.toBe('');
});

test('通讯录已连接：列出姓名与电话', async () => {
  jest.mocked(Contacts.getContactsAsync).mockResolvedValue({
    data: [
      { name: '张三', phoneNumbers: [{ number: '13800000000' }] },
      { name: '李四' },
    ],
    total: 236,
  } as never);

  const text = await collectDeviceContext({ contacts: { connected: true } });
  expect(text).toContain('列出前 2 位');
  expect(text).toContain('张三 13800000000');
  expect(text).toContain('李四');
});

test('位置已连接：输出坐标与精度', async () => {
  const text = await collectDeviceContext({ location: { connected: true } });
  expect(text).toContain('31.2304, 121.4737');
  expect(text).toContain('精度约 25 米');
});

test('文件已连接：只列文件名，最多 30 个', async () => {
  const files = Array.from({ length: 40 }, (_, index) => `报告-${index + 1}.pdf`);
  const text = await collectDeviceContext({ files: { connected: true, files } });

  expect(text).toContain('报告-1.pdf');
  expect(text).toContain('报告-30.pdf');
  expect(text).not.toContain('报告-31.pdf');
});

test('总长度封顶 4000 字', async () => {
  const contacts = Array.from({ length: 40 }, (_, index) => ({
    name: `联系人${index}${'长'.repeat(200)}`,
    phoneNumbers: [{ number: '13800000000' }],
  }));
  jest.mocked(Contacts.getContactsAsync).mockResolvedValue({ data: contacts, total: 40 } as never);

  const state: DeviceConnections = { contacts: { connected: true } };
  const text = await collectDeviceContext(state);
  expect(text.length).toBeLessThanOrEqual(4000);
});

test('Expo Go 缺少日历原生模块时提示改用开发构建', async () => {
  jest.mocked(Calendar.requestCalendarPermissionsAsync).mockRejectedValue(
    new Error("Cannot find native module 'ExpoCalendar'")
  );

  const result = await connectDevice('calendar');
  expect(result.ok).toBe(false);
  expect(result.error).toContain('开发构建');
});

test('权限被系统永久拒绝时标记需要去系统设置', async () => {
  jest.mocked(Calendar.requestCalendarPermissionsAsync).mockResolvedValue({
    granted: false,
    canAskAgain: false,
    status: 'denied',
  } as never);

  const result = await connectDevice('calendar');
  expect(result.ok).toBe(false);
  expect(result.needsSettings).toBe(true);
  expect(result.error).toContain('系统设置');
});
