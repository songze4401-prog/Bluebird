// expo-location 在 Node/Jest 下会触碰原生模块；UI 测试统一用轻量桩。
export const Accuracy = { Balanced: 3 };

export async function requestForegroundPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getForegroundPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getCurrentPositionAsync() {
  return { coords: { latitude: 0, longitude: 0, accuracy: 0 } };
}
