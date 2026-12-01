import React from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { V9Root } from './app/v9/V9Root';
import { V9ErrorBoundary } from './app/v9/components/primitives/ErrorBoundary';
import { ChatScreen } from './app/v9/screens/ChatScreen';
import { TasksScreen } from './app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from './app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from './app/v9/screens/settings/SettingsScreen';
import type { V9MainPageId } from './app/v9/navigation';

// v9 为默认 UI。SafeAreaProvider 必须位于最外层：
// 原生端是官方推荐做法，web 端则是必需 —— 缺少它时 SafeAreaView 会抛
// "No safe area value available" 并导致整棵树卸载（白屏）。
// index.ts 不能写 JSX，所以用 createElement 组装根组件。
function renderPage(id: V9MainPageId) {
  if (id === 'chat') return React.createElement(ChatScreen);
  if (id === 'tasks') return React.createElement(TasksScreen);
  if (id === 'files') return React.createElement(WorkspaceFilesScreen);
  if (id === 'settings') return React.createElement(SettingsScreen);
  return null;
}

function Root() {
  return React.createElement(
    V9ErrorBoundary,
    null,
    React.createElement(
      SafeAreaProvider,
      null,
      React.createElement(V9Root, { renderPage })
    )
  );
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(Root);
