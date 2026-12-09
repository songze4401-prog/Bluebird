/**
 * 设备心跳：App 前台每 30 秒上报一次，前后台切换立即上报。
 *
 * 只在配置了 EXPO_PUBLIC_API_URL 时运行；失败静默，不影响聊天。
 * 服务端 `BLUEBIRD_DEVICES=0` 时收到 404，本次运行停止重试。
 */
import { useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { apiFetch, TIMEOUTS } from './api/client';
import { isApiError } from './api/errors';
import { API_PATHS } from './api/endpoints';
import { isLive } from './adapters/live';
import {
  readDeviceDescriptor,
  type DeviceAppState,
  type DeviceDescriptor,
} from './device-identity';

export const DEVICE_HEARTBEAT_MS = 30 * 1000;

function appStateOf(next: AppStateStatus): DeviceAppState {
  return next === 'active' ? 'foreground' : 'background';
}

export function useDeviceHeartbeat(): void {
  const disabledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const identityRef = useRef<DeviceDescriptor | null>(null);

  useEffect(() => {
    if (!isLive()) return;

    let alive = true;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };

    const send = async (state: DeviceAppState) => {
      if (!alive || disabledRef.current) return;

      try {
        const identity =
          identityRef.current || (await readDeviceDescriptor(state));
        if (!alive) return;
        identityRef.current = identity;

        await apiFetch(API_PATHS.deviceHeartbeat, {
          method: 'POST',
          timeoutMs: TIMEOUTS.presence,
          body: JSON.stringify({ ...identity, appState: state }),
        });
      } catch (error) {
        // 设备中心被关闭时不再反复重试；其他网络错误交给下一次心跳。
        if (
          isApiError(error) &&
          (error.status === 404 ||
            error.code === 'devices_disabled')
        ) {
          disabledRef.current = true;
          clearTimer();
        }
      }
    };

    const startTimer = () => {
      clearTimer();
      timerRef.current = setInterval(() => {
        void send('foreground');
      }, DEVICE_HEARTBEAT_MS);
    };

    const onChange = (next: AppStateStatus) => {
      const state = appStateOf(next);
      if (state === 'foreground') {
        void send('foreground');
        startTimer();
      } else {
        clearTimer();
        void send('background');
      }
    };

    // 冷启动瞬间 AppState.currentState 可能为 null，按前台处理。
    const current = AppState.currentState as AppStateStatus | null;
    const initial = appStateOf(current ?? 'active');
    void send(initial);
    if (initial === 'foreground') startTimer();

    const subscription = AppState.addEventListener('change', onChange);

    return () => {
      alive = false;
      clearTimer();
      subscription.remove();
    };
  }, []);
}
