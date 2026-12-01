/// <reference types="jest" />

import fs from 'node:fs';
import path from 'node:path';

import {
  V9_CONNECTION_ENTRIES,
  V9_MAIN_PAGE_IDS,
  V9_NAV_ITEMS,
  V9_PAGE_IDS as NAVIGATION_PAGE_IDS,
  V9_SETTINGS_ENTRIES,
  V9_SETTINGS_PAGE_IDS,
  assertV9NavigationMatchesManifest,
} from '../../app/v9/navigation';
import {
  V9_ICON_NAMES,
  V9_PAGE_IDS as MANIFEST_PAGE_IDS,
} from '../../app/v9/ui-manifest';

const V9_ROOT = path.resolve(__dirname, '../../app/v9');

const REQUIRED_DIRECTORIES = [
  'components',
  'components/primitives',
  'components/chat',
  'components/tasks',
  'components/files',
  'components/settings',
  'components/overlays',
  'screens',
  'screens/settings',
  'screens/connections',
  'assets',
];

const REQUIRED_FILES = [
  'index.ts',
  'navigation.ts',
  'ui-manifest.ts',
  'acceptance-manifest.json',
  'theme.ts',
  'V9Provider.tsx',
  'V9Root.tsx',
  'V9Shell.tsx',
  'components/primitives/StatusBar.tsx',
  'components/primitives/Toast.tsx',
  'components/primitives/BottomNav.tsx',
  'components/primitives/Wallpaper.tsx',
  'components/primitives/PageTransition.tsx',
  'components/chat/ChatIdentity.tsx',
  'components/chat/ChatMessageBubble.tsx',
  'components/chat/ChatComposer.tsx',
  'components/chat/ChatAttachmentSheet.tsx',
  'components/chat/ChatImagePreview.tsx',
  'components/chat/ChatMessageActionsSheet.tsx',
  'components/chat/ChatRecallConfirmSheet.tsx',
  'components/chat/ChatHistoryDrawer.tsx',
  'components/chat/ChatMockKeyboard.tsx',
  'data/chat-mock.ts',
  'data/tasks-files-mock.ts',
  'screens/ChatScreen.tsx',
  'screens/TasksScreen.tsx',
  'screens/WorkspaceFilesScreen.tsx',
  'components/tasks/TaskDetailSheet.tsx',
  'components/settings/SettingsPrimitives.tsx',
  'data/settings-mock.ts',
  'screens/settings/SettingsScreen.tsx',
  'screens/settings/ModelPages.tsx',
  'screens/settings/ConnectionPages.tsx',
  'screens/settings/PersonalPages.tsx',
  'screens/settings/MemoryPage.tsx',
  'screens/settings/MemorySystemPages.tsx',
];

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return /\.tsx?$/.test(entry.name) ? [fullPath] : [];
  });
}

describe('v9 独立文件树', () => {
  it('创建全部独立目录', () => {
    for (const directory of REQUIRED_DIRECTORIES) {
      expect(fs.existsSync(path.join(V9_ROOT, directory))).toBe(true);
    }
  });

  it('包含清单、导航和桶导出文件', () => {
    for (const file of REQUIRED_FILES) {
      expect(fs.existsSync(path.join(V9_ROOT, file))).toBe(true);
    }
  });

  it('导航契约与 UI 清单完全一致', () => {
    expect(() => assertV9NavigationMatchesManifest()).not.toThrow();
    expect(NAVIGATION_PAGE_IDS).toEqual(MANIFEST_PAGE_IDS);
    expect(V9_NAV_ITEMS.map((item) => item.id)).toEqual(V9_MAIN_PAGE_IDS);
    expect(V9_SETTINGS_ENTRIES).toHaveLength(14);
    expect(V9_CONNECTION_ENTRIES).toHaveLength(8);
    expect(V9_SETTINGS_PAGE_IDS).toHaveLength(14);
  });

  it('导航图标全部来自冻结模板图标清单', () => {
    for (const item of [...V9_NAV_ITEMS, ...V9_SETTINGS_ENTRIES, ...V9_CONNECTION_ENTRIES]) {
      expect(V9_ICON_NAMES).toContain(item.icon);
    }
  });

  it('禁止 v9 源码相对引用旧 app、components、lib 或 hooks', () => {
    for (const file of sourceFiles(V9_ROOT)) {
      const source = fs.readFileSync(file, 'utf8');
      const imports = source.matchAll(/(?:from\s+|import\s*\()\s*['"](\.[^'"]+)['"]/g);
      for (const match of imports) {
        const resolved = path.resolve(path.dirname(file), match[1]);
        expect(resolved === V9_ROOT || resolved.startsWith(`${V9_ROOT}${path.sep}`)).toBe(true);
      }
    }
  });
});
