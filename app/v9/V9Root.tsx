import React from 'react';

import { V9Shell } from './V9Shell';
import { V9DesktopShell } from './desktop/V9DesktopShell';
import { isV9DesktopLayout } from './desktop/detect';
import { V9Provider, type V9UiSnapshot } from './V9Provider';
import type { V9MainPageId } from './navigation';
import type { V9ChatMessage } from './data/chat-mock';
import type { V9AppInfoSource, V9HistorySource } from './backend/types';

export function V9Root({
  renderPage,
  overlay,
  initialState,
  initialMessages,
  historySource,
  appInfoSource,
  serverConnected,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
  initialState?: Partial<V9UiSnapshot>;
  /** 接入真实数据源时传空数组，避免首帧闪出模板演示对话。 */
  initialMessages?: V9ChatMessage[];
  /** 桌面左栏要常驻最近会话，和聊天页共用同一个 historySource。 */
  historySource?: V9HistorySource;
  /** 桌面左栏品牌头部的后端版本号。 */
  appInfoSource?: V9AppInfoSource;
  /** Android 手机壳：是否已连接真实后端；false 时显示演示数据提示与连接入口。 */
  serverConnected?: boolean;
}) {
  // 桌面壳（Electron / ?desktop=1）走两栏布局，其余仍是手机壳。
  const desktop = isV9DesktopLayout();

  // 桌面端默认黑色主题；壁纸固定为原生壁纸，不再提供切换入口。
  const desktopInitialState: Partial<V9UiSnapshot> | undefined = desktop
    ? { themePreference: 'dark', ...initialState }
    : initialState;

  return (
    <V9Provider initialState={desktopInitialState} initialMessages={initialMessages}>
      {desktop ? (
        <V9DesktopShell
          renderPage={renderPage}
          historySource={historySource}
          appInfoSource={appInfoSource}
        />
      ) : (
        <V9Shell renderPage={renderPage} overlay={overlay} serverConnected={serverConnected} />
      )}
    </V9Provider>
  );
}
