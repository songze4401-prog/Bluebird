import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import type { V9ApprovalSource, V9ApprovalView, V9TaskSource, V9TaskView } from '../backend/types';
import { TaskDetailSheet } from '../components/tasks/TaskDetailSheet';
import {
  V9_COMPLETED_TASK,
  V9_RUNNING_TASK,
  V9_SCHEDULED_TASKS,
  type V9ScheduledTask,
} from '../data/tasks-files-mock';
import { useV9 } from '../V9Provider';

export function TasksScreen({
  taskSource,
  approvalSource,
}: {
  taskSource?: V9TaskSource;
  approvalSource?: V9ApprovalSource;
}) {
  const { colors, fontScale, showToast, setOverlayOpen } = useV9();
  const [schedules, setSchedules] = useState<V9ScheduledTask[]>(V9_SCHEDULED_TASKS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTasks, setActiveTasks] = useState<V9TaskView[]>([]);
  const [doneTasks, setDoneTasks] = useState<V9TaskView[]>([]);
  const [approvals, setApprovals] = useState<V9ApprovalView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const runningTaskRef = useRef<React.ElementRef<typeof Pressable>>(null);

  // 数据源切换时，旧列表和详情不能继续操作新数据源。
  const [sources, setSources] = useState({ taskSource, approvalSource });
  if (sources.taskSource !== taskSource || sources.approvalSource !== approvalSource) {
    setSources({ taskSource, approvalSource });
    if (sources.taskSource !== taskSource) {
      setActiveTasks([]);
      setDoneTasks([]);
      setSelectedId(null);
    }
    if (sources.approvalSource !== approvalSource) setApprovals([]);
  }

  const finished = useRef(new Set<string>());
  useEffect(() => {
    let cancelled = false;
    finished.current.clear();
    if (!taskSource) return;
    taskSource.listActive().then((rows) => {
      if (!cancelled) setActiveTasks(rows.filter(row => !finished.current.has(row.id)));
    }).catch(() => { if (!cancelled) showToast('进行中任务加载失败'); });
    taskSource.listDone().then((rows) => {
      if (cancelled) return;
      setDoneTasks(previous => {
        const ids = new Set(previous.map(row => row.id));
        return [...previous, ...rows.filter(row => !ids.has(row.id))];
      });
    }).catch(() => { if (!cancelled) showToast('已完成任务加载失败'); });
    return () => { cancelled = true; };
  }, [taskSource, showToast]);

  useEffect(() => {
    let cancelled = false;
    approvalSource?.listPending().then(rows => {
      if (!cancelled) setApprovals(rows);
    }).catch(() => { if (!cancelled) showToast('待审批列表加载失败'); });
    return () => { cancelled = true; };
  }, [approvalSource, showToast]);

  // 子 Agent 结果实时推送：结果一到就把对应任务从「进行中」移到「已完成」，
  // 并带上结果摘要。聊天页不显示这些消息，任务页是唯一展示位置。
  // 用 ref 持有最新列表，避免 activeTasks 变化导致 SSE 反复重连。
  const activeTasksRef = useRef<V9TaskView[]>([]);
  useEffect(() => { activeTasksRef.current = activeTasks; }, [activeTasks]);

  useEffect(() => {
    if (!taskSource?.subscribeResults) return;
    const controller = new AbortController();
    let disposed = false;

    taskSource.subscribeResults((events) => {
      if (disposed) return;
      for (const event of events) {
        finished.current.add(event.taskId);
        setSelectedId(id => id === event.taskId ? null : id);
        const known = activeTasksRef.current.find((task) => task.id === event.taskId);
        const summary = event.summary
          ?? (event.type === 'delivery_failed' ? '结果投递失败' : '结果已回传');
        setActiveTasks((previous) => previous.filter((task) => task.id !== event.taskId));
        setDoneTasks((previous) => {
          const existing = previous.find((task) => task.id === event.taskId);
          const base = existing ?? known;
          return [
            {
              id: event.taskId,
              title: base?.title ?? '子 Agent 任务',
              agent: base?.agent ?? 'Agent',
              badge: base?.badge ?? 'AG',
              status: event.type === 'delivery_failed' ? '投递失败' : '结果已回传',
              result: summary,
            },
            ...previous.filter((task) => task.id !== event.taskId),
          ];
        });
      }
    }, controller.signal).catch(() => {
      // 订阅失败时保持静态列表；不影响任务页其它功能。
    });

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [taskSource]);

  const live = Boolean(taskSource || approvalSource);
  const runningList = live ? activeTasks : [V9_RUNNING_TASK as V9TaskView];
  const doneList = live ? doneTasks : [V9_COMPLETED_TASK as V9TaskView];
  const runningTask = runningList.find(task => task.id === selectedId);
  const detailOpen = Boolean(runningTask);

  function closeDetail() {
    setSelectedId(null);
    requestAnimationFrame(() => runningTaskRef.current?.focus());
  }

  useEffect(() => {
    setOverlayOpen(detailOpen);
  }, [detailOpen, setOverlayOpen]);

  function toggleSchedule(id: V9ScheduledTask['id']) {
    const current = schedules.find((item) => item.id === id);
    if (!current) return;
    const nextEnabled = !current.enabled;
    showToast(nextEnabled ? '定时任务已开启' : '定时任务已关闭');
    setSchedules((previous) =>
      previous.map((item) => item.id === id ? { ...item, enabled: nextEnabled } : item)
    );
  }

  async function decideApproval(id: string, action: 'approve' | 'reject') {
    if (!approvalSource || busyId) return;
    setBusyId(id);
    try {
      await approvalSource.decide(id, action);
      setApprovals((previous) => previous.filter((item) => item.id !== id));
      showToast(action === 'approve' ? '已同意' : '已拒绝');
    } catch {
      showToast('操作失败，请重试');
    } finally {
      setBusyId(null);
    }
  }

  async function stopTask() {
    const task = runningTask;
    closeDetail();
    if (!live || !taskSource || !task) {
      showToast('任务已停止');
      return;
    }
    try {
      await taskSource.cancel(task.id);
      setActiveTasks((previous) => previous.filter((item) => item.id !== task.id));
      showToast('任务已停止');
    } catch {
      showToast('停止失败，请重试');
    }
  }

  return (
    <View testID="tasks:screen" style={styles.screen}>
      <ScrollView
        testID="tasks:scroll"
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        accessibilityElementsHidden={detailOpen}
        aria-hidden={detailOpen}
        importantForAccessibility={detailOpen ? 'no-hide-descendants' : 'auto'}
        pointerEvents={detailOpen ? 'none' : 'auto'}
      >
        <View style={styles.head}>
          <Text style={[styles.title, { color: colors.ink }]}>任务</Text>
          <View style={styles.spacer} />
          <Pressable
            testID="tasks:create"
            accessibilityRole="button"
            accessibilityLabel="新建任务"
            onPress={() => showToast('已打开添加定时任务入口')}
            style={styles.iconButton}
          >
            <V9Icon name="plus" size={20} color="#151715" />
          </Pressable>
        </View>

        {approvals.length > 0 && (
          <View style={styles.section} testID="tasks:approval-section">
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>待审批</Text>
              <Text style={[styles.count, { color: colors.mut }]}>{approvals.length}</Text>
            </View>
            <View style={styles.card} testID="tasks:approval-list">
              {approvals.map((item, index) => (
                <View
                  key={item.id}
                  testID={`tasks:approval-row:${item.id}`}
                  style={[styles.approvalRow, index === approvals.length - 1 && styles.approvalRowLast]}
                >
                  <View style={styles.agentBadge}><Text style={styles.agentBadgeText}>{item.badge}</Text></View>
                  <View style={styles.taskMain}>
                    <Text style={styles.taskTitle} numberOfLines={2}>{item.title}</Text>
                    <Text style={styles.taskMeta}>{item.meta}</Text>
                  </View>
                  <View style={styles.approvalActions}>
                    <Pressable
                      testID={`tasks:approval-approve:${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`同意 ${item.title}`}
                      disabled={busyId === item.id}
                      onPress={() => decideApproval(item.id, 'approve')}
                      style={[styles.actionButton, busyId === item.id && styles.actionButtonBusy]}
                    >
                      <Text style={styles.actionButtonText}>同意</Text>
                    </Pressable>
                    <Pressable
                      testID={`tasks:approval-reject:${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`拒绝 ${item.title}`}
                      disabled={busyId === item.id}
                      onPress={() => decideApproval(item.id, 'reject')}
                      style={[styles.actionButton, styles.actionButtonGhost, busyId === item.id && styles.actionButtonBusy]}
                    >
                      <Text style={[styles.actionButtonText, styles.actionButtonGhostText]}>拒绝</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          </View>
        )}

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>进行中</Text>
            <Text style={[styles.count, { color: colors.mut }]}>{runningList.length}</Text>
          </View>
          {runningList.length === 0 ? (
            <View style={[styles.card, styles.emptyRow]} testID="tasks:running-empty">
              <Text style={[styles.emptyText, { color: colors.mut }]}>暂无进行中的任务</Text>
            </View>
          ) : (
            runningList.map((task, index) => (
              <Pressable
                key={task.id}
                ref={index === 0 ? runningTaskRef : undefined}
                testID={index === 0 ? 'tasks:running-task' : `tasks:running-task:${task.id}`}
                accessibilityRole="button"
                onPress={() => setSelectedId(task.id)}
                style={[styles.card, styles.taskCard, index > 0 && styles.cardSpaced]}
              >
                <View style={styles.agentBadge}><Text style={styles.agentBadgeText}>{task.badge}</Text></View>
                <View style={styles.taskMain}>
                  <Text style={styles.taskTitle} numberOfLines={2}>{task.title}</Text>
                  <Text style={styles.taskMeta}>{task.agent} · {task.status}</Text>
                </View>
              </Pressable>
            ))
          )}
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>已完成</Text>
            <Text style={[styles.count, { color: colors.mut }]}>{doneList.length}</Text>
          </View>
          {doneList.length === 0 ? (
            <View style={[styles.card, styles.emptyRow]} testID="tasks:completed-empty">
              <Text style={[styles.emptyText, { color: colors.mut }]}>暂无已完成的任务</Text>
            </View>
          ) : (
            doneList.map((task, index) => (
              <View
                key={task.id}
                testID={index === 0 ? 'tasks:completed-task' : `tasks:completed-task:${task.id}`}
                style={[styles.card, styles.taskCard, index > 0 && styles.cardSpaced]}
              >
                <View style={styles.agentBadge}><Text style={styles.agentBadgeText}>{task.badge}</Text></View>
                <View style={styles.taskMain}>
                  <Text style={styles.taskTitle} numberOfLines={2}>{task.title}</Text>
                  <Text style={styles.taskMeta}>{task.agent} · {task.status}</Text>
                  {task.result ? (
                    <Text
                      testID={`tasks:result:${task.id}`}
                      style={[styles.taskResult, { color: colors.sec }]}
                      numberOfLines={3}
                    >
                      {task.result}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))
          )}
        </View>

        {!live && (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>定时任务</Text>
              <View style={styles.spacer} />
            </View>
            <View testID="tasks:scheduled-task" style={styles.card}>
              {schedules.map((item, index) => (
                <View
                  key={item.id}
                  testID={`tasks:schedule-row:${item.id}`}
                  style={[styles.scheduleRow, index === schedules.length - 1 && styles.scheduleRowLast]}
                >
                  <Text style={styles.scheduleTime}>{item.time}</Text>
                  <Text style={[styles.scheduleName, { fontSize: 12 * fontScale }]}>{item.title}</Text>
                  <Pressable
                    testID={`tasks:schedule-toggle:${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`切换${item.title}`}
                    accessibilityState={{ checked: item.enabled }}
                    onPress={() => toggleSchedule(item.id)}
                    style={[styles.toggle, item.enabled && styles.toggleOn]}
                  >
                    <View style={[styles.toggleKnob, item.enabled && styles.toggleKnobOn]} />
                  </Pressable>
                </View>
              ))}
            </View>
          </View>
        )}
      </ScrollView>
      {detailOpen && runningTask && (
        <TaskDetailSheet
          live={live}
          task={runningTask}
          onClose={closeDetail}
          onStop={stopTask}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingTop: 26,
    paddingHorizontal: 18,
    paddingBottom: 92,
  },
  head: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 2,
    marginBottom: 18,
  },
  title: {
    fontSize: 24,
    lineHeight: 28.8,
    fontWeight: '800',
    letterSpacing: -0.96,
    color: '#151715',
  },
  spacer: {
    flex: 1,
  },
  iconButton: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  section: {
    marginTop: 22,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 2,
    marginBottom: 10,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '800',
    color: '#151715',
  },
  count: {
    fontSize: 10,
  },
  card: {
    borderRadius: 18,
    backgroundColor: '#ffffff',
    overflow: 'hidden',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  cardSpaced: {
    marginTop: 8,
  },
  taskCard: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 13,
    paddingVertical: 12,
  },
  agentBadge: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 11,
    backgroundColor: '#efefec',
  },
  agentBadgeText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#151715',
  },
  taskMain: {
    flex: 1,
    gap: 5,
  },
  taskTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#151715',
  },
  taskMeta: {
    marginTop: 4,
    fontSize: 10,
    color: '#151715',
  },
  taskResult: {
    marginTop: 6,
    fontSize: 11,
    lineHeight: 15,
  },
  approvalRow: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 13,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
  },
  approvalRowLast: {
    borderBottomWidth: 0,
  },
  approvalActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionButton: {
    minWidth: 44,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#151715',
  },
  actionButtonBusy: {
    opacity: 0.5,
  },
  actionButtonText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#ffffff',
  },
  actionButtonGhost: {
    backgroundColor: '#efefec',
  },
  actionButtonGhostText: {
    color: '#151715',
  },
  emptyRow: {
    minHeight: 56,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
  },
  emptyText: {
    fontSize: 10,
  },
  scheduleRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 13,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
  },
  scheduleRowLast: {
    borderBottomWidth: 0,
  },
  scheduleTime: {
    width: 38,
    fontSize: 10,
    color: '#151715',
  },
  scheduleName: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    color: '#151715',
  },
  toggle: {
    width: 34,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#efefec',
    padding: 2,
  },
  toggleOn: {
    backgroundColor: '#151715',
  },
  toggleKnob: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  toggleKnobOn: {
    backgroundColor: '#f7f7f5',
    transform: [{ translateX: 14 }],
  },
});
