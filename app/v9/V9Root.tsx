import React from 'react';

import { V9Shell } from './V9Shell';
import { V9DesktopShell } from './desktop/V9DesktopShell';
import { isV9DesktopLayout } from './desktop/detect';
import { V9Provider, type V9UiSnapshot } from './V9Provider';
import type { V9MainPageId } from './navigation';
import type { V9ChatMessage } from './data/chat-mock';
import type { V9HistorySource } from './backend/types';

export function V9Root({
  renderPage,
  overlay,
  initialState,
  initialMessages,
  historySource,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
  initialState?: Partial<V9UiSnapshot>;
  /** 接入真实数据源时传空数组，避免首帧闪出模板演示对话。 */
  initialMessages?: V9ChatMessage[];
  /** 桌面左栏要常驻最近会话，和聊天页共用同一个 historySource。 */
  historySource?: V9HistorySource;
}) {
  // 桌面壳（Electron / ?desktop=1）走两栏布局，其余仍是手机壳。
  const desktop = isV9DesktopLayout();

  return (
    <V9Provider initialState={initialState} initialMessages={initialMessages}>
      {desktop ? (
        <V9DesktopShell renderPage={renderPage} historySource={historySource} />
      ) : (
        <V9Shell renderPage={renderPage} overlay={overlay} />
      )}
    </V9Provider>
  );
}
