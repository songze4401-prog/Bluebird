import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type {
  V9MemorySource,
  V9MemoryWriteView,
  V9ProfileSource,
  V9ProfileView,
} from '../../backend/types';
import type { V9Memory, V9MemoryType } from '../../data/settings-mock';
import { V9_MEMORIES, V9_MEMORY_WRITES } from '../../data/settings-mock';
import { V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';
import { V9SettingsGroup, V9SettingsPageHead } from './V9DesktopSettingsShell';

/**
 * 桌面设置 → 记忆：把原来的「总览 / 管理 / 写入 / 画像」四个 tab
 * 收成一条可读的页面：先看状态，再处理待确认，然后才是生效中的记忆与历史。
 * 数据与治理动作仍走 V9MemorySource，没有数据源时回落演示数据并明确标注。
 */

const TYPE_OPTIONS: { id: 'all' | V9MemoryType; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: '身份', label: '身份' },
  { id: '偏好', label: '偏好' },
  { id: '目标', label: '目标' },
  { id: '关系', label: '关系' },
  { id: '事实', label: '事实' },
  { id: '规则', label: '规则' },
];

const STATUS_NOTE: Record<string, string> = {
  活跃: '生效中，会在相关对话里被自动检索。',
  待确认: '这是从对话里提炼的候选，确认后才会参与检索。',
  冲突待裁决: '与已有记忆冲突，需要你决定保留哪一条。',
  历史版本: '已被新版本取代，不再参与检索。',
  已归档: '已归档，不再参与检索。',
  已过期: '已过期，不再参与检索。',
};

const PENDING_LIMIT = 4;
const HISTORY_LIMIT = 3;
const WRITE_LIMIT = 4;
const FEEDBACK_LIMIT = 3;

function isExpired(memory: V9Memory): boolean {
  return (
    memory.status === '活跃' &&
    Boolean(memory.validTo) &&
    Date.parse(String(memory.validTo)) <= Date.now()
  );
}

function isEffective(memory: V9Memory): boolean {
  return memory.status === '活跃' && !isExpired(memory);
}

function displayStatus(memory: V9Memory): string {
  return isExpired(memory) ? '已过期' : memory.status;
}

function formatMemoryDate(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return `${date.getMonth() + 1}月${date.getDate()}日 ${date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })}`;
}

/** 反馈时间是后端给的展示串或 ISO，两种都能原样显示。 */
function formatTimeLabel(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? formatMemoryDate(value) : value;
}

function newFeedbackId(): string {
  return `fb-desktop-${Date.now()}-${Math.round(Math.random() * 1000)}`;
}

function matchesQuery(memory: V9Memory, query: string): boolean {
  const keyword = query.trim().toLocaleLowerCase();
  if (!keyword) return true;
  return (
    memory.content.toLocaleLowerCase().includes(keyword) ||
    memory.keywords.some((word) => word.toLocaleLowerCase().includes(keyword))
  );
}

