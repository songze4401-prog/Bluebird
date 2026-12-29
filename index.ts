import React, { useEffect, useMemo, useState } from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { V9Root } from './app/v9/V9Root';
import { V9ErrorBoundary } from './app/v9/components/primitives/ErrorBoundary';
import { ChatScreen } from './app/v9/screens/ChatScreen';
import { TasksScreen } from './app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from './app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from './app/v9/screens/settings/SettingsScreen';
import type { V9MainPageId } from './app/v9/navigation';
import { createLiveSources, type LiveSources } from './lib/adapters';
import { useDeviceHeartbeat } from './lib/device-heartbeat';
import { restoreSavedServerConnection } from './lib/api/server-connection';
import { getApiConfigRevision, subscribeApiConfigChanges } from './lib/api/runtime-config';

// v9 为默认 UI。SafeAreaProvider 必须位于最外层：
// 原生端是官方推荐做法，web 端则是必需 —— 缺少它时 SafeAreaView 会抛
// "No safe area value available" 并导致整棵树卸载（白屏）。
// index.ts 不能写 JSX，所以用 createElement 组装根组件。
//
// 数据源与映射规则已迁至 lib/adapters/*：这里只做装配，不再包含任何
// 「后端字段 → 界面文案」的逻辑。

function renderPage(id: V9MainPageId, sources: LiveSources) {
  if (id === 'chat') {
    return React.createElement(ChatScreen, {
      historySource: sources.historySource,
      chatSource: sources.chatSource,
      voiceSource: sources.voiceSource,
      callSource: sources.callSource,
      officeSource: sources.officeSource,
      modelSource: sources.modelSource,
    });
  }
  if (id === 'tasks') {
    return React.createElement(TasksScreen, {
      taskSource: sources.taskSource,
      approvalSource: sources.approvalSource,
      officeSource: sources.officeSource,
    });
  }
  if (id === 'files') {
    return React.createElement(WorkspaceFilesScreen, { fileSource: sources.fileSource });
  }
  if (id === 'settings') {
    return React.createElement(SettingsScreen, {
      memorySource: sources.memorySource,
      modelSource: sources.modelSource,
      monitoringSource: sources.monitoringSource,
      usageSource: sources.usageSource,
      profileSource: sources.profileSource,
      voiceSource: sources.voiceSource,
      deviceSource: sources.deviceSource,
      wechatSource: sources.wechatSource,
      agentPolicySource: sources.agentPolicySource,
      // 关于页的版本号取后端根接口，和左栏版本号同源。
      appInfoSource: sources.appInfoSource,
      serverConnectionSource: sources.serverConnectionSource,
    });
  }
  return null;
}

function Root() {
  const [ready, setReady] = useState(false);
  const [configRevision, setConfigRevision] = useState(getApiConfigRevision());

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeApiConfigChanges((revision) => setConfigRevision(revision));
    restoreSavedServerConnection().catch(() => {
      // Secure storage unavailable: continue with the existing environment fallback.
    }).finally(() => {
      if (active) {
        setConfigRevision(getApiConfigRevision());
        setReady(true);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  if (!ready) return null;
  return React.createElement(RootApplication, { key: configRevision });
}

function RootApplication() {
  // 装配一次，避免每次渲染重建数据源导致 MemoryPage 反复拉取。
  // Runtime API 配置变化后由 Root remount，旧连接的会话/任务/记忆状态不会串用。
  const sources = useMemo(() => createLiveSources(), []);
  // 设备心跳独立于页面：前台 30 秒一次，后台立即停止；失败静默。
  useDeviceHeartbeat();
  return React.createElement(
    V9ErrorBoundary,
    null,
    React.createElement(
      SafeAreaProvider,
      null,
      React.createElement(V9Root, {
        renderPage: (id: V9MainPageId) => renderPage(id, sources),
        // 有真实聊天数据源时从空列表起步：首帧不要闪模板演示对话，
        // 历史加载完成后直接落到真实会话。
        initialMessages: sources.chatSource ? [] : undefined,
        // 桌面左栏常驻最近会话，复用聊天页同一个数据源。
        historySource: sources.historySource,
        // 左栏品牌头部的小版本号来自后端根接口。
        appInfoSource: sources.appInfoSource,
        // 未配置/未保存远程服务器时各页回落演示数据：Android 壳据此显示连接引导。
        serverConnected: Boolean(sources.chatSource),
      })
    )
  );
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(Root);
