import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';

import { V9Icon } from '../assets/icons';
import { V9_CHROME, V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';
import {
  closeDocumentPreviewEmpty,
  collapseDocumentPreview,
  openDocumentPreviewEmpty,
  reopenDocumentPreview,
  subscribeDocumentPreview,
  subscribeDocumentPreviewEmpty,
  type V9DocumentPreviewRequest,
} from './document-preview-bus';
import {
  hasDesktopBridge,
  performDesktopEditCommand,
  performDesktopWindowAction,
  syncDesktopWindowTheme,
  type V9DesktopEditCommand,
  type V9DesktopWindowAction,
} from './detect';

/** 标题栏高度：与 Electron titleBarOverlay 的 height 保持一致。 */
export const V9_DESKTOP_TITLEBAR_HEIGHT = 40;

type V9MenuId = 'file' | 'edit' | 'view' | 'help';

type V9MenuEntry =
  | {
      kind: 'item';
      id: string;
      label: string;
      shortcut?: string;
      checked?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { kind: 'separator'; id: string };

type V9Menu = {
  id: V9MenuId;
  label: string;
  items: V9MenuEntry[];
};

/** Alt + 字母打开对应菜单，和菜单标题里的 (F)/(E)/(V)/(H) 对应。 */
const ALT_MENUS: Record<string, V9MenuId> = {
  f: 'file',
  e: 'edit',
  v: 'view',
  h: 'help',
};

// 编辑命令要作用在「最后一次聚焦的输入框」上：点菜单会让输入框失焦。
// 桌面标题栏是单例，用模块级变量记住即可，避免在渲染期读 ref。
let lastEditableNode: HTMLElement | null = null;

/** 自绘侧栏开关图标：图标库是冻结清单（58 枚），这里单独画。 */
function V9PanelIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Rect x={3} y={4.5} width={18} height={15} rx={3} />
      <Path d="M9 4.5v15" />
    </Svg>
  );
}

/**
 * 桌面标题栏：左侧是侧栏开关、搜索与应用菜单（文件/编辑/查看/帮助），
 * 右侧留给 Windows 原生窗口按钮（titleBarOverlay，保留 Snap Layouts）。
 * 菜单不是装饰：每一项都接真实动作（切页、折叠侧栏、主题、窗口命令、编辑命令）。
 */
