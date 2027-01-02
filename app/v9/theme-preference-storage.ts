import AsyncStorage from '@react-native-async-storage/async-storage';

import type { V9ThemePreference } from './theme';

const THEME_PREFERENCE_STORAGE_KEY = 'bluebird.v9.theme.preference.v1';

function isThemePreference(value: string | null): value is V9ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

export async function restoreThemePreference(): Promise<V9ThemePreference | null> {
  const storedPreference = await AsyncStorage.getItem(THEME_PREFERENCE_STORAGE_KEY);
  return isThemePreference(storedPreference) ? storedPreference : null;
}

export async function persistThemePreference(preference: V9ThemePreference): Promise<void> {
  await AsyncStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, preference);
}
