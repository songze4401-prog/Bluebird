import { useEffect, useState } from 'react';
import type { MutableRefObject } from 'react';

import { useOfficeDeliveryFeed } from '../../data/office-delivery-feed';
import { v9Timestamp, type V9ChatMessage } from '../../data/chat-mock';
import type { V9OfficeFileFormat, V9OfficeSource, V9OfficeTemplate } from '../../backend/types';

/**
 * 办公交付：制作入口能力、交付列表状态机与提交动作。
 * 交付卡片以查询接口为权威数据源，SSE 只触发刷新。
 */
export function useChatDelivery({
  officeSource,
  generationRef,
  sessionIdRef,
  loadedSessionId,
  setMessages,
  showToast,
  scrollToBottom,
}: {
  officeSource?: V9OfficeSource;
  generationRef: MutableRefObject<number>;
  sessionIdRef: MutableRefObject<string>;
  loadedSessionId: string | null;
  setMessages: React.Dispatch<React.SetStateAction<V9ChatMessage[]>>;
  showToast: (message: string) => void;
  scrollToBottom: () => void;
}) {
  // 制作入口显隐完全由服务端能力信息决定；交付卡片由查询接口渲染（权威数据源），
  // SSE（useBotResultStream 等价能力：officeSource.subscribeTaskEvents）只触发刷新。
  const [officeEnabled, setOfficeEnabled] = useState(false);
  // 阶段 6A：可生成的格式由服务端声明，客户端只做交集；默认按 5C 的三种，
  // 等服务端能力返回后再收敛（老服务没有该字段时保持三种）。
  const [officeFormats, setOfficeFormats] = useState<string[]>(['txt', 'md', 'csv']);
  const [officeComposeOpen, setOfficeComposeOpen] = useState(false);
  // 交付列表状态机：切换会话立即清空、旧响应按代次/请求序号拒绝、
  // 服务端按任务类型过滤 + 游标分页（P1-2 / P2-2）。
  const {
    begin: beginOfficeFeed,
    ensure: ensureOfficeFeed,
    refresh: refreshOfficeDeliveries,
    loadMore: loadMoreOfficeDeliveries,
    deliveries: officeDeliveries,
    nextCursor: officeNextCursor,
    loadingMore: officeLoadingMore,
  } = useOfficeDeliveryFeed(officeSource, showToast);

  // 制作入口显隐：跟随服务端能力开关（不读环境变量）；开关关闭时入口隐藏，
  // 已交付文件仍可查看与下载（卡片与刷新不依赖该开关）。
  // 阶段 6A：格式清单同样来自服务端，入口与选项都按「服务端声明 ∩ 客户端支持」。
  useEffect(() => {
    if (!officeSource) return;
    let cancelled = false;
    officeSource
      .isEnabled()
      .then((enabled) => {
        if (!cancelled) setOfficeEnabled(enabled);
      })
      .catch(() => {});
    if (officeSource.formats) {
      officeSource
        .formats()
        .then((formats) => {
          if (!cancelled && Array.isArray(formats)) setOfficeFormats(formats);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [officeSource]);

  // 会话切换 / 首次加载 → 拉取该会话的交付任务（服务端 parentSessionId 持久关联）。
  // 切换时的清空在 beginSession 里同步完成（见 beginOfficeFeed），这里只处理
  // 「组件重新挂载但会话已在 Context 里加载过」的情况：同一会话不重复拉取。
  useEffect(() => {
    if (!officeSource || !loadedSessionId) return;
    ensureOfficeFeed(loadedSessionId, generationRef.current);
  }, [officeSource, loadedSessionId, ensureOfficeFeed, generationRef]);

  // 结果流（既有 /agent-results/stream）：只触发刷新，查询接口才是权威数据源。
  // 该订阅自带断线重连与事件去重，不额外新增一套通知协议。
  useEffect(() => {
    if (!officeSource) return;
    const controller = new AbortController();
    officeSource
      .subscribeTaskEvents(sessionIdRef.current, () => refreshOfficeDeliveries(), controller.signal)
      .catch(() => {
        /* 订阅失败静默：查询接口仍可用 */
      });
    return () => controller.abort();
  }, [officeSource, loadedSessionId, refreshOfficeDeliveries, sessionIdRef]);

  async function submitOfficeCompose(input: {
    goal: string;
    files: {
      name: string;
      format: V9OfficeFileFormat;
      template?: V9OfficeTemplate;
      // 6D2B：同源 PDF 的稳定引用，随 outputPlan 参与服务端幂等签名。
      sourceId?: string;
    }[];
    clientMessageId: string;
  }) {
    if (!officeSource) return false;
    // P1-2：提交前固化归属（会话 id + generation 代次）。创建任务可能很慢，
    // 期间切换会话（A→B、A→B→A）或页面卸载时，结果只能算在服务端，
    // 不得写进当前会话的聊天流、交付列表或滚动位置。
    const sessionId = sessionIdRef.current;
    const epoch = generationRef.current;
    const created = await officeSource.createTask({
      sessionId,
      // P2-1：消息 id 由幂等键派生，服务端落盘后回传；这里不传内存里的临时 id。
      parentMessageId: null,
      goal: input.goal,
      files: input.files,
      clientMessageId: input.clientMessageId,
    });
    if (!created.taskId) throw new Error('任务创建失败');
    // 任务已由服务端正常执行；归属过期时直接结束，不改动当前 UI。
    if (epoch !== generationRef.current || sessionIdRef.current !== sessionId) {
      return true;
    }
    // 原消息即时进入聊天流：刷新后历史里是同一条（id 相同），不会重复。
    if (created.parentMessage) {
      const message: V9ChatMessage = {
        id: created.parentMessage.id,
        role: 'user',
        text: created.parentMessage.content,
        time: v9Timestamp(new Date(created.parentMessage.createdAt)),
      };
      setMessages((previous) =>
        previous.some((item) => item.id === message.id) ? previous : [...previous, message]
      );
      requestAnimationFrame(() => scrollToBottom());
    }
    refreshOfficeDeliveries();
    return true;
  }

  return {
    officeEnabled,
    officeFormats,
    officeComposeOpen,
    setOfficeComposeOpen,
    beginOfficeFeed,
    officeDeliveries,
    officeNextCursor,
    officeLoadingMore,
    refreshOfficeDeliveries,
    loadMoreOfficeDeliveries,
    submitOfficeCompose,
  };
}
