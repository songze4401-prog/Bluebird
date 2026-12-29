import { StyleSheet } from 'react-native';

// thread 顶部留白，避开顶部导航胶囊。
// 假状态栏移除后从原 128 减去其 30px 高度，保持消息与导航的间距不变。
export const TEMPLATE_THREAD_TOP_PADDING = 98;

export const CHAT_FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

export const chatStyles = StyleSheet.create({
  screen: {
    ...CHAT_FILL,
    // 不裁切：历史抽屉是 screen 的兄弟节点，要向上铺进状态栏；
    // 页面内容由下面的 main 自己裁剪。
  },
  main: {
    flex: 1,
    overflow: 'hidden',
  },
  threadTarget: {
    ...CHAT_FILL,
    // 不设 zIndex：排在头部胶囊之后、输入条之前，靠头部/输入条自己的 zIndex 压在上面。
  },
  threadList: {
    flex: 1,
  },
  threadListDesktop: {
    width: '100%',
    maxWidth: 820,
    alignSelf: 'center',
  },
  threadContent: {
    // 反向列表里 paddingTop 落在视觉底部：给输入框/面板留出避让空间；
    // paddingBottom 则落在视觉顶部，避开顶部导航胶囊。
    paddingTop: 124,
    paddingBottom: TEMPLATE_THREAD_TOP_PADDING,
    paddingHorizontal: 18,
  },
  threadContentDesktop: {
    // 桌面没有顶部胶囊，视觉顶部只留常规间距，内容列限宽居中。
    paddingBottom: 28,
    paddingHorizontal: 24,
  },
  desktopHero: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  desktopHeroTitle: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: 0.2,
    textAlign: 'center',
  },
  threadHidden: { opacity: 0 },
  threadPlaceholder: { ...CHAT_FILL, alignItems: 'center', justifyContent: 'center' },
  threadPlaceholderText: { fontSize: 12 },
  toolDetail: {
    width: '86%',
    alignSelf: 'flex-start',
    marginTop: 3,
    marginLeft: 2,
    fontSize: 10,
    lineHeight: 16.5,
  },
  officeDeliveries: {
    gap: 10,
    paddingTop: 6,
    paddingBottom: 4,
  },
  // 办公任务完成后模型单独发的消息：文字气泡 + 文件气泡，靠左排列。
  officeMessageRow: {
    alignItems: 'flex-start',
    gap: 6,
    paddingTop: 8,
    paddingBottom: 4,
  },
  officeMessageBubble: {
    maxWidth: '86%',
    borderTopLeftRadius: 4,
    borderTopRightRadius: 16,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  officeMessageText: {
    fontSize: 14,
    lineHeight: 21,
  },
  officeLoadMore: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  officeLoadMoreText: {
    fontSize: 10.5,
    fontWeight: '500',
  },
  loadOlder: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginTop: 4,
    marginBottom: 8,
  },
  loadOlderText: {
    fontSize: 12,
  },
  retryRow: {
    alignSelf: 'flex-end',
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginTop: 4,
  },
  retryText: {
    fontSize: 12,
  },
  typing: {
    width: '86%',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 8,
  },
  liveTyping: {
    width: '86%',
    alignSelf: 'flex-start',
    gap: 4,
    marginTop: 8,
  },
  liveStepsToggle: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  liveStepsToggleText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  typingText: {
    fontSize: 11,
  },
  dot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  dotDelay: {
    opacity: 0.7,
  },
  dotDelay2: {
    opacity: 0.4,
  },
  scrollBottomWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 142,
    zIndex: 8,
    alignItems: 'center',
  },
  scrollBottom: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
