export {
  V9_OVERLAY_IDS,
  V9_PAGE_IDS,
  V9_UI_MANIFEST,
} from './ui-manifest';
export type {
  V9ElementKind,
  V9ElementSpec,
  V9OverlaySpec,
  V9PageKind,
  V9PageSpec,
  V9ScenarioSpec,
  V9UiManifest,
} from './ui-manifest';

export {
  V9_CONNECTION_ENTRIES,
  V9_CONNECTION_PAGE_IDS,
  V9_MAIN_PAGE_IDS,
  V9_NAV_ITEMS,
  V9_PAGE_IDS as V9_NAVIGATION_PAGE_IDS,
  V9_SETTINGS_ENTRIES,
  V9_SETTINGS_PAGE_IDS,
  assertV9NavigationMatchesManifest,
  getV9Page,
  isV9PageId,
} from './navigation';
export type {
  V9ConnectionPageId,
  V9MainPageId,
  V9PageId,
  V9SettingsPageId,
} from './navigation';

export * from './theme';
export {
  V9_DEMO_IMAGE,
  V9_ICON_DEFINITIONS,
  V9_ICON_NAMES,
  V9Icon,
  buildV9IconXml,
} from './assets';
export type { V9IconName, V9IconProps } from './assets';

export { V9Provider, useV9 } from './V9Provider';
export type { V9UiSnapshot, V9UiStore } from './V9Provider';
export { V9Root } from './V9Root';
export { V9Shell } from './V9Shell';
export { V9StatusBar } from './components/primitives/StatusBar';
export { V9Toast } from './components/primitives/Toast';
export { V9BottomNav } from './components/primitives/BottomNav';
export { V9Wallpaper } from './components/primitives/Wallpaper';
export { V9PageTransition } from './components/primitives/PageTransition';
export { ChatScreen } from './screens/ChatScreen';
export { TasksScreen } from './screens/TasksScreen';
export { WorkspaceFilesScreen } from './screens/WorkspaceFilesScreen';
export { SettingsScreen } from './screens/settings/SettingsScreen';
