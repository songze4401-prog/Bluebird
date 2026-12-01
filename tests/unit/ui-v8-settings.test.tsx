/// <reference types="jest" />
import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { SettingsScreen } from '../../app/SettingsScreen';
import { UiStateProvider } from '../../app/ui-state';

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

const completedAnimation = {
  start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
  stop: () => undefined,
  reset: () => undefined,
} as ReturnType<typeof Animated.timing>;
jest.spyOn(Animated, 'timing').mockImplementation(() => completedAnimation);

describe('v8 独立设置页', () => {
  it('显示切页动效和设备入口，并可切换平移动效', async () => {
    const utils = await render(
      <UiStateProvider>
        <SettingsScreen visible inline onClose={jest.fn()} />
      </UiStateProvider>
    );

    expect(utils.getByText('切页动效')).toBeTruthy();
    expect(utils.getByText('设备')).toBeTruthy();
    expect(utils.getByLabelText('设备')).toHaveStyle({ backgroundColor: '#ffffff' });
    expect(utils.getByLabelText('默认').props.accessibilityState?.selected).toBe(true);

    fireEvent.press(utils.getByLabelText('平移'));
    await waitFor(() =>
      expect(utils.getByLabelText('平移').props.accessibilityState?.selected).toBe(true)
    );
    expect(utils.getByLabelText('默认').props.accessibilityState?.selected).toBe(false);

    fireEvent.press(utils.getByLabelText('设备'));
    await waitFor(() =>
      expect(utils.getByText('设备管理服务尚未接入，当前仅显示本机信息。')).toBeTruthy()
    );
  });
});
