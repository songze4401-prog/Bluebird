import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import {
  agentStepLabel,
  formatStepDuration,
  type V9AgentStep,
} from '../../data/agent-steps';
import { useV9 } from '../../V9Provider';

/**
 * Agent 工具步骤时间线：展开态与执行中实时态共用。
 * 每行是「动作 + 结果摘要 + 耗时」，不展示 evidence 等内部细节。
 *
 * 待确认步骤在行尾渲染「确认 / 取消」；两个回调都不传时不渲染按钮
 * （纯展示场景与老数据源零回归）。
 */
export function AgentStepsList({
  steps,
  listTestID,
  stepTestID,
  onConfirmPending,
  onRejectPending,
  pendingBusyId,
}: {
  steps: V9AgentStep[];
  listTestID: string;
  stepTestID: (index: number) => string;
  onConfirmPending?: (id: string) => void;
  onRejectPending?: (id: string) => void;
  pendingBusyId?: string | null;
}) {
  return (
    <View testID={listTestID} style={styles.list}>
      {steps.map((step, index) => (
        <AgentStepRow
          key={step.callId ?? `${step.name}-${index}`}
          step={step}
          index={index}
          testID={stepTestID(index)}
          onConfirmPending={onConfirmPending}
          onRejectPending={onRejectPending}
          pendingBusyId={pendingBusyId}
        />
      ))}
    </View>
  );
}

function AgentStepRow({
  step,
  index,
  testID,
  onConfirmPending,
  onRejectPending,
  pendingBusyId,
}: {
  step: V9AgentStep;
  index: number;
  testID: string;
  onConfirmPending?: (id: string) => void;
  onRejectPending?: (id: string) => void;
  pendingBusyId?: string | null;
}) {
  const { colors } = useV9();
  const running = step.running === true;
  const pending = !running && step.pendingConfirmation !== undefined && !step.resolved;
  const resolved = !running && step.pendingConfirmation !== undefined ? step.resolved : undefined;
  const failed = !running && !pending && !resolved && step.ok !== true;
  const statusColor = running
    ? colors.warn
    : failed
      ? colors.down
      : pending
        ? colors.warn
        : resolved
          ? colors.mut
          : colors.up;
  const duration =
    !running && !pending && typeof step.durationMs === 'number'
      ? formatStepDuration(step.durationMs)
      : '';
  const pendingConfirmation = step.pendingConfirmation;
  const showActions = pending && (!!onConfirmPending || !!onRejectPending);
  const busy = pendingBusyId === pendingConfirmation?.id;
  const summary = (() => {
    if (pending && pendingConfirmation) {
      const meta = [pendingConfirmation.mode, `${pendingConfirmation.bytes} 字节`]
        .filter(Boolean)
        .join('，');
      return `等待确认：${pendingConfirmation.path}${meta ? `（${meta}）` : ''}`;
    }
    if (resolved === 'confirmed') return '已确认执行';
    if (resolved === 'rejected') return '已取消';
    return step.summary;
  })();
  const statusText = running
    ? '执行中'
    : failed
      ? '失败'
      : pending
        ? '等待确认'
        : resolved === 'confirmed'
          ? '已确认执行'
          : resolved === 'rejected'
            ? '已取消'
            : '完成';

  return (
    <View
      testID={testID}
      accessibilityLabel={[`第 ${index + 1} 步`, agentStepLabel(step.name), summary, duration, statusText]
        .filter(Boolean)
        .join('，')}
      style={styles.row}
    >
      <View style={styles.status}>
        {running ? (
          <ActivityIndicator size="small" color={colors.warn} />
        ) : (
          <V9Icon
            name={failed || pending ? 'alert' : 'check'}
            size={12}
            strokeWidth={2.2}
            color={statusColor}
          />
        )}
      </View>
      <View style={styles.body}>
        <View style={styles.head}>
          <Text numberOfLines={1} style={[styles.label, { color: colors.ink }]}>
            {agentStepLabel(step.name)}
          </Text>
          {!!duration && (
            <Text style={[styles.duration, { color: colors.mut }]}>{duration}</Text>
          )}
        </View>
        {!!summary && (
          <Text numberOfLines={2} style={[styles.summary, { color: colors.mut }]}>
            {summary}
          </Text>
        )}
        {showActions && pendingConfirmation && (
          <View style={styles.actions}>
            <Pressable
              testID={`chat:steps-pending-confirm:${pendingConfirmation.id}`}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => onConfirmPending?.(pendingConfirmation.id)}
              hitSlop={6}
            >
              <Text style={[styles.actionText, { color: busy ? colors.mut : colors.ink }]}>确认</Text>
            </Pressable>
            <Pressable
              testID={`chat:steps-pending-reject:${pendingConfirmation.id}`}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => onRejectPending?.(pendingConfirmation.id)}
              hitSlop={6}
            >
              <Text style={[styles.actionText, { color: colors.mut }]}>取消</Text>
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    width: '100%',
    gap: 2,
    marginTop: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    paddingTop: 4,
    paddingBottom: 4,
  },
  status: {
    width: 14,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
    gap: 1,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  label: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
  },
  duration: {
    marginLeft: 'auto',
    fontSize: 10,
    lineHeight: 16,
  },
  summary: {
    fontSize: 11,
    lineHeight: 16,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingTop: 4,
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 18,
  },
});
