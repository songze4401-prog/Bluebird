import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import type { V9ApprovalSource, V9ApprovalView, V9OfficeDeliveryView, V9OfficeSource, V9TaskSource, V9TaskView } from '../backend/types';
import { TaskDetailSheet } from '../components/tasks/TaskDetailSheet';
import { OfficeDeliveryCard } from '../components/chat/OfficeDeliveryCard';
import { V9GlassSurface } from '../components/primitives/GlassSurface';
import { isV9DesktopLayout } from '../desktop/detect';
import {
  V9_COMPLETED_TASK,
  V9_RUNNING_TASK,
  V9_SCHEDULED_TASKS,
  type V9ScheduledTask,
} from '../data/tasks-files-mock';
import {
  applyTaskMeta,
  liveResultOf,
  mergeQueryTasks,
  upsertLiveTask,
  type LiveTaskResult,
} from '../data/task-merge';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';

export function TasksScreen({
  taskSource,
  approvalSource,
  officeSource,
}: {
  taskSource?: V9TaskSource;
  approvalSource?: V9ApprovalSource;
  officeSource?: V9OfficeSource;
}) {
  const { colors, fontScale, resolvedTheme, showToast, setOverlayOpen, invalidateOfficeReader } = useV9();
  // 桌面任务页右上角不再留新建任务圆圈：入口和标题抢位置，且尚未接真实创建流程。
  const desktop = isV9DesktopLayout();
  // 卡片材质：和导航胶囊同一块玻璃（内部铺壁纸虚化 + 洗色），
  // 不再铺实心白、不画描边、不加 Android elevation。
  const glass = V9_GLASS[resolvedTheme];
  const cardShadow = { shadowColor: colors.ink };
  const chipStyle = { backgroundColor: glass.wash };
  const [schedules, setSchedules] = useState<V9ScheduledTask[]>(V9_SCHEDULED_TASKS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTasks, setActiveTasks] = useState<V9TaskView[]>([]);
  const [doneTasks, setDoneTasks] = useState<V9TaskView[]>([]);
  const [approvals, setApprovals] = useState<V9ApprovalView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [officeDetailId, setOfficeDetailId] = useState<string | null>(null);
  const [officeDetail, setOfficeDetail] = useState<V9OfficeDeliveryView | null>(null);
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
    setOfficeDetailId(null);
    setOfficeDetail(null);
  }

  const finished = useRef(new Set<string>());
  // 结果 SSE 已写入的终态：查询响应只补元数据，不得让状态/结果倒退。
  const liveResults = useRef(new Map<string, LiveTaskResult>());
  useEffect(() => {
    let cancelled = false;
    finished.current.clear();
    liveResults.current.clear();
    if (!taskSource) return;
    taskSource.listActive().then((rows) => {
      if (cancelled) return;
      // 进行中列表也可能是元数据来源（SSE 先于查询时，标题/执行者/任务类型都还没有）。
      setDoneTasks(previous => applyTaskMeta(previous, rows));
      setActiveTasks(rows.filter(row => !finished.current.has(row.id)));
    }).catch(() => { if (!cancelled) showToast('进行中任务加载失败'); });
    taskSource.listDone().then((rows) => {
      if (cancelled) return;
      // 按 taskId 合并：查询补齐 SSE 先到达时缺失的 taskType/标题/执行者，
      // 同时保留 SSE 已写入的最新结果；重复的查询行不会产生第二行。
      setDoneTasks(previous => mergeQueryTasks(previous, rows, liveResults.current));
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
        // 记下 SSE 的终态：之后到达的查询响应不得把结果覆盖回旧状态。
        liveResults.current.set(event.taskId, liveResultOf(event));
        setActiveTasks((previous) => previous.filter((task) => task.id !== event.taskId));
        // 同一 taskId 只保留一行：重复事件覆盖旧行，元数据沿用已知值。
        setDoneTasks((previous) => upsertLiveTask(previous, event, known));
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

  // 已完成的办公交付任务：点开即查询交付状态（查询接口为权威数据源）。
  async function openOfficeDetail(taskId: string) {
    if (!officeSource) return;
    setOfficeDetailId(taskId);
    setOfficeDetail(null);
    setOverlayOpen(true);
    try {
      const view = await officeSource.listForTask(taskId);
      setOfficeDetail(view);
    } catch {
      setOfficeDetail(null);
      showToast('交付状态加载失败');
    }
  }

  function closeOfficeDetail() {
    // 关闭任务详情 = 结束该任务上下文：右栏与重开历史一起清，避免下次跨任务重开。
    invalidateOfficeReader();
    setOfficeDetailId(null);
    setOfficeDetail(null);
    setOverlayOpen(false);
  }

  // 切换任务详情或离开任务页：上下文失效，释放页图、窗口与重开历史。
  useEffect(() => () => { invalidateOfficeReader(); }, [officeDetailId, invalidateOfficeReader]);

  useEffect(() => {
    setOverlayOpen(detailOpen || officeDetailId !== null);
  }, [detailOpen, officeDetailId, setOverlayOpen]);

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
          {!desktop && (
            <Pressable
              testID="tasks:create"
              accessibilityRole="button"
              accessibilityLabel="新建任务"
              onPress={() => showToast('已打开添加定时任务入口')}
              style={[styles.iconButton, cardShadow]}
            >
              <V9GlassSurface mode={resolvedTheme} radius={17} style={StyleSheet.absoluteFill} />
              <V9Icon name="plus" size={20} color={colors.ink} />
            </Pressable>
          )}
        </View>

        {approvals.length > 0 && (
          <View style={styles.section} testID="tasks:approval-section">
            <View style={styles.sectionHead}>
              <Text style={[styles.sectionTitle, { color: colors.mut }]}>待审批</Text>
              <Text style={[styles.count, { color: colors.mut }]}>{approvals.length}</Text>
            </View>
            <View style={[styles.card, cardShadow]} testID="tasks:approval-list">
              <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
              {approvals.map((item, index) => (
                <View
                  key={item.id}
                  testID={`tasks:approval-row:${item.id}`}
                  style={[
                    styles.approvalRow,
                    { borderBottomColor: colors.line },
                    index === approvals.length - 1 && styles.approvalRowLast,
                  ]}
                >
                  <View style={[styles.agentBadge, chipStyle]}><Text style={[styles.agentBadgeText, { color: colors.sec }]}>{item.badge}</Text></View>
                  <View style={styles.taskMain}>
                    <Text style={[styles.taskTitle, { color: colors.ink }]} numberOfLines={2}>{item.title}</Text>
                    <Text style={[styles.taskMeta, { color: colors.mut }]}>{item.meta}</Text>
                  </View>
                  <View style={styles.approvalActions}>
                    <Pressable
                      testID={`tasks:approval-approve:${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`同意 ${item.title}`}
                      disabled={busyId === item.id}
                      onPress={() => decideApproval(item.id, 'approve')}
                      style={[styles.actionButton, { backgroundColor: colors.ink }, busyId === item.id && styles.actionButtonBusy]}
                    >
                      <Text style={[styles.actionButtonText, { color: colors.on }]}>同意</Text>
                    </Pressable>
                    <Pressable
                      testID={`tasks:approval-reject:${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`拒绝 ${item.title}`}
                      disabled={busyId === item.id}
                      onPress={() => decideApproval(item.id, 'reject')}
                      style={[styles.actionButton, { backgroundColor: colors.soft }, busyId === item.id && styles.actionButtonBusy]}
                    >
                      <Text style={[styles.actionButtonText, { color: colors.ink }]}>拒绝</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          </View>
        )}

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: colors.mut }]}>进行中</Text>
            <Text style={[styles.count, { color: colors.mut }]}>{runningList.length}</Text>
          </View>
          {runningList.length === 0 ? (
            <View style={[styles.card, cardShadow, styles.emptyRow]} testID="tasks:running-empty">
              <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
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
                style={[styles.card, cardShadow, styles.taskCard, index > 0 && styles.cardSpaced]}
              >
                <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
                <View style={[styles.agentBadge, chipStyle]}><Text style={[styles.agentBadgeText, { color: colors.sec }]}>{task.badge}</Text></View>
                <View style={styles.taskMain}>
                  <Text style={[styles.taskTitle, { color: colors.ink }]} numberOfLines={2}>{task.title}</Text>
                  <Text style={[styles.taskMeta, { color: colors.mut }]}>{task.agent} · {task.status}</Text>
                </View>
              </Pressable>
            ))
          )}
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: colors.mut }]}>已完成</Text>
            <Text style={[styles.count, { color: colors.mut }]}>{doneList.length}</Text>
          </View>
          {doneList.length === 0 ? (
            <View style={[styles.card, cardShadow, styles.emptyRow]} testID="tasks:completed-empty">
              <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
              <Text style={[styles.emptyText, { color: colors.mut }]}>暂无已完成的任务</Text>
            </View>
          ) : (
            doneList.map((task, index) => (
              <Pressable
                key={task.id}
                testID={index === 0 ? 'tasks:completed-task' : `tasks:completed-task:${task.id}`}
                accessibilityRole={
                  task.taskType === 'office.file.generate' && officeSource
                    ? 'button'
                    : undefined
                }
                accessibilityLabel={
                  task.taskType === 'office.file.generate' && officeSource
                    ? `查看 ${task.title} 的交付文件`
                    : undefined
                }
                disabled={busyId === task.id}
                onPress={
                  task.taskType === 'office.file.generate' && officeSource
                    ? () => openOfficeDetail(task.id)
                    : undefined
                }
                style={[styles.card, cardShadow, styles.taskCard, index > 0 && styles.cardSpaced]}
              >
                <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
                <View style={[styles.agentBadge, chipStyle]}><Text style={[styles.agentBadgeText, { color: colors.sec }]}>{task.badge}</Text></View>
                <View style={styles.taskMain}>
                  <Text style={[styles.taskTitle, { color: colors.ink }]} numberOfLines={2}>{task.title}</Text>
                  <Text style={[styles.taskMeta, { color: colors.mut }]}>{task.agent} · {task.status}</Text>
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
                {task.taskType === 'office.file.generate' && officeSource ? (
                  <View style={[styles.officeHint, chipStyle]}>
                    <Text style={[styles.officeHintText, { color: colors.sec }]}>领取文件</Text>
                    <V9Icon name="chevron" size={12} color={colors.sec} />
                  </View>
                ) : null}
              </Pressable>
            ))
          )}
        </View>

        {!live && (
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: colors.mut }]}>定时任务</Text>
            <View style={styles.spacer} />
          </View>
          <View testID="tasks:scheduled-task" style={[styles.card, cardShadow]}>
            <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
            {schedules.map((item, index) => (
              <View
                key={item.id}
                testID={`tasks:schedule-row:${item.id}`}
                style={[
                  styles.scheduleRow,
                  { borderBottomColor: colors.line },
                  index === schedules.length - 1 && styles.scheduleRowLast,
                ]}
              >
                <Text style={[styles.scheduleTime, { color: colors.mut }]}>{item.time}</Text>
                <Text style={[styles.scheduleName, { color: colors.ink, fontSize: 12 * fontScale }]}>{item.title}</Text>
                <Pressable
                  testID={`tasks:schedule-toggle:${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`切换${item.title}`}
                  accessibilityState={{ checked: item.enabled }}
                  onPress={() => toggleSchedule(item.id)}
                  style={[styles.toggle, { backgroundColor: item.enabled ? colors.ink : colors.soft }]}
                >
                  <View
                    style={[
                      styles.toggleKnob,
                      { backgroundColor: item.enabled ? colors.bg : colors.surface, transform: [{ translateX: item.enabled ? 14 : 0 }] },
                    ]}
                  />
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
      {officeDetailId ? (
        <View testID="tasks:office-detail" accessibilityRole="alert" style={styles.officeSheet}>
          <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
          <Pressable
            testID="tasks:office-detail-scrim"
            accessibilityRole="button"
            accessibilityLabel="关闭交付详情"
            onPress={closeOfficeDetail}
            style={styles.officeScrim}
          />
          <View style={styles.officeSheetBody}>
            <View style={[styles.officeSheetHead, { borderBottomColor: colors.line }]}>
              <Text style={[styles.title, { color: colors.ink }]}>交付文件</Text>
              <Pressable
                testID="tasks:office-detail-close"
                accessibilityRole="button"
                accessibilityLabel="关闭"
                onPress={closeOfficeDetail}
                style={[styles.iconButton, cardShadow]}
              >
                <V9Icon name="close" size={16} color={colors.ink} />
              </Pressable>
            </View>
            <ScrollView style={styles.officeSheetScroll} contentContainerStyle={styles.officeSheetContent}>
              {officeDetail ? (
                <OfficeDeliveryCard
                  delivery={officeDetail}
                  officeSource={officeSource as V9OfficeSource}
                  onToast={showToast}
                />
              ) : (
                <View style={[styles.card, cardShadow, styles.emptyRow]}>
                  <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
                  <Text style={[styles.emptyText, { color: colors.mut }]}>正在读取交付状态…</Text>
                </View>
              )}
            </ScrollView>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: 0,
  },
  officeHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 10,
    height: 24,
  },
  officeHintText: {
    fontSize: 10,
    fontWeight: '600',
  },
  officeSheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    overflow: 'hidden',
    zIndex: 30,
  },
  officeScrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(21,23,21,.2)',
  },
  officeSheetBody: {
    flex: 1,
    minHeight: 0,
    paddingTop: 40,
  },
  officeSheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  officeSheetScroll: {
    flex: 1,
    minHeight: 0,
  },
  officeSheetContent: {
    padding: 20,
    gap: 10,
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
    fontWeight: '600',
    letterSpacing: -0.96,
  },
  spacer: {
    flex: 1,
  },
  iconButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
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
    fontSize: 11,
    fontWeight: '500',
    letterSpacing: 0.88,
  },
  count: {
    fontSize: 10,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  card: {
    borderRadius: 20,
    overflow: 'hidden',
    // 描边与 Android elevation 全部去掉：两者在半透/浅底上都会渗出「灰框」。
    // 卡片靠实心白与壁纸的明度差分层次，iOS/web 只留一层几乎看不见的软影。
    shadowOpacity: 0.04,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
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
  },
  agentBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.22,
  },
  taskMain: {
    flex: 1,
    gap: 5,
  },
  taskTitle: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: -0.07,
    lineHeight: 17.5,
  },
  taskMeta: {
    marginTop: 4,
    fontSize: 10.5,
    lineHeight: 14.7,
    fontVariant: ['tabular-nums'],
  },
  taskResult: {
    marginTop: 6,
    fontSize: 11,
    lineHeight: 17,
  },
  approvalRow: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 13,
    paddingVertical: 12,
    borderBottomWidth: 1,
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
  },
  actionButtonBusy: {
    opacity: 0.5,
  },
  actionButtonText: {
    fontSize: 10,
    fontWeight: '800',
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
  },
  scheduleRowLast: {
    borderBottomWidth: 0,
  },
  scheduleTime: {
    width: 38,
    fontSize: 10,
    fontVariant: ['tabular-nums'],
  },
  scheduleName: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: '500',
  },
  toggle: {
    width: 34,
    height: 20,
    borderRadius: 10,
    padding: 2,
  },
  toggleKnob: {
    width: 16,
    height: 16,
    borderRadius: 8,
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
});
