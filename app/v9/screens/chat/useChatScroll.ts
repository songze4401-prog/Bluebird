import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import type { FlatList } from 'react-native';

import type { ThreadRow } from './chatTypes';

/**
 * 消息列表的滚动控制：
 * - 反向列表的偏移 0 = 最新一条，回底/定位都围绕这个原点；
 * - web/Electron 下接管滚轮，用 rAF 做补间，避免一格跳 100px；
 * - 只在跨过阈值那一下更新「回到最新」按钮，避免每个 scroll 事件都重渲染。
 */
export function useChatScroll({ keyboardOpen }: { keyboardOpen: boolean }) {
  // 反向列表：偏移 0 就是最新一条，滚动/定位都只围绕这个原点。
  const scrollRef = useRef<FlatList<ThreadRow>>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  // 滚动时只在跨过阈值这一下更新状态：每个 scroll 事件都 setState
  // 会让整屏跟着重渲染，滚轮越滚越滞。
  const showScrollBottomRef = useRef(false);

  const scrollToBottom = useCallback(() => {
    // 反向列表的偏移 0 = 最新一条。
    scrollRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  /** 键盘/面板展开时把视口钉在最新一条（反向列表的偏移 0）。 */
  const scrollToLatest = useCallback((animated: boolean) => {
    scrollRef.current?.scrollToOffset({ offset: 0, animated });
  }, []);

  // 消息列表的滚动手感：
  // 1) 关掉浏览器滚动锚定——反向列表内容变化时它会在背后改 scrollTop，滚起来会自己"弹"一下；
  // 2) 滚动链收在本列表内，滚到头不再把滚轮继续传给外层页面。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent =
      '[data-testid="chat:thread"]{overflow-anchor:none!important;overscroll-behavior:contain!important}';
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  // 滚轮补间：Electron 里 Chromium 没有滚轮惯性动画，一格就是一帧跳 100px，
  // 长对话翻起来像"蹦"。这里把滚轮增量攒成目标位置，用 rAF 做指数缓动；
  // 触控板/自由滚轮的小增量（< 30px）直接放行原生滚动，不做二次加工。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const THREAD = '[data-testid="chat:thread"]';
    const EASE = 0.3;
    // 单帧最多走这么多：急速连滚时目标会攒得很远，不封顶会一帧蹦几百像素。
    const MAX_STEP = 120;
    let raf = 0;
    let target: number | null = null;
    let scroller: HTMLElement | null = null;

    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      target = null;
    };

    const tick = () => {
      if (!scroller || target === null) {
        raf = 0;
        return;
      }
      // 列表内容可能在滚动中变高/变矮（新消息、折叠步骤），每帧重新夹住目标，
      // 否则目标越界会让补间原地空转。
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const goal = Math.max(0, Math.min(max, target));
      target = goal;
      const diff = goal - scroller.scrollTop;
      if (Math.abs(diff) < 0.5) {
        scroller.scrollTop = goal;
        raf = 0;
        target = null;
        return;
      }
      scroller.scrollTop += Math.max(-MAX_STEP, Math.min(MAX_STEP, diff * EASE));
      raf = requestAnimationFrame(tick);
    };

    /** 消息里若有自己的竖滚区域（代码块等），滚到它还能动时交还原生。 */
    const nestedScrollerCanScroll = (start: Element, host: HTMLElement, delta: number) => {
      let node: Element | null = start;
      while (node && node !== host) {
        const overflowY = getComputedStyle(node).overflowY;
        if (
          (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
          node.scrollHeight > node.clientHeight + 1
        ) {
          const max = node.scrollHeight - node.clientHeight;
          if (delta < 0 ? node.scrollTop > 0 : node.scrollTop < max - 1) return true;
        }
        node = node.parentElement;
      }
      return false;
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      const host = (event.target as Element | null)?.closest?.(THREAD) as HTMLElement | null;
      if (!host) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      // 行/页单位的滚轮换算成像素，跟 Chromium 的节奏对齐。
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.clientHeight : 1;
      const delta = event.deltaY * unit;
      if (Math.abs(delta) < 30) return;
      if (nestedScrollerCanScroll(event.target as Element, host, delta)) return;
      // 反向列表整块是 scaleY(-1)，滚轮方向和 scrollTop 相反。
      const transform = getComputedStyle(host).transform;
      const flipped = transform !== 'none' && new DOMMatrixReadOnly(transform).d < 0;
      const step = flipped ? -delta : delta;
      event.preventDefault();
      // RN Web 给 inverted 列表挂了自己的滚轮监听（一格直接跳 100px），
      // 捕获阶段截停，免得它和补间各滚各的。
      event.stopPropagation();
      scroller = host;
      const max = Math.max(0, host.scrollHeight - host.clientHeight);
      const base = target === null ? host.scrollTop : target;
      target = Math.max(0, Math.min(max, base + step));
      if (!raf) raf = requestAnimationFrame(tick);
    };

    // 点击/拖动（含拖滑块、点"回到最新"、点发送）立刻交还控制权，
    // 免得补间和别的滚动动画抢同一个 scrollTop。
    const onPointerDown = () => stop();

    document.addEventListener('wheel', onWheel, { passive: false, capture: true });
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('wheel', onWheel, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, true);
      stop();
    };
  }, []);

  useEffect(() => {
    if (!keyboardOpen) return;
    requestAnimationFrame(() => scrollToLatest(false));
  }, [keyboardOpen, scrollToLatest]);

  return {
    scrollRef,
    showScrollBottom,
    showScrollBottomRef,
    setShowScrollBottom,
    scrollToBottom,
    scrollToLatest,
  };
}
