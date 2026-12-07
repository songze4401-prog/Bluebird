import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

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
 */
export function AgentStepsList({
  steps,
  listTestID,
  stepTestID,
}: {
  steps: V9AgentStep[];
  listTestID: string;
  stepTestID: (index: number) => string;
}) {
  return (
    <View testID={listTestID} style={styles.list}>
      {steps.map((step, index) => (
        <AgentStepRow
          key={step.callId ?? `${step.name}-${index}`}
          step={step}
          index={index}
          testID={stepTestID(index)}
        />
      ))}
    </View>
  );
}

function AgentStepRow({
  step,
  index,
  testID,
}: {
  step: V9AgentStep;
  index: number;
  testID: string;
}) {
  const { colors } = useV9();
  const running = step.running === true;
  const pending = !running && step.pendingConfirmation !== undefined;
  const failed = !running && !pending && step.ok !== true;
  const statusColor = running ? colors.warn : failed ? colors.down : pending ? colors.warn : colors.up;
  const duration =
    !running && !pending && typeof step.durationMs === 'number'
      ? formatStepDuration(step.durationMs)
      : '';
  const summary =
    step.summary || (pending ? `等待确认：${step.pendingConfirmation?.path ?? ''}` : '');

  return (
    <View
      testID={testID}
      accessibilityLabel={[
        `第 ${index + 1} 步`,
        agentStepLabel(step.name),
        summary,
        duration,
        running ? '执行中' : failed ? '失败' : pending ? '等待确认' : '完成',
      ]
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
});