export function V9DesktopTitlebar({
  railCollapsed,
  onToggleRail,
  onOpenSearch,
  onOpenAbout,
}: {
  railCollapsed: boolean;
  onToggleRail: () => void;
  onOpenSearch: () => void;
  onOpenAbout: () => void;
}) {
  const {
    colors,
    resolvedTheme,
    themePreference,
    setView,
    setThemePreference,
    requestDesktopAction,
    showToast,
  } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [openMenu, setOpenMenu] = useState<V9MenuId | null>(null);
  const [editableSeen, setEditableSeen] = useState(false);
  // 右侧预览面板开关：状态来自预览总线，卡片/标题栏/Esc 共用同一条路径。
  const [docPreview, setDocPreview] = useState<V9DocumentPreviewRequest | null>(null);
  useEffect(() => subscribeDocumentPreview(setDocPreview), []);
  // 没有文件可预览时面板显示「新标签页」空状态，菜单开关同样可开可关。
  const [emptyOpen, setEmptyOpen] = useState(false);
  useEffect(() => subscribeDocumentPreviewEmpty(setEmptyOpen), []);
  const desktopShell = hasDesktopBridge();

  // 原生窗口按钮要跟着页面主题换色：浅色底上是白色按钮等于「隐身」。
  useEffect(() => {
    syncDesktopWindowTheme(resolvedTheme);
  }, [resolvedTheme]);

  // RN Web 没有 -webkit-app-region 的属性入口，用一条全局样式挂上去。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent = [
      '[data-testid="desktop:titlebar"]{-webkit-app-region:drag}',
      '[data-testid="desktop:titlebar"] *{-webkit-app-region:no-drag}',
    ].join('');
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  // 记录最后一次聚焦的可编辑元素，供「编辑」菜单执行撤销/粘贴等命令。
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onFocusIn = (event: FocusEvent) => {
      const node = event.target as HTMLElement | null;
      if (!node) return;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || node.isContentEditable) {
        lastEditableNode = node;
        setEditableSeen(true);
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  const newChat = useCallback(() => {
    setView('chat');
    requestDesktopAction({ kind: 'new' });
  }, [requestDesktopAction, setView]);

  const toggleDocumentPreview = useCallback(() => {
    if (docPreview) {
      // 标题栏关闭与面板关闭同义：用户折叠，保留最近文件供再次展开。
      collapseDocumentPreview();
      return;
    }
    if (emptyOpen) {
      closeDocumentPreviewEmpty();
      return;
    }
    void (async () => {
      const result = await reopenDocumentPreview();
      // 没有历史文件时打开空面板：面板不再依赖「已有预览」才能出现。
      if (result === 'none') openDocumentPreviewEmpty();
      else if (result === 'invalid') showToast('该文件已不可用，请重新制作');
      else if (result === 'error') showToast('暂时无法打开，请稍后重试');
    })();
  }, [docPreview, emptyOpen, showToast]);

  const runWindowAction = useCallback((action: V9DesktopWindowAction) => {
    if (!hasDesktopBridge() && (action === 'quit' || action === 'toggle-devtools')) {
      showToast(action === 'quit' ? '退出仅在桌面端可用' : '开发者工具仅在桌面端可用');
      return;
    }
    performDesktopWindowAction(action);
  }, [showToast]);

  const runEdit = useCallback((command: V9DesktopEditCommand) => {
    lastEditableNode?.focus?.();
    performDesktopEditCommand(command);
  }, []);

  // 全局快捷键：Alt 菜单助记符 + Ctrl/Cmd 组合键 + F11。
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenu(null);
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 'n' && !event.shiftKey) {
          event.preventDefault();
          setOpenMenu(null);
          newChat();
          return;
        }
        if (key === 'b') {
          event.preventDefault();
          if (event.shiftKey) toggleDocumentPreview();
          else onToggleRail();
          return;
        }
        if (key === 'k') {
          event.preventDefault();
          onOpenSearch();
          return;
        }
        if (key === 'r' && !event.shiftKey) {
          event.preventDefault();
          runWindowAction('reload');
          return;
        }
        if (key === 'i' && event.shiftKey) {
          event.preventDefault();
          runWindowAction('toggle-devtools');
          return;
        }
      }
      if (event.key === 'F11') {
        event.preventDefault();
        runWindowAction('toggle-fullscreen');
        return;
      }
      if (event.altKey && !mod) {
        const menu = ALT_MENUS[event.key.toLowerCase()];
        if (menu) {
          event.preventDefault();
          setOpenMenu(menu);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newChat, onOpenSearch, onToggleRail, runWindowAction, toggleDocumentPreview]);

  // 点菜单外部收起；菜单打开时再点另一个菜单按钮由按钮自身切换。
  useEffect(() => {
    if (!openMenu || Platform.OS !== 'web') return;
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="desktop:menu-bar"]')) return;
      setOpenMenu(null);
    };
    document.addEventListener('mousedown', closeOnOutside);
    return () => document.removeEventListener('mousedown', closeOnOutside);
  }, [openMenu]);

  const menus: V9Menu[] = [
    {
      id: 'file',
      label: '文件(F)',
      items: [
        {
          kind: 'item',
          id: 'new-chat',
          label: '新建对话',
          shortcut: 'Ctrl N',
          onSelect: newChat,
        },
        {
          kind: 'item',
          id: 'settings',
          label: '设置',
          onSelect: () => setView('settings'),
        },
        { kind: 'separator', id: 'file-sep' },
        {
          kind: 'item',
          id: 'quit',
          label: '退出 Bluebird',
          disabled: !desktopShell,
          onSelect: () => runWindowAction('quit'),
        },
      ],
    },
    {
      id: 'edit',
      label: '编辑(E)',
      items: [
        {
          kind: 'item',
          id: 'undo',
          label: '撤销',
          shortcut: 'Ctrl Z',
          disabled: !editableSeen,
          onSelect: () => runEdit('undo'),
        },
        {
          kind: 'item',
          id: 'redo',
          label: '重做',
          shortcut: 'Ctrl Shift Z',
          disabled: !editableSeen,
          onSelect: () => runEdit('redo'),
        },
        { kind: 'separator', id: 'edit-sep-1' },
        {
          kind: 'item',
          id: 'cut',
          label: '剪切',
          shortcut: 'Ctrl X',
          disabled: !editableSeen,
          onSelect: () => runEdit('cut'),
        },
        {
          kind: 'item',
          id: 'copy',
          label: '复制',
          shortcut: 'Ctrl C',
          disabled: !editableSeen,
          onSelect: () => runEdit('copy'),
        },
        {
          kind: 'item',
          id: 'paste',
          label: '粘贴',
          shortcut: 'Ctrl V',
          disabled: !editableSeen,
          onSelect: () => runEdit('paste'),
        },
        { kind: 'separator', id: 'edit-sep-2' },
        {
          kind: 'item',
          id: 'select-all',
          label: '全选',
          shortcut: 'Ctrl A',
          disabled: !editableSeen,
          onSelect: () => runEdit('selectAll'),
        },
      ],
    },
    {
      id: 'view',
      label: '查看(V)',
      items: [
        {
          kind: 'item',
          id: 'sidebar',
          label: '侧边栏',
          shortcut: 'Ctrl B',
          checked: !railCollapsed,
          onSelect: onToggleRail,
        },
        {
          kind: 'item',
          id: 'doc-preview',
          label: '文档预览面板',
          shortcut: 'Ctrl Shift B',
          checked: Boolean(docPreview) || emptyOpen,
          onSelect: toggleDocumentPreview,
        },
        {
          kind: 'item',
          id: 'search',
          label: '搜索',
          shortcut: 'Ctrl K',
          onSelect: onOpenSearch,
        },
        { kind: 'separator', id: 'view-sep-1' },
        {
          kind: 'item',
          id: 'theme-light',
          label: '浅色主题',
          checked: themePreference === 'light',
          onSelect: () => setThemePreference('light'),
        },
        {
          kind: 'item',
          id: 'theme-dark',
          label: '深色主题',
          checked: themePreference === 'dark',
          onSelect: () => setThemePreference('dark'),
        },
        {
          kind: 'item',
          id: 'theme-system',
          label: '跟随系统',
          checked: themePreference === 'system',
          onSelect: () => setThemePreference('system'),
        },
        { kind: 'separator', id: 'view-sep-2' },
        {
          kind: 'item',
          id: 'reload',
          label: '重新加载',
          shortcut: 'Ctrl R',
          onSelect: () => runWindowAction('reload'),
        },
        {
          kind: 'item',
          id: 'fullscreen',
          label: '全屏',
          shortcut: 'F11',
          onSelect: () => runWindowAction('toggle-fullscreen'),
        },
        {
          kind: 'item',
          id: 'devtools',
          label: '开发者工具',
          shortcut: 'Ctrl Shift I',
          disabled: !desktopShell,
          onSelect: () => runWindowAction('toggle-devtools'),
        },
      ],
    },
    {
      id: 'help',
      label: '帮助(H)',
      items: [
        {
          kind: 'item',
          id: 'about',
          label: '关于 Bluebird',
          onSelect: onOpenAbout,
        },
      ],
    },
  ];

  return (
    <View
      testID="desktop:titlebar"
      style={[
        styles.bar,
        {
          borderBottomColor: glass.divider,
          // 和左栏共用框体底色：浅色纯白、深色同一块暗底，不再是壁纸透色。
          backgroundColor: V9_CHROME[resolvedTheme],
        },
      ]}
    >
      <View testID="desktop:menu-bar" style={styles.menuBar}>
        <Pressable
          testID="desktop:rail-toggle"
          accessibilityRole="button"
          accessibilityLabel={railCollapsed ? '展开侧边栏' : '收起侧边栏'}
          accessibilityState={{ expanded: !railCollapsed }}
          onPress={() => {
            setOpenMenu(null);
            onToggleRail();
          }}
          style={({ pressed }) => [
            styles.iconButton,
            (pressed || railCollapsed) && { backgroundColor: glass.washStrong },
          ]}
        >
          <V9PanelIcon size={17} color={railCollapsed ? colors.ink : colors.sec} />
        </Pressable>

        <Pressable
          testID="desktop:search"
          accessibilityRole="button"
          accessibilityLabel="搜索对话"
          onPress={() => {
            setOpenMenu(null);
            onOpenSearch();
          }}
          style={({ pressed }) => [
            styles.iconButton,
            pressed && { backgroundColor: glass.washStrong },
          ]}
        >
          <V9Icon name="search" size={17} color={colors.sec} />
        </Pressable>

        <View style={[styles.divider, { backgroundColor: glass.hairline }]} />

        {menus.map((menu) => (
          <View key={menu.id} style={styles.menuWrap}>
            <Pressable
              testID={`desktop:menu:${menu.id}`}
              accessibilityRole="button"
              accessibilityLabel={menu.label}
              accessibilityState={{ expanded: openMenu === menu.id }}
              onPress={() => setOpenMenu((current) => (current === menu.id ? null : menu.id))}
              onHoverIn={() => {
                setOpenMenu((current) => (current ? menu.id : current));
              }}
              style={({ pressed }) => [
                styles.menuButton,
                (pressed || openMenu === menu.id) && { backgroundColor: glass.washStrong },
              ]}
            >
              <Text
                style={[
                  styles.menuLabel,
                  { color: openMenu === menu.id ? colors.ink : colors.sec },
                ]}
              >
                {menu.label}
              </Text>
            </Pressable>

            {openMenu === menu.id && (
              <View
                testID={`desktop:menu-panel:${menu.id}`}
                style={[
                  styles.menuPanel,
                  { backgroundColor: glass.card, borderColor: glass.hairline },
                ]}
              >
                {menu.items.map((item) => item.kind === 'separator' ? (
                  <View
                    key={item.id}
                    style={[styles.menuDivider, { backgroundColor: glass.hairline }]}
                  />
                ) : (
                  <Pressable
                    key={item.id}
                    testID={`desktop:menu-item:${menu.id}:${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    accessibilityState={{ checked: item.checked, disabled: item.disabled }}
                    disabled={item.disabled}
                    onPress={() => {
                      setOpenMenu(null);
                      item.onSelect();
                    }}
                    style={({ pressed }) => [
                      styles.menuItem,
                      pressed && { backgroundColor: glass.washStrong },
                    ]}
                  >
                    <View style={styles.menuCheck}>
                      {item.checked && <V9Icon name="check" size={12} color={colors.ink} />}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.menuItemText,
                        { color: item.disabled ? colors.mut : colors.ink },
                      ]}
                    >
                      {item.label}
                    </Text>
                    {item.shortcut && (
                      <Text style={[styles.menuShortcut, { color: colors.mut }]}>
                        {item.shortcut}
                      </Text>
                    )}
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    height: V9_DESKTOP_TITLEBAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    // 右侧给原生窗口按钮（约 138px）让位。
    paddingLeft: 8,
    paddingRight: 150,
    borderBottomWidth: 1,
    zIndex: 20,
  },
  menuBar: {
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 1,
  },
  iconButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 7,
  },
  divider: {
    width: 1,
    height: 16,
    marginHorizontal: 6,
  },
  menuWrap: {
    height: '100%',
    justifyContent: 'center',
  },
  menuButton: {
    height: 28,
    justifyContent: 'center',
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  menuLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  menuPanel: {
    position: 'absolute',
    top: 36,
    left: 0,
    width: 236,
    padding: 5,
    borderWidth: 1,
    borderRadius: 10,
    zIndex: 60,
    shadowColor: '#151715',
    shadowOpacity: 0.16,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 8 },
    elevation: 18,
  },
  menuItem: {
    height: 30,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  menuCheck: {
    width: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuItemText: {
    flex: 1,
    fontSize: 12.5,
  },
  menuShortcut: {
    fontSize: 10.5,
  },
  menuDivider: {
    height: 1,
    marginVertical: 4,
  },
});
