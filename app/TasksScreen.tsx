// 蓝鸟 UI v9 · 独立任务页（原型 data-view="tasks" 的 RN 移植）
// 真实任务沿用 HomeScreen 的 /agent-tasks 拉取、6s 轮询、状态分组和详情取消语义；
// 定时任务只读写 useUi() 的本机任务，不伪造后端执行能力。

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TaskAddSheet } from '../components/TaskAddSheet';
import { TaskDetailSheet } from '../components/TaskDetailSheet';
import { apiFetch } from '../lib/api/client';
import { API_PATHS } from '../lib/api/endpoints';
import type { AgentTask, AgentTasksResponse } from '../lib/api/types';
import { useUi } from './ui-state';
import { V7_SHADOWS, type V7Tokens } from './ui-theme';

// 与 HomeScreen 保持一致：非终态进入「进行中」，recovery 是正式终态，进入「已完成」。
const TASK_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  accepted: '已接收',
  running: '执行中',
  waiting_approval: '等待审批',
  retrying: '重试中',
  recovery: '待核对',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
  timed_out: '超时',
};
const RUNNING_STATUSES = new Set([
  'queued',
  'accepted',
  'running',
  'waiting_approval',
  'retrying',
]);
const CANCELLABLE_STATUSES = RUNNING_STATUSES;
const TASK_POLL_MS = 6000;

// 模板任务页固定使用纯白卡面；页面自身透明，保留全局壁纸。
const WHITE = '#ffffff';
const ON_WHITE = '#151715';

type TasksScreenProps = {
  visible: boolean;
  // 弹层位于页面内，打开时通知壳层收起悬浮导航。
  onSheetOpenChange: (open: boolean) => void;
};


function SectionHead({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children?: React.ReactNode;
}) {
  const { tokens: t, fontDelta } = useUi();
  const styles = createStyles(t, fontDelta);
  return (
    <View style={styles.sectionHead}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {count !== undefined ? <Text style={styles.sectionCount}>{count}</Text> : null}
      <View style={styles.spacer} />
      {children}
    </View>
  );
}

