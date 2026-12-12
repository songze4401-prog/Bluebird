// expo-calendar 在 Node/Jest 下会触碰原生模块；UI 测试统一用轻量桩。
export const EntityTypes = { EVENT: 'event' };

export async function requestCalendarPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getCalendarPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getCalendarsAsync() {
  return [];
}

export async function getEventsAsync() {
  return [];
}
