// expo-contacts 在 Node/Jest 下会触碰原生模块；UI 测试统一用轻量桩。
export const Fields = { Name: 'name', PhoneNumbers: 'phoneNumbers' };
export const SortTypes = { FirstName: 'firstName' };

export async function requestPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getContactsAsync() {
  return { data: [], total: 0 };
}