function EmptyCard({
  testID,
  message,
  onRetry,
}: {
  testID: string;
  message: string;
  onRetry?: () => void;
}) {
  const { tokens: t, fontDelta } = useUi();
  const styles = createStyles(t, fontDelta);
  return (
    <View testID={testID} style={[styles.card, styles.emptyCard]}>
      <Text style={styles.emptyText}>{message}</Text>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试读取任务"
          onPress={onRetry}
          style={styles.retryButton}
        >
          <Text style={styles.retryText}>重试</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function AgentTaskRow({
  task,
  onPress,
}: {
  task: AgentTask;
  onPress: () => void;
}) {
  const ui = useUi();
  const t = ui.tokens;
  const styles = createStyles(t, ui.fontDelta);
  const running = RUNNING_STATUSES.has(task.status);
  const statusLabel = TASK_STATUS_LABEL[task.status] ?? task.status;
  const statusColor = running ? t.mut : task.status === 'completed' ? t.up : t.down;
  const botLabel =
    ui.bots.find(bot => bot.n.toLowerCase() === task.botId.toLowerCase())?.n ?? task.botId;

  return (
    <Pressable
      testID={`agent-task-${task.taskId}`}
      accessibilityRole="button"
      accessibilityLabel={`查看任务：${task.goal}`}
      onPress={onPress}
      style={styles.taskRow}
    >
      <View style={styles.agentBadge}>
        <Text style={styles.agentBadgeText}>{botLabel.slice(0, 2).toUpperCase()}</Text>
      </View>
      <View style={styles.taskMain}>
        <Text style={styles.taskName} numberOfLines={1} ellipsizeMode="tail">
          {task.goal}
        </Text>
        <Text style={styles.taskBot} numberOfLines={1} ellipsizeMode="tail">
          {botLabel}
        </Text>
      </View>
      <View style={styles.statusPill}>
        <Text style={[styles.statusText, { color: statusColor }]}>{statusLabel}</Text>
      </View>
    </Pressable>
  );
}

// 原型 .toggle：34×20、16×16 knob、160ms 位移；只控制 useUi() 中的本地定时任务。
function TimerToggle({
  on,
  label,
  onToggle,
}: {
  on: boolean;
  label: string;
  onToggle: () => void;
}) {
  const [knob] = useState(() => new Animated.Value(on ? 16 : 2));
  useEffect(() => {
    Animated.timing(knob, {
      toValue: on ? 16 : 2,
      duration: 160,
      easing: Easing.out(Easing.ease),
      useNativeDriver: false,
    }).start();
  }, [on, knob]);

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
      accessibilityLabel={`切换${label}`}
      onPress={onToggle}
      hitSlop={6}
      style={timerToggleStyles.hit}
    >
      <Animated.View style={[timerToggleStyles.track, { backgroundColor: on ? ON_WHITE : '#f4f4f2' }]}>
        <Animated.View style={[timerToggleStyles.knob, { left: knob }]} />
      </Animated.View>
    </Pressable>
  );
}

const timerToggleStyles = StyleSheet.create({
  hit: { width: 34, height: 20, flexShrink: 0 },
  track: { width: 34, height: 20, borderRadius: 999, overflow: 'hidden' },
  knob: {
    position: 'absolute',
    top: 2,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: WHITE,
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
});

function TasksPage({
  onSheetOpenChange,
}: {
  onSheetOpenChange: (open: boolean) => void;
}) {
  const ui = useUi();
  const t = ui.tokens;
  const insets = useSafeAreaInsets();
  const styles = createStyles(t, ui.fontDelta);

  const [taskAddOpen, setTaskAddOpen] = useState(false);
  const [realDetailId, setRealDetailId] = useState<string | null>(null);
  const [agentTasks, setAgentTasks] = useState<AgentTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const requestSeq = useRef(0);

  const loadAgentTasks = useCallback(async (quiet = false) => {
    const requestId = ++requestSeq.current;
    if (!quiet) setLoading(true);
    setLoadError(false);
    try {
      const response = await apiFetch(API_PATHS.agentTasks('memory', 30));
      if (!response.ok) throw new Error('failed');
      const data = (await response.json()) as AgentTasksResponse;
      if (requestId !== requestSeq.current) return;
      setAgentTasks(Array.isArray(data.tasks) ? data.tasks : []);
    } catch {
      // 与 HomeScreen 一致：刷新失败保留上一次真实列表，不插入演示任务。
      if (requestId === requestSeq.current) setLoadError(true);
    } finally {
      if (requestId === requestSeq.current) setLoading(false);
    }
  }, []);

  // 初始请求延后到 effect 之后，避免挂载 effect 内同步触发 loading 级联渲染。
  useEffect(() => {
    const initialTimer = setTimeout(() => void loadAgentTasks(), 0);
    const timer = setInterval(() => void loadAgentTasks(true), TASK_POLL_MS);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(timer);
      requestSeq.current += 1;
    };
  }, [loadAgentTasks]);

  const sheetOpen = taskAddOpen || realDetailId !== null;
  useEffect(() => {
    onSheetOpenChange(sheetOpen);
    return () => onSheetOpenChange(false);
  }, [sheetOpen, onSheetOpenChange]);

  const runningTasks = agentTasks.filter(task => RUNNING_STATUSES.has(task.status));
  const completedTasks = agentTasks.filter(task => !RUNNING_STATUSES.has(task.status));
  const realDetailLive = agentTasks.find(task => task.taskId === realDetailId) ?? null;
  const retryRead = () => void loadAgentTasks();

  return (
    <View testID="tasks-screen" style={styles.screen}>
      <ScrollView
        testID="tasks-scroll"
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { paddingTop: insets.top + 26, paddingBottom: insets.bottom + 92 },
        ]}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
      >
        <View style={styles.header}>
          <Text style={styles.pageTitle}>任务</Text>
          <View style={styles.spacer} />
          <Pressable
            testID="tasks-new"
            accessibilityRole="button"
            accessibilityLabel="新建任务"
            onPress={() => setTaskAddOpen(true)}
            style={styles.newButton}
          >
            <Text style={styles.newGlyph}>＋</Text>
          </Pressable>
        </View>

        <View testID="tasks-running-section" style={styles.section}>
          <SectionHead title="进行中" count={runningTasks.length} />
          <View testID="tasks-running-card" style={runningTasks.length > 0 ? styles.card : undefined}>
            {runningTasks.length > 0 ? (
              runningTasks.map((task, index) => (
                <View key={task.taskId} style={index > 0 ? styles.dividedRow : undefined}>
                  <AgentTaskRow task={task} onPress={() => setRealDetailId(task.taskId)} />
                </View>
              ))
            ) : (
              <EmptyCard
                testID="tasks-running-empty"
                message={
                  loading
                    ? '正在读取任务…'
                    : loadError
                      ? '任务读取失败，请稍后重试'
                      : '暂无进行中的任务'
                }
                onRetry={loadError && !loading ? retryRead : undefined}
              />
            )}
          </View>
        </View>

        <View testID="tasks-completed-section" style={styles.section}>
          <SectionHead title="已完成" count={completedTasks.length} />
          <View testID="tasks-completed-card" style={completedTasks.length > 0 ? styles.card : undefined}>
            {completedTasks.length > 0 ? (
              completedTasks.map((task, index) => (
                <View key={task.taskId} style={index > 0 ? styles.dividedRow : undefined}>
                  <AgentTaskRow task={task} onPress={() => setRealDetailId(task.taskId)} />
                </View>
              ))
            ) : (
              <EmptyCard
                testID="tasks-completed-empty"
                message={
                  loading
                    ? '正在读取任务…'
                    : loadError
                      ? '任务读取失败，请稍后重试'
                      : '暂无已完成的任务'
                }
              />
            )}
          </View>
        </View>

        <View testID="tasks-timers-section" style={styles.section}>
          <SectionHead title="定时任务" />
          <View testID="tasks-timers-card" style={ui.tasks.length > 0 ? styles.card : undefined}>
            {ui.tasks.length > 0 ? (
              ui.tasks.map((task, index) => (
                <View key={`${task.t}-${task.l}-${index}`} style={index > 0 ? styles.dividedRow : undefined}>
                  <View style={styles.timerRow}>
                    <Text style={styles.timerTime}>{task.t}</Text>
                    <Text style={styles.timerName} numberOfLines={1} ellipsizeMode="tail">
                      {task.l}
                    </Text>
                    <TimerToggle
                      on={task.on}
                      label={task.l}
                      onToggle={() => ui.toggleTask(index)}
                    />
                  </View>
                </View>
              ))
            ) : (
              <EmptyCard testID="tasks-timers-empty" message="暂无定时任务" />
            )}
          </View>
        </View>
      </ScrollView>

      <TaskAddSheet visible={taskAddOpen} onClose={() => setTaskAddOpen(false)} />
      <TaskDetailSheet
        visible={realDetailLive !== null}
        onClose={() => setRealDetailId(null)}
        realTask={
          realDetailLive
            ? {
                taskId: realDetailLive.taskId,
                goal: realDetailLive.goal,
                botId: realDetailLive.botId,
                statusLabel: TASK_STATUS_LABEL[realDetailLive.status] ?? realDetailLive.status,
                cancellable: CANCELLABLE_STATUSES.has(realDetailLive.status),
                cancelRequested: realDetailLive.cancelRequested,
                resultSummary: realDetailLive.result?.summary ?? '',
                errorCode: realDetailLive.errorCode ?? '',
                result: realDetailLive.result ?? null,
              }
            : null
        }
        onRealCancelled={() => {
          setRealDetailId(null);
          void loadAgentTasks();
        }}
      />
    </View>
  );
}

