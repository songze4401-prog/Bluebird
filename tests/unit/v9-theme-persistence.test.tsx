/// <reference types="jest" />

import React from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { Pressable, Text, View } from 'react-native';

import { V9Provider, useV9 } from '../../app/v9/V9Provider';

const THEME_PREFERENCE_KEY = 'bluebird.v9.theme.preference.v1';

function ThemeProbe() {
  const { themePreference, resolvedTheme, setThemePreference } = useV9();
  return (
    <View>
      <Text testID="theme-preference">{themePreference}</Text>
      <Text testID="resolved-theme">{resolvedTheme}</Text>
      <Pressable testID="choose-dark" onPress={() => setThemePreference('dark')}>
        <Text>深色</Text>
      </Pressable>
      <Pressable testID="choose-system" onPress={() => setThemePreference('system')}>
        <Text>系统</Text>
      </Pressable>
    </View>
  );
}

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('v9 theme preference persistence', () => {
  it.each(['dark', 'system'] as const)('restores %s after the provider remounts', async (preference) => {
    const firstLaunch = await render(
      <V9Provider>
        <ThemeProbe />
      </V9Provider>
    );

    await act(async () => {
      fireEvent.press(firstLaunch.getByTestId(preference === 'dark' ? 'choose-dark' : 'choose-system'));
    });
    await waitFor(async () => {
      await expect(AsyncStorage.getItem(THEME_PREFERENCE_KEY)).resolves.toBe(preference);
    });
    await firstLaunch.unmount();

    const relaunchedApp = await render(
      <V9Provider>
        <ThemeProbe />
      </V9Provider>
    );

    await waitFor(() => {
      expect(relaunchedApp.getByTestId('theme-preference').props.children).toBe(preference);
    });
  });

  it('ignores invalid saved values and keeps the default preference', async () => {
    await AsyncStorage.setItem(THEME_PREFERENCE_KEY, 'sepia');

    const app = await render(
      <V9Provider>
        <ThemeProbe />
      </V9Provider>
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(app.getByTestId('theme-preference').props.children).toBe('light');
  });
});
