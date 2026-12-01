import React from 'react';
import { Button, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { V9Root } from '../../app/v9/V9Root';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from '../../app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { useV9 } from '../../app/v9/V9Provider';
import type { V9MainPageId } from '../../app/v9/navigation';

const TITLES: Record<V9MainPageId, string> = {
  chat: '聊天',
  tasks: '任务',
  files: '文件',
  settings: '设置',
};

function PreviewPage({ id }: { id: V9MainPageId }) {
  const { setOverlayOpen, setKeyboardOpen, setPageTransition } = useV9();
  return (
    <View style={styles.page}>
      <Text style={styles.title}>{TITLES[id]}</Text>
      <Text style={styles.copy}>v9 外壳预览 · 业务页面将在后续步骤接入</Text>
      <View style={styles.actions}>
        <Button title="打开弹层" onPress={() => setOverlayOpen(true)} />
        <Button title="打开键盘" onPress={() => setKeyboardOpen(true)} />
        <Button title="平移转场" onPress={() => setPageTransition('slide')} />
      </View>
    </View>
  );
}

export function PreviewRoot() {
  const { width, height } = useWindowDimensions();
  const scale = Math.min(1, (width - 40) / 390, (height - 68) / 844);

  return (
    <View style={styles.stage}>
      <View style={[styles.phone, { transform: [{ scale }] }]}>
        <V9Root
          renderPage={(id) => {
            if (id === 'chat') return <ChatScreen />;
            if (id === 'tasks') return <TasksScreen />;
            if (id === 'files') return <WorkspaceFilesScreen />;
            if (id === 'settings') return <SettingsScreen />;
            return <PreviewPage id={id} />;
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#e7e7e2',
  },
  phone: {
    width: 390,
    height: 844,
    borderWidth: 8,
    borderColor: '#111311',
    borderRadius: 44,
    overflow: 'hidden',
    backgroundColor: '#f7f7f5',
    shadowColor: '#151715',
    shadowOpacity: 0.24,
    shadowRadius: 70,
    shadowOffset: { width: 0, height: 30 },
  },
  page: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  title: {
    fontSize: 28,
    fontWeight: '800',
    color: '#151715',
  },
  copy: {
    fontSize: 13,
    color: '#151715',
  },
  actions: {
    marginTop: 16,
    gap: 8,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,.58)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 20,
  },
  sheet: {
    width: 280,
    padding: 20,
    borderRadius: 28,
    backgroundColor: '#ffffff',
    gap: 16,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#151715',
    textAlign: 'center',
  },
});