// 原型 .files-scroll/.files-head/.section/.surface-card/.running-row/.recent-row/.task-row
function createStyles(t: V7Tokens, fontDelta: number) {
  return StyleSheet.create({
    screen: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      paddingHorizontal: 18,
      backgroundColor: 'transparent',
    },
    scroll: { flex: 1 },
    content: { paddingHorizontal: 0 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginHorizontal: 2,
      marginBottom: 18,
    },
    pageTitle: {
      color: t.ink,
      fontSize: 24 + fontDelta,
      fontWeight: '800',
      letterSpacing: -0.96,
    },
    spacer: { flex: 1 },
    newButton: {
      width: 38,
      height: 38,
      borderRadius: 12,
      backgroundColor: WHITE,
      alignItems: 'center',
      justifyContent: 'center',
      ...V7_SHADOWS.md,
    },
    newGlyph: { color: ON_WHITE, fontSize: 24, lineHeight: 28, fontWeight: '400' },
    section: { marginTop: 22 },
    sectionHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginHorizontal: 2,
      marginBottom: 10,
    },
    sectionTitle: { color: t.ink, fontSize: 12 + fontDelta, fontWeight: '700' },
    sectionCount: { color: t.mut, fontSize: 10 },
    card: {
      backgroundColor: WHITE,
      borderRadius: 18,
      overflow: 'hidden',
      ...V7_SHADOWS.md,
    },
    dividedRow: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#ececea' },
    taskRow: {
      minHeight: 62,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      paddingHorizontal: 13,
      paddingVertical: 10,
      backgroundColor: WHITE,
    },
    agentBadge: {
      width: 34,
      height: 34,
      borderRadius: 11,
      backgroundColor: '#f4f4f2',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    agentBadgeText: { color: t.sec, fontSize: 10, fontWeight: '800' },
    taskMain: { flex: 1, minWidth: 0 },
    taskName: { color: ON_WHITE, fontSize: 12 + fontDelta, fontWeight: '600' },
    taskBot: { color: t.mut, fontSize: 10, marginTop: 4 },
    statusPill: {
      backgroundColor: '#f4f4f2',
      borderRadius: 999,
      paddingHorizontal: 7,
      paddingVertical: 4,
      flexShrink: 0,
    },
    statusText: { fontSize: 9, fontWeight: '700' },
    timerRow: {
      minHeight: 56,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 13,
      backgroundColor: WHITE,
    },
    timerTime: { color: t.mut, fontSize: 10, width: 38, flexShrink: 0 },
    timerName: { color: ON_WHITE, fontSize: 12 + fontDelta, flex: 1, minWidth: 0 },
    emptyCard: {
      minHeight: 62,
      paddingHorizontal: 13,
      paddingVertical: 14,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: WHITE,
    },
    emptyText: { color: t.mut, fontSize: 12 + fontDelta, textAlign: 'center' },
    retryButton: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 999, backgroundColor: '#f4f4f2' },
    retryText: { color: t.info, fontSize: 11, fontWeight: '700' },
  });
}

// 隐藏时卸载可见区：轮询和弹层自然停止，重新进入时读取最新任务。
export function TasksScreen({ visible, onSheetOpenChange }: TasksScreenProps) {
  if (!visible) {
    return (
      <View
        testID="tasks-screen"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ display: 'none' }}
      />
    );
  }
  return <TasksPage onSheetOpenChange={onSheetOpenChange} />;
}