export function V9DesktopMemoryPage({
  memorySource,
  profileSource,
}: {
  memorySource?: V9MemorySource;
  profileSource?: V9ProfileSource;
}) {
  const { colors, resolvedTheme, showToast, fontScale } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const live = Boolean(memorySource);

  const [items, setItems] = useState<V9Memory[]>(memorySource ? [] : V9_MEMORIES);
  const [state, setState] = useState<'demo' | 'loading' | 'ready' | 'error'>(
    memorySource ? 'loading' : 'demo'
  );
  const [writes, setWrites] = useState<V9MemoryWriteView[]>(
    memorySource?.listWrites ? [] : [...V9_MEMORY_WRITES]
  );
  const [writesState, setWritesState] = useState<'demo' | 'loading' | 'ready' | 'error'>(
    memorySource ? (memorySource.listWrites ? 'loading' : 'ready') : 'demo'
  );
  const [profileView, setProfileView] = useState<V9ProfileView | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | V9MemoryType>('all');
  const [pendingExpanded, setPendingExpanded] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [writesExpanded, setWritesExpanded] = useState(false);
  const [feedbackExpanded, setFeedbackExpanded] = useState(false);

  const [selected, setSelected] = useState<V9Memory | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState('');
  const [correctionFeedbackId, setCorrectionFeedbackId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showTech, setShowTech] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!memorySource) return undefined;
    let cancelled = false;
    memorySource
      .list()
      .then((liveItems) => {
        if (cancelled) return;
        setItems(liveItems);
        setState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setItems([]);
        setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [memorySource, reloadKey]);

  useEffect(() => {
    if (!memorySource?.listWrites) return undefined;
    let cancelled = false;
    memorySource
      .listWrites()
      .then((rows) => {
        if (cancelled) return;
        setWrites(rows);
        setWritesState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setWrites([]);
        setWritesState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [memorySource, reloadKey]);

  useEffect(() => {
    if (!profileSource) return undefined;
    let cancelled = false;
    profileSource
      .load()
      .then((view) => {
        if (!cancelled) setProfileView(view);
      })
      .catch(() => {
        // 画像只是治理记录的补充，读取失败不影响记忆本体。
      });
    return () => {
      cancelled = true;
    };
  }, [profileSource, reloadKey]);

  const activeItems = items.filter(isEffective);
  const pendingItems = items.filter((memory) => memory.status === '待确认');
  const contestedItems = items.filter((memory) => memory.status === '冲突待裁决');
  const historyItems = items.filter(
    (memory) =>
      memory.status === '历史版本' || memory.status === '已归档' || isExpired(memory)
  );
  const needsAttention = [...pendingItems, ...contestedItems].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  );
  const activeFiltered = activeItems
    .filter((memory) => (type === 'all' || memory.type === type) && matchesQuery(memory, query))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const unresolved = (state === 'loading' || state === 'error') && items.length === 0;
  const dataTag =
    state === 'demo'
      ? '示例数据'
      : state === 'loading'
        ? '读取中'
        : state === 'error'
          ? '读取失败'
          : '真实数据';

  const stats = [
    {
      id: 'active',
      label: '生效中',
      value: unresolved ? '—' : activeItems.length,
      note: '会参与对话',
    },
    {
      id: 'pending',
      label: '待确认',
      value: unresolved ? '—' : pendingItems.length,
      note: '确认后才生效',
    },
    {
      id: 'contested',
      label: '有冲突',
      value: unresolved ? '—' : contestedItems.length,
      note: '需要你选择',
    },
    {
      id: 'history',
      label: '历史与归档',
      value: unresolved ? '—' : historyItems.length,
      note: '不再参与检索',
    },
  ];

  const refresh = () => {
    if (!memorySource) {
      showToast('演示数据不需要刷新');
      return;
    }
    setState('loading');
    if (memorySource.listWrites) setWritesState('loading');
    setReloadKey((value) => value + 1);
  };

  function openDetail(memory: V9Memory) {
    setSelected(memory);
    setCorrection(memory.content);
    setCorrectionFeedbackId(null);
    setCorrecting(false);
    setConfirmDelete(false);
    setShowTech(false);
  }

  function closeDetail() {
    setSelected(null);
    setCorrecting(false);
    setConfirmDelete(false);
    setBusy(false);
  }

  function replaceMemory(id: string, update: (memory: V9Memory) => V9Memory) {
    setItems((previous) => previous.map((memory) => (memory.id === id ? update(memory) : memory)));
    setSelected((previous) => (previous && previous.id === id ? update(previous) : previous));
  }

  async function applyServerAction(
    memory: V9Memory,
    action: 'confirm' | 'reject' | 'archive' | 'delete'
  ): Promise<boolean> {
    if (!memorySource) return true;
    try {
      if (action === 'confirm' && memorySource.confirm) await memorySource.confirm(memory.id);
      else if (action === 'reject' && memorySource.reject) await memorySource.reject(memory.id);
      else if (action === 'archive' && memorySource.archive) await memorySource.archive(memory.id);
      else if (action === 'delete' && memorySource.remove) await memorySource.remove(memory.id);
      return true;
    } catch {
      showToast('操作失败，请重试');
      return false;
    }
  }

  async function confirmMemory(memory: V9Memory) {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await applyServerAction(memory, 'confirm'))) return;
      replaceMemory(memory.id, (item) => ({
        ...item,
        status: '活跃',
        updatedAt: new Date().toISOString(),
      }));
      showToast('已确认，这条记忆会参与之后的对话');
      if (selected?.id === memory.id) closeDetail();
    } finally {
      setBusy(false);
    }
  }

  async function rejectMemory(memory: V9Memory) {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await applyServerAction(memory, 'reject'))) return;
      // 拒绝的候选不应该以「已归档」的形式继续占着记忆列表。
      setItems((previous) => previous.filter((item) => item.id !== memory.id));
      if (selected?.id === memory.id) closeDetail();
      showToast('已拒绝，这条候选不会进入记忆');
    } finally {
      setBusy(false);
    }
  }

  async function archiveMemory(memory: V9Memory) {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await applyServerAction(memory, 'archive'))) return;
      replaceMemory(memory.id, (item) => ({
        ...item,
        status: '已归档',
        updatedAt: new Date().toISOString(),
      }));
      closeDetail();
      showToast('已归档，不再参与记忆检索');
    } finally {
      setBusy(false);
    }
  }

  async function deleteMemory(memory: V9Memory) {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await applyServerAction(memory, 'delete'))) return;
      setItems((previous) => previous.filter((item) => item.id !== memory.id));
      closeDetail();
      showToast('已删除');
    } finally {
      setBusy(false);
    }
  }

  async function saveCorrection() {
    if (!selected || busy) return;
    const target = selected;
    const next = correction.trim();
    if (!next) {
      showToast('纠正内容不能为空');
      return;
    }
    if (next === target.content) {
      showToast('纠正内容与当前记忆相同');
      return;
    }
    setBusy(true);
    try {
      const now = new Date().toISOString();
      let newId = `mem-${Date.now()}`;
      if (memorySource?.correct) {
        try {
          const receipt = await memorySource.correct(
            target.id,
            next,
            correctionFeedbackId ?? undefined
          );
          if (receipt?.id) newId = receipt.id;
        } catch {
          showToast('纠正失败，请重试');
          return;
        }
      }
      setItems((previous) =>
        previous.flatMap((memory) =>
          memory.id === target.id
            ? [
                {
                  ...memory,
                  status: '历史版本' as const,
                  updatedAt: now,
                  supersededBy: newId,
                },
                {
                  ...memory,
                  id: newId,
                  content: next,
                  status: '活跃' as const,
                  createdAt: now,
                  updatedAt: now,
                  validFrom: now,
                  validTo: undefined,
                  supersededBy: undefined,
                },
              ]
            : [memory]
        )
      );
      closeDetail();
      showToast('已纠正，新版本生效，旧版本保留为历史');
    } finally {
      setBusy(false);
    }
  }

  const status = selected ? displayStatus(selected) : '';
  const detailActions = selected ? (
    status === '历史版本' || status === '已归档' || status === '已过期' ? (
      <View style={styles.actionRow}>
        <Pressable
          testID="settings:memory:action-delete"
          accessibilityRole="button"
          disabled={busy}
          onPress={() => setConfirmDelete(true)}
          style={[styles.dangerButton, { borderColor: glass.hairline }]}
        >
          <Text style={[styles.dangerButtonText, { color: colors.down }]}>删除</Text>
        </Pressable>
      </View>
    ) : (
      <View style={styles.actionRow}>
        {status === '待确认' || status === '冲突待裁决' ? (
          <Pressable
            testID="settings:memory:action-confirm"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void confirmMemory(selected)}
            style={[styles.primaryButton, { backgroundColor: colors.ink }]}
          >
            <Text style={[styles.primaryButtonText, { color: colors.on }]}>确认</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="settings:memory:action-correct"
          accessibilityRole="button"
          disabled={busy}
          onPress={() => {
            setCorrecting(true);
            setCorrection(selected.content);
            setCorrectionFeedbackId(newFeedbackId());
          }}
          style={[
            status === '待确认' || status === '冲突待裁决'
              ? styles.secondaryButton
              : styles.primaryButton,
            status === '待确认' || status === '冲突待裁决'
              ? { backgroundColor: colors.soft }
              : { backgroundColor: colors.ink },
          ]}
        >
          <Text
            style={[
              status === '待确认' || status === '冲突待裁决'
                ? styles.secondaryButtonText
                : styles.primaryButtonText,
              status === '待确认' || status === '冲突待裁决'
                ? { color: colors.ink }
                : { color: colors.on },
            ]}
          >
            纠正
          </Text>
        </Pressable>
        {status === '待确认' || status === '冲突待裁决' ? (
          <Pressable
            testID="settings:memory:action-reject"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void rejectMemory(selected)}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.secondaryButtonText, { color: colors.ink }]}>拒绝</Text>
          </Pressable>
        ) : (
          <Pressable
            testID="settings:memory:action-archive"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void archiveMemory(selected)}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.secondaryButtonText, { color: colors.ink }]}>归档</Text>
          </Pressable>
        )}
        <Pressable
          testID="settings:memory:action-delete"
          accessibilityRole="button"
          disabled={busy}
          onPress={() => setConfirmDelete(true)}
          style={styles.dangerLink}
        >
          <Text style={[styles.dangerButtonText, { color: colors.down }]}>删除</Text>
        </Pressable>
      </View>
    )
  ) : null;

  const overlay = selected ? (
    <>
      <Pressable
        testID="settings:memory:detail-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭记忆详情"
        onPress={closeDetail}
        style={styles.scrim}
      />
      <View pointerEvents="box-none" style={styles.dialogLayer}>
        <View
          testID="settings:memory:detail"
          accessibilityRole="alert"
          style={[styles.sheet, { backgroundColor: glass.card, borderColor: glass.hairline }]}
        >
          <View style={[styles.sheetHead, { borderBottomColor: colors.line }]}>
            <Text style={[styles.sheetTitle, { color: colors.ink }]}>记忆详情</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭"
              onPress={closeDetail}
              style={[styles.sheetClose, { backgroundColor: colors.soft }]}
            >
              <V9Icon name="close" size={15} color={colors.ink} />
            </Pressable>
          </View>
          <ScrollView style={styles.sheetBody} showsVerticalScrollIndicator={false}>
            <Text style={[styles.detailContent, { color: colors.ink }]}>{selected.content}</Text>
            <Text style={[styles.detailNote, { color: colors.mut }]}>{STATUS_NOTE[status]}</Text>

            <View style={styles.detailMetaRow}>
              <Text style={[styles.badge, { backgroundColor: colors.soft, color: colors.ink }]}>
                {selected.type}
              </Text>
              <Text
                style={[
                  styles.badge,
                  {
                    backgroundColor:
                      status === '冲突待裁决' ? 'rgba(178,58,47,0.12)' : colors.soft,
                    color: status === '冲突待裁决' ? colors.down : colors.ink,
                  },
                ]}
              >
                {status}
              </Text>
              {selected.confidence > 0 ? (
                <Text style={[styles.badge, { backgroundColor: colors.soft, color: colors.mut }]}>
                  置信度 {Math.round(selected.confidence * 100)}%
                </Text>
              ) : null}
              <Text style={[styles.metaText, { color: colors.mut }]}>
                更新于 {formatMemoryDate(selected.updatedAt)}
              </Text>
            </View>

            {detailActions}

            {confirmDelete ? (
              <View style={[styles.confirmBar, { borderColor: 'rgba(178,58,47,0.22)' }]}>
                <Text style={[styles.confirmText, { color: colors.down }]}>
                  删除后不可恢复，确认删除？
                </Text>
                <Pressable
                  testID="settings:memory:confirm-delete"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void deleteMemory(selected)}
                  style={styles.dangerLink}
                >
                  <Text style={[styles.dangerButtonText, { color: colors.down }]}>确认删除</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setConfirmDelete(false)}
                  style={styles.dangerLink}
                >
                  <Text style={[styles.secondaryButtonText, { color: colors.mut }]}>取消</Text>
                </Pressable>
              </View>
            ) : null}

            {correcting ? (
              <View style={styles.correctionWrap}>
                <TextInput
                  testID="settings:memory:correction"
                  accessibilityLabel="纠正记忆"
                  value={correction}
                  onChangeText={(value) => {
                    setCorrection(value);
                    setCorrectionFeedbackId(newFeedbackId());
                  }}
                  maxLength={100}
                  multiline
                  placeholder="输入纠正后的记忆"
                  placeholderTextColor={colors.mut}
                  style={[
                    styles.correction,
                    { color: colors.ink, backgroundColor: colors.soft, borderColor: glass.hairline },
                  ]}
                />
                <View style={styles.actionRow}>
                  <Pressable
                    testID="settings:memory:save-correction"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void saveCorrection()}
                    style={[styles.primaryButton, { backgroundColor: colors.ink }]}
                  >
                    <Text style={[styles.primaryButtonText, { color: colors.on }]}>保存纠正</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setCorrecting(false);
                      setCorrection(selected.content);
                    }}
                    style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
                  >
                    <Text style={[styles.secondaryButtonText, { color: colors.ink }]}>取消</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {selected.sourceQuote ? (
              <>
                <Text style={[styles.sectionLabel, { color: colors.mut }]}>来自对话</Text>
                <View style={[styles.quoteCard, { backgroundColor: colors.soft }]}>
                  <Text style={[styles.quoteText, { color: colors.ink }]}>
                    “{selected.sourceQuote}”
                  </Text>
                  <Text style={[styles.metaText, { color: colors.mut }]}>
                    {formatMemoryDate(selected.createdAt)}
                    {selected.sourceCount > 0 ? ` · 来源 ${selected.sourceCount} 条` : ''}
                  </Text>
                </View>
              </>
            ) : null}

            {selected.keywords.length > 0 ? (
              <>
                <Text style={[styles.sectionLabel, { color: colors.mut }]}>关键词</Text>
                <View style={styles.keywordRow}>
                  {selected.keywords.map((word) => (
                    <Text
                      key={word}
                      style={[styles.keyword, { backgroundColor: colors.soft, color: colors.sec }]}
                    >
                      {word}
                    </Text>
                  ))}
                </View>
              </>
            ) : null}

            <Pressable
              accessibilityRole="button"
              onPress={() => setShowTech((value) => !value)}
              style={styles.techToggle}
            >
              <Text style={[styles.techToggleText, { color: colors.mut }]}>
                {showTech ? '收起技术信息' : '技术信息（ID / 有效期 / 版本）'}
              </Text>
            </Pressable>
            {showTech ? (
              <View style={[styles.techCard, { borderColor: colors.line }]}>
                {[
                  ['稳定 ID', selected.id || '—'],
                  ['创建', formatMemoryDate(selected.createdAt)],
                  ['更新', formatMemoryDate(selected.updatedAt)],
                  [
                    '有效期',
                    `${formatMemoryDate(selected.validFrom)} → ${
                      selected.validTo ? formatMemoryDate(selected.validTo) : '持续有效'
                    }`,
                  ],
                  ['被新版本取代', selected.supersededBy ?? '—'],
                ].map(([label, value]) => (
                  <View key={label} style={[styles.techRow, { borderTopColor: colors.line }]}>
                    <Text style={[styles.techLabel, { color: colors.mut }]}>{label}</Text>
                    <Text style={[styles.techValue, { color: colors.ink }]} numberOfLines={1}>
                      {value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </>
  ) : null;

  return (
    <View style={styles.root}>
      <ScrollView
        testID="settings:memory:screen"
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <V9SettingsPageHead
          title="记忆"
          subtitle="从对话里记住的内容，会在之后的对话里被自动检索"
        />

        <View style={styles.toolbar}>
          <Text
            testID="settings:memory:source"
            style={[styles.dataChip, { color: colors.mut, backgroundColor: colors.soft }]}
          >
            {dataTag}
          </Text>
          <Pressable
            testID="settings:memory:refresh"
            accessibilityRole="button"
            accessibilityLabel="刷新记忆"
            onPress={refresh}
            style={styles.refreshIcon}
          >
            <V9Icon name="refresh" size={18} color={colors.ink} />
          </Pressable>
        </View>

        <V9SettingsGroup label="概览">
          <View style={styles.statsRow}>
            {stats.map((stat, index) => (
              <View
                key={stat.id}
                testID={`settings:memory:stat:${stat.id}`}
                style={[
                  styles.statTile,
                  index > 0 && { borderLeftWidth: 1, borderLeftColor: colors.line },
                ]}
              >
                <Text style={[styles.statLabel, { color: colors.mut }]}>{stat.label}</Text>
                <Text style={[styles.statValue, { color: colors.ink }]}>{stat.value}</Text>
                <Text style={[styles.statNote, { color: colors.mut }]}>{stat.note}</Text>
              </View>
            ))}
          </View>
        </V9SettingsGroup>

        {state === 'error' ? (
          <V9SettingsGroup label="读取失败">
            <View style={styles.errorCard}>
              <Text style={[styles.errorText, { color: colors.ink }]}>
                记忆加载失败，页面不会用示例事实冒充你的数据。
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={refresh}
                style={[styles.primaryButton, { backgroundColor: colors.ink }]}
              >
                <Text style={[styles.primaryButtonText, { color: colors.on }]}>重试</Text>
              </Pressable>
            </View>
          </V9SettingsGroup>
        ) : null}

        {state === 'ready' && items.length === 0 ? (
          <V9SettingsGroup label="还没有记忆">
            <View style={styles.errorCard}>
              <Text style={[styles.errorText, { color: colors.mut }]}>
                在对话里说「记住……」后，Bluebird 会把可复用的信息收进这里。
              </Text>
            </View>
          </V9SettingsGroup>
        ) : null}

        {needsAttention.length > 0 ? (
          <V9SettingsGroup label={`待你确认 · ${needsAttention.length} 条`}>
            <View style={styles.groupHint}>
              <Text style={[styles.hintText, { color: colors.mut }]}>
                这些是 Bluebird 从对话里提炼的候选。确认后才会参与检索，拒绝后不会再出现。
              </Text>
            </View>
            {(pendingExpanded ? needsAttention : needsAttention.slice(0, PENDING_LIMIT)).map(
              (memory, index) => {
                const conflict = memory.status === '冲突待裁决';
                return (
                  <View
                    key={memory.id}
                    testID={`settings:memory:pending:${memory.id}`}
                    style={[
                      styles.entryRow,
                      index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openDetail(memory)}
                      style={styles.entryMain}
                    >
                      <Text style={[styles.entryText, { color: colors.ink }]} numberOfLines={2}>
                        {memory.content}
                      </Text>
                      <View style={styles.entryMetaRow}>
                        <Text style={[styles.typeBadge, { backgroundColor: colors.soft, color: colors.sec }]}>
                          {memory.type}
                        </Text>
                        {conflict ? (
                          <Text style={[styles.warnText, { color: colors.down }]}>与已有记忆冲突</Text>
                        ) : null}
                        <Text style={[styles.metaText, { color: colors.mut }]}>
                          {formatMemoryDate(memory.updatedAt)}
                        </Text>
                      </View>
                    </Pressable>
                    <View style={styles.rowActions}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void rejectMemory(memory)}
                        style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
                      >
                        <Text style={[styles.secondaryButtonText, { color: colors.ink }]}>拒绝</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void confirmMemory(memory)}
                        style={[styles.primaryButton, { backgroundColor: colors.ink }]}
                      >
                        <Text style={[styles.primaryButtonText, { color: colors.on }]}>确认</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              }
            )}
            {needsAttention.length > PENDING_LIMIT ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setPendingExpanded((value) => !value)}
                style={[styles.expandRow, { borderTopColor: colors.line }]}
              >
                <Text style={[styles.expandText, { color: colors.ink }]}>
                  {pendingExpanded
                    ? '收起'
                    : `展开全部 ${needsAttention.length} 条候选`}
                </Text>
              </Pressable>
            ) : null}
          </V9SettingsGroup>
        ) : null}

        <V9SettingsGroup label={`生效中的记忆 · ${activeItems.length} 条`}>
          <View style={[styles.listHead, { borderBottomColor: colors.line }]}>
            <Text style={[styles.hintText, { color: colors.mut }]}>
              这些内容会在相关对话里被自动检索。
            </Text>
            <View style={[styles.search, { backgroundColor: colors.soft }]}>
              <V9Icon name="search" size={14} color={colors.mut} />
              <TextInput
                testID="settings:memory:search"
                accessibilityLabel="搜索记忆"
                value={query}
                onChangeText={setQuery}
                placeholder="搜索记忆内容或关键词"
                placeholderTextColor={colors.mut}
                style={[styles.searchInput, { color: colors.ink, fontSize: 12 * fontScale }]}
              />
              {query ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清除搜索"
                  onPress={() => setQuery('')}
                  style={styles.searchClear}
                >
                  <V9Icon name="close" size={12} color={colors.mut} />
                </Pressable>
              ) : null}
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {TYPE_OPTIONS.map((option) => {
                const active = type === option.id;
                return (
                  <Pressable
                    key={option.id}
                    testID={`settings:memory:type:${option.id}`}
                    accessibilityRole="button"
                    onPress={() => setType(option.id)}
                    style={[
                      styles.chip,
                      { backgroundColor: active ? colors.ink : colors.soft },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: active ? colors.on : colors.mut },
                        active && styles.chipTextActive,
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {state === 'loading' && items.length === 0 ? (
            <View style={styles.emptyRow}>
              <Text style={[styles.hintText, { color: colors.mut }]}>正在读取记忆…</Text>
            </View>
          ) : activeFiltered.length === 0 ? (
            <View style={styles.emptyRow}>
              <Text style={[styles.hintText, { color: colors.mut }]}>
                {activeItems.length === 0 ? '还没有生效中的记忆' : '没有匹配的记忆'}
              </Text>
              {activeItems.length > 0 && (query || type !== 'all') ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setQuery('');
                    setType('all');
                  }}
                  style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
                >
                  <Text style={[styles.secondaryButtonText, { color: colors.ink }]}>清除筛选</Text>
                </Pressable>
              ) : null}
            </View>
          ) : (
            activeFiltered.map((memory, index) => (
              <Pressable
                key={memory.id}
                testID={`settings:memory:row:${memory.id}`}
                accessibilityRole="button"
                onPress={() => openDetail(memory)}
                style={[
                  styles.entryRow,
                  styles.activeRow,
                  index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                ]}
              >
                <View style={styles.entryMain}>
                  <Text style={[styles.entryText, { color: colors.ink }]} numberOfLines={2}>
                    {memory.content}
                  </Text>
                  <View style={styles.entryMetaRow}>
                    <Text style={[styles.typeBadge, { backgroundColor: colors.soft, color: colors.sec }]}>
                      {memory.type}
                    </Text>
                    <Text style={[styles.metaText, { color: colors.mut }]}>
                      更新于 {formatMemoryDate(memory.updatedAt)}
                    </Text>
                  </View>
                </View>
                <V9Icon name="chevron" size={14} color={colors.mut} />
              </Pressable>
            ))
          )}
        </V9SettingsGroup>

        {historyItems.length > 0 ? (
          <V9SettingsGroup label={`历史与归档 · ${historyItems.length} 条`}>
            <View style={styles.groupHint}>
              <Text style={[styles.hintText, { color: colors.mut }]}>
                旧版本和已归档的内容不会参与检索，仅用于追溯。
              </Text>
            </View>
            {(historyExpanded ? historyItems : historyItems.slice(0, HISTORY_LIMIT)).map(
              (memory, index) => (
                <Pressable
                  key={memory.id}
                  accessibilityRole="button"
                  onPress={() => openDetail(memory)}
                  style={[
                    styles.entryRow,
                    styles.activeRow,
                    index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                  ]}
                >
                  <View style={styles.entryMain}>
                    <Text style={[styles.entryText, { color: colors.mut }]} numberOfLines={2}>
                      {memory.content}
                    </Text>
                    <View style={styles.entryMetaRow}>
                      <Text style={[styles.typeBadge, { backgroundColor: colors.soft, color: colors.mut }]}>
                        {displayStatus(memory)}
                      </Text>
                      <Text style={[styles.metaText, { color: colors.mut }]}>
                        {formatMemoryDate(memory.updatedAt)}
                      </Text>
                    </View>
                  </View>
                  <V9Icon name="chevron" size={14} color={colors.mut} />
                </Pressable>
              )
            )}
            {historyItems.length > HISTORY_LIMIT ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setHistoryExpanded((value) => !value)}
                style={[styles.expandRow, { borderTopColor: colors.line }]}
              >
                <Text style={[styles.expandText, { color: colors.ink }]}>
                  {historyExpanded ? '收起' : `展开全部 ${historyItems.length} 条`}
                </Text>
              </Pressable>
            ) : null}
          </V9SettingsGroup>
        ) : null}

        {writesState === 'demo' || writes.length > 0 || writesState === 'error' ? (
          <V9SettingsGroup
            label={`写入记录 · ${
              writesState === 'demo' ? '示例' : writesState === 'loading' ? '读取中' : `${writes.length} 条`
            }`}
          >
            <View style={styles.groupHint}>
              <Text style={[styles.hintText, { color: colors.mut }]}>
                每次从对话新增、更新或拒绝记忆的结果。
              </Text>
            </View>
            {writesState === 'loading' ? (
              <View style={styles.emptyRow}>
                <Text style={[styles.hintText, { color: colors.mut }]}>正在读取写入记录…</Text>
              </View>
            ) : writesState === 'error' ? (
              <View style={styles.emptyRow}>
                <Text style={[styles.hintText, { color: colors.mut }]}>写入记录读取失败</Text>
              </View>
            ) : (
              (writesExpanded ? writes : writes.slice(0, WRITE_LIMIT)).map((write, index) => (
                <View
                  key={write.id}
                  testID={`settings:memory:write:${write.id}`}
                  style={[
                    styles.writeRow,
                    index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                  ]}
                >
                  <View style={styles.writeHead}>
                    <Text style={[styles.writeTitle, { color: colors.ink }]}>{write.head}</Text>
                    <Text style={[styles.metaText, { color: colors.mut }]}>{write.time}</Text>
                  </View>
                  <Text style={[styles.writeReason, { color: colors.sec }]}>{write.reason}</Text>
                  <Text style={[styles.metaText, { color: colors.mut }]}>{write.small}</Text>
                </View>
              ))
            )}
            {writesState !== 'loading' && writes.length > WRITE_LIMIT ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setWritesExpanded((value) => !value)}
                style={[styles.expandRow, { borderTopColor: colors.line }]}
              >
                <Text style={[styles.expandText, { color: colors.ink }]}>
                  {writesExpanded ? '收起' : `展开全部 ${writes.length} 条`}
                </Text>
              </Pressable>
            ) : null}
          </V9SettingsGroup>
        ) : null}

        {profileView && profileView.feedback.length > 0 ? (
          <V9SettingsGroup label={`治理记录 · ${profileView.feedback.length} 条`}>
            {(feedbackExpanded
              ? profileView.feedback
              : profileView.feedback.slice(0, FEEDBACK_LIMIT)
            ).map((feedback, index) => (
              <View
                key={feedback.id}
                style={[
                  styles.feedbackRow,
                  index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                ]}
              >
                <Text style={[styles.feedbackAction, { color: colors.ink }]}>
                  {feedback.action || '处理'}
                </Text>
                <View style={styles.feedbackMain}>
                  <Text style={[styles.hintText, { color: colors.sec }]}>{feedback.reason || '—'}</Text>
                  <Text style={[styles.metaText, { color: colors.mut }]}>
                    {formatTimeLabel(feedback.time)}
                  </Text>
                </View>
              </View>
            ))}
            {profileView.feedback.length > FEEDBACK_LIMIT ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setFeedbackExpanded((value) => !value)}
                style={[styles.expandRow, { borderTopColor: colors.line }]}
              >
                <Text style={[styles.expandText, { color: colors.ink }]}>
                  {feedbackExpanded ? '收起' : `展开全部 ${profileView.feedback.length} 条`}
                </Text>
              </Pressable>
            ) : null}
          </V9SettingsGroup>
        ) : null}

        <Text style={[styles.footnote, { color: colors.mut }]}>
          {live
            ? state === 'ready'
              ? `数据来自本地记忆库 · 共 ${items.length} 条`
              : '数据来自本地记忆库'
            : '当前为演示数据，接入后端记忆后自动替换。'}
        </Text>
      </ScrollView>
      {overlay}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingBottom: 64,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  dataChip: {
    overflow: 'hidden',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
    fontSize: 10.5,
    fontWeight: '600',
  },
  refreshIcon: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statsRow: {
    flexDirection: 'row',
  },
  statTile: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 16,
    paddingVertical: 15,
  },
  statLabel: {
    fontSize: 11,
    fontWeight: '500',
  },
  statValue: {
    marginTop: 8,
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  statNote: {
    marginTop: 6,
    fontSize: 10.5,
  },
  errorCard: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 12,
    alignItems: 'flex-start',
  },
  errorText: {
    fontSize: 12,
    lineHeight: 18,
  },
  groupHint: {
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 11,
  },
  hintText: {
    fontSize: 11,
    lineHeight: 17,
  },
  listHead: {
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 12,
    gap: 10,
    borderBottomWidth: 1,
  },
  entryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  activeRow: {
    alignItems: 'center',
  },
  entryMain: {
    flex: 1,
    minWidth: 0,
    gap: 7,
  },
  entryText: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500',
  },
  entryMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  typeBadge: {
    overflow: 'hidden',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    fontSize: 9.5,
    fontWeight: '600',
  },
  metaText: {
    fontSize: 10,
  },
  warnText: {
    fontSize: 10,
    fontWeight: '600',
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  primaryButton: {
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 9,
  },
  primaryButtonText: {
    fontSize: 11,
    fontWeight: '700',
  },
  secondaryButton: {
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 9,
  },
  secondaryButtonText: {
    fontSize: 11,
    fontWeight: '700',
  },
  dangerButton: {
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 9,
    borderWidth: 1,
  },
  dangerButtonText: {
    fontSize: 11,
    fontWeight: '700',
  },
  dangerLink: {
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  expandRow: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderTopWidth: 1,
  },
  expandText: {
    fontSize: 11,
    fontWeight: '600',
  },
  emptyRow: {
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  search: {
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 6,
  },
  searchClear: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipRow: {
    flexDirection: 'row',
    gap: 7,
    paddingRight: 4,
  },
  chip: {
    minHeight: 26,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 11,
    borderRadius: 999,
  },
  chipText: {
    fontSize: 10.5,
  },
  chipTextActive: {
    fontWeight: '700',
  },
  writeRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 5,
  },
  writeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  writeTitle: {
    fontSize: 12,
    fontWeight: '600',
  },
  writeReason: {
    fontSize: 11,
  },
  feedbackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  feedbackAction: {
    width: 42,
    fontSize: 11,
    fontWeight: '700',
  },
  feedbackMain: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  footnote: {
    marginTop: 2,
    fontSize: 10.5,
    textAlign: 'center',
  },
  scrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    zIndex: 30,
    backgroundColor: 'rgba(21,23,21,0.36)',
  },
  dialogLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    zIndex: 31,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  sheet: {
    width: '100%',
    maxWidth: 600,
    maxHeight: '100%',
    borderRadius: 18,
    borderWidth: 1,
    paddingHorizontal: 22,
    paddingTop: 16,
    paddingBottom: 20,
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  sheetClose: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 9,
  },
  sheetBody: {
    paddingTop: 14,
    flexShrink: 1,
  },
  detailContent: {
    fontSize: 15,
    lineHeight: 23,
    fontWeight: '600',
  },
  detailNote: {
    marginTop: 8,
    fontSize: 11.5,
    lineHeight: 18,
  },
  detailMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
    marginTop: 12,
  },
  badge: {
    overflow: 'hidden',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
    fontSize: 10,
    fontWeight: '600',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
    marginTop: 14,
  },
  confirmBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderRadius: 10,
    backgroundColor: 'rgba(178,58,47,0.06)',
  },
  confirmText: {
    flex: 1,
    fontSize: 11,
  },
  correctionWrap: {
    marginTop: 12,
  },
  correction: {
    minHeight: 74,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderRadius: 10,
    fontSize: 12.5,
    lineHeight: 19,
  },
  sectionLabel: {
    marginTop: 18,
    marginBottom: 8,
    fontSize: 10,
    fontWeight: '600',
  },
  quoteCard: {
    padding: 13,
    borderRadius: 10,
    gap: 6,
  },
  quoteText: {
    fontSize: 12.5,
    lineHeight: 19,
  },
  keywordRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  keyword: {
    overflow: 'hidden',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
    fontSize: 10,
  },
  techToggle: {
    marginTop: 18,
    paddingVertical: 4,
  },
  techToggleText: {
    fontSize: 10.5,
  },
  techCard: {
    marginTop: 8,
    borderWidth: 1,
    borderRadius: 10,
    overflow: 'hidden',
  },
  techRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderTopWidth: 1,
  },
  techLabel: {
    width: 86,
    fontSize: 10.5,
  },
  techValue: {
    flex: 1,
    minWidth: 0,
    fontSize: 10.5,
  },
});
