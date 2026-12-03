/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { render } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('v9 头像跨页同步', () => {
  it('聊天页右上角头像显示已选图片', async () => {
    const utils = await render(
      <V9Provider initialState={{ avatarUri: 'avatar://picked' }}>
        <ChatScreen />
      </V9Provider>
    );
    expect(utils.getByTestId('chat:avatar-image')).toBeTruthy();
  });

  it('编辑页显示已选图片，设置主页的用户头像保持独立', async () => {
    const edit = await render(
      <V9Provider initialState={{ avatarUri: 'avatar://picked', profileFromChat: true }}>
        <SettingsScreen />
      </V9Provider>
    );
    expect(edit.getByTestId('settings:profile:avatar-image')).toBeTruthy();

    const main = await render(
      <V9Provider initialState={{ avatarUri: 'avatar://picked' }}>
        <SettingsScreen />
      </V9Provider>
    );
    expect(main.getByTestId('settings:profile-row')).toBeTruthy();
    expect(main.getByText('用')).toBeTruthy();
    expect(main.queryByTestId('settings:profile:avatar-image')).toBeNull();
  });

  it('未选图片时保持占位图标', async () => {
    const utils = await render(
      <V9Provider>
        <ChatScreen />
      </V9Provider>
    );
    expect(utils.queryByTestId('chat:avatar-image')).toBeNull();
    expect(utils.getByTestId('chat:avatar')).toBeTruthy();
  });
});
