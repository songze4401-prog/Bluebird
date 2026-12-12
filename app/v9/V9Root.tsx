import React from 'react';

import { V9Shell } from './V9Shell';
import { V9Provider, type V9UiSnapshot } from './V9Provider';
import type { V9MainPageId } from './navigation';
import type { V9ChatMessage } from './data/chat-mock';

export function V9Root({
  renderPage,
  overlay,
  initialState,
  initialMessages,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
  initialState?: Partial<V9UiSnapshot>;
  /** 接入真实数据源时传空数组，避免首帧闪出模板演示对话。 */
  initialMessages?: V9ChatMessage[];
}) {
  return (
    <V9Provider initialState={initialState} initialMessages={initialMessages}>
      <V9Shell renderPage={renderPage} overlay={overlay} />
    </V9Provider>
  );
}
