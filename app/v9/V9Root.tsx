import React from 'react';

import { V9Shell } from './V9Shell';
import { V9Provider, type V9UiSnapshot } from './V9Provider';
import type { V9MainPageId } from './navigation';

export function V9Root({
  renderPage,
  overlay,
  initialState,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
  initialState?: Partial<V9UiSnapshot>;
}) {
  return (
    <V9Provider initialState={initialState}>
      <V9Shell renderPage={renderPage} overlay={overlay} />
    </V9Provider>
  );
}
