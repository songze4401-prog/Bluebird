import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import { TaskDetailSheet } from '../components/tasks/TaskDetailSheet';
import {
  V9_COMPLETED_TASK,
  V9_RUNNING_TASK,
  V9_SCHEDULED_TASKS,
  type V9ScheduledTask,
} from '../data/tasks-files-mock';
import { useV9 } from '../V9Provider';

export function TasksScreen() {
  const { colors, fontScale, showToast, setOverlayOpen } = useV9();
  const [schedules, setSchedules] = useState<V9ScheduledTask[]>(V9_SCHEDULED_TASKS);
  const [detailOpen, setDetailOpen] = useState(false);
  const runningTaskRef = useRef<React.ElementRef<typeof Pressable>>(null);

  function closeDetail() {
    setDetailOpen(false);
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

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>进行中</Text>
            <Text style={[styles.count, { color: colors.mut }]}>1</Text>
          </View>
          <Pressable
            ref={runningTaskRef}
            testID="tasks:running-task"
            accessibilityRole="button"
            onPress={() => setDetailOpen(true)}
            style={[styles.card, styles.taskCard]}
          >
            <View style={styles.agentBadge}><Text style={styles.agentBadgeText}>{V9_RUNNING_TASK.badge}</Text></View>
            <View style={styles.taskMain}>
              <Text style={styles.taskTitle}>{V9_RUNNING_TASK.title}</Text>
              <Text style={styles.taskMeta}>{V9_RUNNING_TASK.agent} · {V9_RUNNING_TASK.status}</Text>
            </View>
          </Pressable>
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>已完成</Text>
            <Text style={[styles.count, { color: colors.mut }]}>1</Text>
          </View>
          <View testID="tasks:completed-task" style={[styles.card, styles.taskCard]}>
            <View style={styles.agentBadge}><Text style={styles.agentBadgeText}>{V9_COMPLETED_TASK.badge}</Text></View>
            <View style={styles.taskMain}>
              <Text style={styles.taskTitle}>{V9_COMPLETED_TASK.title}</Text>
              <Text style={styles.taskMeta}>{V9_COMPLETED_TASK.agent} · {V9_COMPLETED_TASK.status}</Text>
            </View>
          </View>
        </View>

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
      </ScrollView>
      {detailOpen && (
        <TaskDetailSheet
          task={V9_RUNNING_TASK}
          onClose={closeDetail}
          onStop={() => {
            closeDetail();
            showToast('任务已停止');
          }}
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
  taskCard: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 13,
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
