import { DiaryPage } from './DiaryPage';
import { isV9DesktopLayout } from '../../desktop/detect';
import { isLive } from '../../../../lib/adapters/live';
import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { memorySharedStyles } from './memorySharedStyles';

import { V9Icon } from '../../assets/icons';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment } from '../../components/settings/SettingsPrimitives';
import { createDarkStyleSheet, useLegacyStyles } from '../../components/settings/legacyStyles';
import {
  V9_MEMORIES,
  V9_MEMORY_MANAGE_ORDER,
  V9_MEMORY_WRITES,
  type V9Memory,
} from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';
import type { V9MemorySource, V9MemoryWriteView, V9ProfileSource, V9ProfileView } from '../../backend/types';

const MEMORY_TABS = [
  { id: 'overview', label: '总览' },
  { id: 'manage', label: '管理' },
  { id: 'writes', label: '写入' },
  { id: 'profile', label: '画像' },
] as const;

const STATUS_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '活跃' },
  { id: 'pending', label: '待确认' },
  { id: 'contested', label: '冲突' },
  { id: 'archived', label: '已归档' },
  { id: 'superseded', label: '历史版本' },
] as const;

const TYPE_FILTERS = [
  { id: 'all', label: '全部类型' },
  { id: 'identity', label: '身份' },
  { id: 'relationship', label: '关系' },
  { id: 'goal', label: '目标' },
  { id: 'preference', label: '偏好' },
  { id: 'fact', label: '事实' },
] as const;

const MEMORY_TYPE_ORDER = ['规则', '身份', '关系', '目标', '偏好', '事实'] as const;
const MEMORY_EXPIRED = Date.now() >= Date.parse('2026-11-30T00:00:00.000Z');

const MEMORY_FEEDBACK = [
  { id: 'fb-pref-1', action: '确认', reason: '用户确认', time: '11月27日 22:32' },
  { id: 'fb-archive-1', action: '删除', reason: '用户删除', time: '11月24日 16:00' },
  { id: 'fb-pref-2', action: '确认', reason: '用户确认', time: '11月13日 02:40' },
] as const;

type MemoryConfirmAction = 'reject' | 'archive' | 'delete';

const MEMORY_CONFIRM_COPY: Record<MemoryConfirmAction, { title: string; body: string; confirm: string }> = {
  reject: { title: '拒绝这条候选？', body: '拒绝后这条候选不会进入记忆中心。', confirm: '拒绝' },
  archive: { title: '归档这条记忆？', body: '归档后不参与检索，可在“已归档”中查看。', confirm: '归档' },
  delete: { title: '删除这条记忆？', body: '删除不可恢复；服务端也不会保留这条记忆的完整删除事件。', confirm: '删除' },
};

/**
 * 数据源状态：未注入（demo）与真实加载的加载中/成功/失败必须分开，
 * 加载失败时不能继续展示 V9_MEMORIES——那会把示例事实伪装成用户数据。
 */
type MemoryViewState = 'demo' | 'loading' | 'ready' | 'error';

function memoryDisplayStatus(memory: V9Memory, expired: boolean) {
  if (memory.id === 'mem-expired-1' && expired) return '已过期';
  return memory.status;
}

function memoryIsEffective(memory: V9Memory, expired: boolean) {
  return memory.status === '活跃' && !(memory.id === 'mem-expired-1' && expired);
}

// 纠正幂等键：一次纠正流程复用一个 feedbackId，服务端重试不会生成两条新版本。
let feedbackSeq = 0;
function newFeedbackId() {
  feedbackSeq += 1;
  return `fb-ui-${Date.now()}-${feedbackSeq}`;
}

function formatMemoryDate(value: string) {
  const date = new Date(value);
  return `${date.getMonth() + 1}月${date.getDate()}日 ${date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })}`;
}

export function MemoryPage({ onBack, memorySource, profileSource }: { onBack: () => void; memorySource?: V9MemorySource; profileSource?: V9ProfileSource }) {
  const styles = useStyles();
  const { colors, showToast } = useV9();
  const [tab, setTab] = useState<(typeof MEMORY_TABS)[number]['id']>('overview');
  const [diary, setDiary] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<string>('all');
  const [type, setType] = useState<string>('all');
  const [items, setItems] = useState<V9Memory[]>(memorySource ? [] : V9_MEMORIES);
  const [memoryState, setMemoryState] = useState<MemoryViewState>(memorySource ? 'loading' : 'demo');
  const [writes, setWrites] = useState<V9MemoryWriteView[]>([]);
  const [writesState, setWritesState] = useState<MemoryViewState>(
    memorySource ? (memorySource.listWrites ? 'loading' : 'ready') : 'demo'
  );
  const [reloadToken, setReloadToken] = useState(0);
  const [profileView, setProfileView] = useState<V9ProfileView | null>(null);
  const [selected, setSelected] = useState<V9Memory | null>(null);
  const [confirmAction, setConfirmAction] = useState<MemoryConfirmAction | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState('');
  const [correctionFeedbackId, setCorrectionFeedbackId] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const expired = MEMORY_EXPIRED;

  // 注入真实数据源时异步加载；失败进入 error，绝不回退到示例数据。
  // loading 初值由 useState 给出（重试时在 retryLoad 里恢复），effect 内只做异步回调。
  useEffect(() => {
    if (!memorySource) return;
    let cancelled = false;
    memorySource.list().then((live) => {
      if (cancelled) return;
      setItems(live);
      setMemoryState('ready');
    }).catch(() => {
      if (cancelled) return;
      setItems([]);
      setMemoryState('error');
    });
    return () => { cancelled = true; };
  }, [memorySource, reloadToken]);

  // 写入台账：真实模式读取 /memory/write-attempts；未注入时保留冻结样例。
  useEffect(() => {
    if (!memorySource || !memorySource.listWrites) return;
    let cancelled = false;
    memorySource.listWrites().then((rows) => {
      if (cancelled) return;
      setWrites(rows);
      setWritesState('ready');
    }).catch(() => {
      if (cancelled) return;
      setWrites([]);
      setWritesState('error');
    });
    return () => { cancelled = true; };
  }, [memorySource, reloadToken]);

  // 画像 tab：注入时加载服务端派生画像；失败时保留本地从记忆派生的分组。
  useEffect(() => {
    if (!profileSource) return;
    let cancelled = false;
    profileSource.load().then((view) => {
      if (!cancelled) setProfileView(view);
    }).catch(() => {
      // 静默回退本地派生。
    });
    return () => { cancelled = true; };
  }, [profileSource]);

  const effectiveItems = items.filter((memory) => memoryIsEffective(memory, expired));
  const pendingItems = items.filter((memory) => memory.status === '待确认');
  const activeCount = effectiveItems.length;
  const summary = effectiveItems
    .slice()
    .sort((a, b) => MEMORY_TYPE_ORDER.indexOf(a.type) - MEMORY_TYPE_ORDER.indexOf(b.type))
    .slice(0, 6)
    .map((memory) => memory.content.trim().replace(/[。，,.\s]+$/, ''))
    .join('，');

  const filtered = useMemo(() => {
    const order = new Map<string, number>(V9_MEMORY_MANAGE_ORDER.map((id, index) => [id, index]));
    return items
      .filter((memory) => {
        const displayStatus = memoryDisplayStatus(memory, expired);
        const matchesQuery = memory.content.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
        const matchesStatus = status === 'all'
          || (status === 'active' && memoryIsEffective(memory, expired))
          || (status === 'pending' && memory.status === '待确认')
          || (status === 'contested' && memory.status === '冲突待裁决')
          || (status === 'archived' && displayStatus === '已归档')
          || (status === 'superseded' && memory.status === '历史版本');
        const matchesType = type === 'all' || memory.type === TYPE_FILTERS.find((item) => item.id === type)?.label;
        return matchesQuery && matchesStatus && matchesType;
      })
      .sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  }, [expired, items, query, status, type]);

  const profileGroups = MEMORY_TYPE_ORDER.map((typeLabel) => ({
    type: typeLabel,
    items: items.filter((memory) =>
      memory.type === typeLabel &&
      ['活跃', '待确认', '冲突待裁决'].includes(memory.status) &&
      !(memory.id === 'mem-expired-1' && expired)
    ),
  })).filter((group) => group.items.length > 0);

  const historyItems = items.filter((memory) =>
    memory.status === '历史版本' ||
    memory.status === '已归档' ||
    (memory.id === 'mem-expired-1' && expired)
  );

  function openDetail(memory: V9Memory) {
    setSelected(memory);
    setCorrecting(false);
    setCorrection(memory.content);
    setCorrectionFeedbackId(null);
  }

  // 所有「纠正」入口统一进入编辑器；correct 不是确认动作，不能走确认弹层。
  function startCorrection(memory: V9Memory) {
    setSelected(memory);
    setCorrecting(true);
    setCorrection(memory.content);
    setCorrectionFeedbackId(newFeedbackId());
  }

  function retryLoad() {
    if (!memorySource) return;
    setMemoryState('loading');
    if (memorySource.listWrites) setWritesState('loading');
    setReloadToken((value) => value + 1);
  }

  function updateMemory(id: string, update: (memory: V9Memory) => V9Memory) {
    setItems((previous) => previous.map((memory) => memory.id === id ? update(memory) : memory));
  }

  // 画像 tab 渲染的是 /profile 派生视图，不是 items；治理动作成功后必须同步，
  // 否则服务端已经删除/归档，页面仍保留旧行，看起来像操作没生效。
  function removeFromProfileView(id: string, wasActive: boolean) {
    setProfileView((previous) => {
      if (!previous) return previous;
      const groups = previous.groups
        .map((group) => ({
          ...group,
          items: group.items.filter((memory) => memory.id !== id),
        }))
        .filter((group) => group.items.length > 0);
      return {
        ...previous,
        groups,
        activeCount: Math.max(0, previous.activeCount - (wasActive ? 1 : 0)),
      };
    });
  }

  async function refreshProfileView() {
    if (!profileSource) return;
    try {
      setProfileView(await profileSource.load());
    } catch {
      // 刷新失败保留本地乐观更新，不打扰用户。
    }
  }

  // 注入真实数据源时先落服务端；未注入时保持冻结 mock 的本地行为。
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

  async function resolveActionFor(memory: V9Memory, action: 'confirm') {
    if (!(await applyServerAction(memory, action))) return;
    updateMemory(memory.id, (item) => ({ ...item, status: '活跃', updatedAt: new Date().toISOString() }));
    void refreshProfileView();
    showToast('已确认，这条记忆现在参与检索');
  }

  async function resolveAction(action: 'confirm' | 'correct' | MemoryConfirmAction) {
    if (!selected) return;
    if (action === 'correct') {
      startCorrection(selected);
      return;
    }
    if (action === 'confirm') {
      if (!(await applyServerAction(selected, 'confirm'))) return;
      updateMemory(selected.id, (memory) => ({ ...memory, status: '活跃', updatedAt: new Date().toISOString() }));
      void refreshProfileView();
      setSelected(null);
      showToast('已确认，这条记忆现在参与检索');
      return;
    }
    setConfirmAction(action);
  }

  async function confirmResolve() {
    if (!selected || !confirmAction) return;
    const action = confirmAction;
    if (!(await applyServerAction(selected, action))) {
      setConfirmAction(null);
      return;
    }
    if (action === 'delete') {
      setItems((previous) => previous.filter((memory) => memory.id !== selected.id));
      removeFromProfileView(selected.id, memoryIsEffective(selected, expired));
      void refreshProfileView();
    } else {
      updateMemory(selected.id, (memory) => ({ ...memory, status: '已归档', updatedAt: new Date().toISOString() }));
      void refreshProfileView();
    }
    const messages: Record<string, string> = {
      reject: '已拒绝，这条候选不会进入记忆中心',
      archive: '已归档，不再参与记忆检索',
      delete: '已删除',
    };
    showToast(messages[action]);
    setConfirmAction(null);
    setSelected(null);
  }

  async function saveCorrection() {
    if (!selected) return;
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
    const now = new Date().toISOString();

    // 真实模式必须先拿到服务端回执：失败就保持旧值，不显示“已生效”。
    let newId = `mem-${Date.now()}`;
    if (memorySource?.correct) {
      try {
        const receipt = await memorySource.correct(target.id, next, correctionFeedbackId ?? undefined);
        if (receipt?.id) newId = receipt.id;
      } catch {
        showToast('纠正失败，请重试');
        return;
      }
    }

    setItems((previous) => previous.flatMap((memory) => memory.id === target.id
      ? [
          { ...memory, status: '历史版本' as const, updatedAt: now, supersededBy: newId },
          { ...memory, id: newId, content: next, status: '活跃' as const, createdAt: now, updatedAt: now, validFrom: now, validTo: undefined, supersededBy: undefined },
        ]
      : [memory]));
    setSelected(null);
    setCorrecting(false);
    setCorrectionFeedbackId(null);
    void refreshProfileView();
    showToast('已纠正，新版本生效，旧版本保留为历史');
  }

  const selectedStatus = selected ? memoryDisplayStatus(selected, expired) : '';
  // 数据来源标签只反映真实加载状态；错误态绝不写成“真实数据”。
  const sourceLabel = memoryState === 'demo' ? '示例数据'
    : memoryState === 'loading' ? '加载中'
    : memoryState === 'error' ? '加载失败'
    : '真实数据';
  const heroCount = memoryState === 'demo' ? 9 : memoryState === 'ready' ? items.length : '—';

  const memoryOverlay = (
    <>
      {selected && !confirmAction && (
        <>
          <Pressable testID="settings:memory:detail-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setSelected(null)} style={styles.scrim} />
          <View testID="settings:memory:detail" accessibilityRole="alert" style={styles.sheet}>
            <View style={styles.grab} />
            <View style={styles.sheetHead}><Text style={styles.sheetTitle}>记忆详情</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setSelected(null)} style={styles.close}><V9Icon name="close" size={16} color={colors.ink} /></Pressable></View>
            <ScrollView style={styles.sheetBody}>
              <Text style={styles.detailContent}>{selected.content}</Text>
              <View style={styles.badges}><Text style={styles.badge}>{selected.type}</Text><Text style={styles.badge}>{selectedStatus}</Text><Text style={styles.badge}>置信度 {Math.round(selected.confidence * 100)}%</Text></View>
              <Text style={styles.statusNotice}>{selectedStatus === '活跃' ? '活跃记忆，会参与相关对话的检索。' : selectedStatus === '待确认' ? '待确认候选，尚未进入检索。' : selectedStatus === '冲突待裁决' ? '冲突待裁决，暂不参与检索；请确认一方或删除。' : selectedStatus === '历史版本' ? '历史版本，已被新版本取代。' : selectedStatus === '已过期' ? '已过期，不参与检索。' : '已归档，不参与记忆检索。'}</Text>
              {(selected.status === '待确认' || selected.status === '冲突待裁决') && <Text style={styles.memoryMeta}>{selected.status === '待确认' ? '待确认原因：置信度不足' : '冲突原因：存在冲突'}</Text>}
              <Text style={styles.settingLabel}>关键词</Text>
              <Text style={styles.keywords}>{selected.keywords.join(' · ')}</Text>
              <Text style={styles.settingLabel}>基本信息</Text>
              <SettingsCard testID="settings:memory:detail-rows" style={styles.detailRows}>
                <SettingsRow label="创建" value={formatMemoryDate(selected.createdAt)} />
                <SettingsRow label="更新" value={formatMemoryDate(selected.updatedAt)} />
                <SettingsRow label="有效期" value={`${formatMemoryDate(selected.validFrom)} → ${selected.validTo ? formatMemoryDate(selected.validTo) : '持续有效'}`} />
                <SettingsRow label="被新版本取代" value={selected.supersededBy ?? '—'} />
                <SettingsRow label="稳定 ID" value={selected.id} />
              </SettingsCard>
              <Text style={styles.settingLabel}>来源 {selected.sourceCount} 条</Text>
              <View testID="settings:memory:source-card" style={styles.sourceCard}><Text style={styles.sourceQuote}>“{selected.sourceQuote}”</Text><Text style={styles.memoryMeta}>user · {formatMemoryDate(selected.createdAt)} · {selected.sourceSessionId.slice(0, 8)}</Text></View>
              {selected.status !== '历史版本' && selected.status !== '已归档' && <><Text style={styles.settingLabel}>画像治理</Text><View style={styles.detailActions}><Pressable testID="settings:memory:action-confirm" accessibilityRole="button" onPress={() => resolveAction('confirm')} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>确认</Text></Pressable><Pressable testID="settings:memory:action-reject" accessibilityRole="button" onPress={() => resolveAction('reject')} style={styles.smallButton}><Text style={styles.smallButtonText}>拒绝</Text></Pressable><Pressable testID="settings:memory:action-correct" accessibilityRole="button" onPress={() => resolveAction('correct')} style={styles.smallButton}><Text style={styles.smallButtonText}>纠正</Text></Pressable><Pressable testID="settings:memory:action-archive" accessibilityRole="button" onPress={() => resolveAction('archive')} style={styles.smallButton}><Text style={styles.smallButtonText}>归档</Text></Pressable><Pressable testID="settings:memory:action-delete" accessibilityRole="button" onPress={() => resolveAction('delete')} style={styles.smallButton}><Text style={styles.deleteText}>删除</Text></Pressable></View></>}
              {correcting && <View style={styles.correctionWrap}><TextInput testID="settings:memory:correction" accessibilityLabel="纠正记忆" value={correction} onChangeText={(value) => { setCorrection(value); setCorrectionFeedbackId(newFeedbackId()); }} maxLength={100} placeholder="输入纠正后的记忆" placeholderTextColor={colors.mut} style={[styles.correction, { color: colors.ink }]} /><View style={styles.inlineActions}><Pressable testID="settings:memory:save-correction" accessibilityRole="button" onPress={saveCorrection} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>保存纠正</Text></Pressable><Pressable accessibilityRole="button" onPress={() => { setCorrecting(false); setCorrection(selected.content); }} style={styles.smallButton}><Text style={styles.smallButtonText}>取消</Text></Pressable></View></View>}
              <Text style={styles.settingLabel}>生命周期</Text><Text style={styles.cardText}>创建于 {formatMemoryDate(selected.createdAt)}，更新于 {formatMemoryDate(selected.updatedAt)}。</Text>
            </ScrollView>
          </View>
        </>
      )}
      {confirmAction && selected && (
        <>
          <Pressable testID="settings:memory:confirm-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setConfirmAction(null)} style={styles.scrim} />
          <View testID="settings:memory:confirm" accessibilityRole="alert" style={styles.sheet}>
            <View style={styles.grab} />
            <View style={styles.sheetHead}><Text style={styles.sheetTitle}>确认操作</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setConfirmAction(null)} style={styles.close}><V9Icon name="close" size={16} color={colors.ink} /></Pressable></View>
            <View style={styles.sheetBody}><Text style={styles.detailContent}>{MEMORY_CONFIRM_COPY[confirmAction].title}</Text><Text style={styles.cardText}>{MEMORY_CONFIRM_COPY[confirmAction].body}</Text><View style={styles.inlineActions}><Pressable testID="settings:memory:confirm-yes" accessibilityRole="button" onPress={confirmResolve} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>{MEMORY_CONFIRM_COPY[confirmAction].confirm}</Text></Pressable><Pressable accessibilityRole="button" onPress={() => setConfirmAction(null)} style={styles.smallButton}><Text style={styles.smallButtonText}>取消</Text></Pressable></View></View>
          </View>
        </>
      )}
    </>
  );

  return (
    diary && !isV9DesktopLayout() ? <DiaryPage onBack={() => setDiary(false)} /> :
    <SettingsPage testID="settings:memory:screen" title="记忆" subtitle="长期记忆、画像与写入记录" onBack={onBack} overlay={memoryOverlay}>
      <SettingsSegment testID="settings:memory:tabs" options={MEMORY_TABS} value={tab} onChange={setTab} />
      {tab === 'overview' && (
        <View style={styles.tabBody}>
          <SettingsCard testID="settings:memory:overview-stats" style={styles.heroCard}>
            <View style={styles.heroTop}><Text style={[styles.heroLabel, { color: colors.ink }]}>记忆总量</Text><Text style={[styles.sample, { color: colors.ink }]}>{sourceLabel}</Text></View>
            <Text style={[styles.heroNumber, { color: colors.ink }]}>{heroCount}<Text style={styles.heroUnit}>条长期记忆</Text></Text>
            <View style={styles.statsGrid}>
              {[['活跃', activeCount], ['待确认', pendingItems.length], ['冲突', items.filter((memory) => memory.status === '冲突待裁决').length], ['已归档', items.filter((memory) => memory.status === '已归档').length]].map(([label, value]) => <View key={String(label)} style={styles.stat}><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{value}</Text></View>)}
            </View>
          </SettingsCard>
          {!isV9DesktopLayout() && isLive() && <SettingsCard><SettingsRow testID="settings:memory:diary" label="每日日记" value="按日期查看" onPress={() => setDiary(true)} /></SettingsCard>}
          {memoryState === 'loading' && <SettingsCard testID="settings:memory:loading" style={styles.memoryList}><Text style={styles.empty}>正在加载记忆…</Text></SettingsCard>}
          {memoryState === 'error' && <SettingsCard testID="settings:memory:load-error" style={styles.memoryList}>
            <Text style={styles.empty}>记忆加载失败，页面不会显示示例事实。</Text>
            <Pressable accessibilityRole="button" onPress={retryLoad} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>重试</Text></Pressable>
          </SettingsCard>}
          {memoryState === 'ready' && items.length === 0 && <SettingsCard testID="settings:memory:empty" style={styles.memoryList}><Text style={styles.empty}>还没有长期记忆</Text></SettingsCard>}
          {!!summary && <View style={styles.summarySection}>
            <View style={styles.sectionHead}><V9Icon name="memory" size={17} color={colors.ink} /><Text style={styles.sectionTitle}>当前记忆摘要</Text><Text style={styles.summaryCount}>{activeCount} 条有效</Text></View>
            <SettingsCard testID="settings:memory:summary" style={styles.summaryCard}><Text style={styles.summarySectionTitle}>协作方式与项目偏好</Text><Text style={styles.cardText}>{summary}。</Text></SettingsCard>
          </View>}
          {(memoryState === 'ready' || memoryState === 'demo') && <>
          <View style={styles.sectionHead}><Text style={styles.sectionTitle}>待确认</Text><Text style={styles.summaryCount}>{pendingItems.length} 条</Text><Pressable accessibilityRole="button" onPress={() => { setStatus('pending'); setTab('manage'); }} style={styles.textButton}><Text style={styles.textButtonText}>查看全部</Text></Pressable></View>
          <SettingsCard testID="settings:memory:pending" style={styles.memoryList}>
            {pendingItems.slice(0, 2).map((memory) => <View key={memory.id} style={styles.memoryRow}>
              <Pressable accessibilityRole="button" onPress={() => openDetail(memory)} style={styles.entryTop}>
                <Text style={styles.memoryContent}>{memory.content}</Text>
                <Text style={styles.chevron}>›</Text>
              </Pressable>
              <View style={styles.badges}>
                <Text style={styles.badge}>{memory.type}</Text>
                <Text style={styles.badge}>{memoryDisplayStatus(memory, expired)}</Text>
                <Text style={styles.badge}>置信度 {Math.round(memory.confidence * 100)}%</Text>
              </View>
              <Text style={styles.keywords}>{memory.keywords.join(' · ')}</Text>
              <Text style={styles.memoryMeta}>{formatMemoryDate(memory.updatedAt)} · 来源 {memory.sourceCount} 条</Text>
              <View style={styles.inlineActions}>
                <Pressable accessibilityRole="button" onPress={() => { updateMemory(memory.id, (item) => ({ ...item, status: '已归档', updatedAt: new Date().toISOString() })); showToast('已拒绝，这条候选不会进入记忆中心'); }} style={styles.smallButton}><Text style={styles.smallButtonText}>拒绝</Text></Pressable>
                <Pressable accessibilityRole="button" onPress={() => { updateMemory(memory.id, (item) => ({ ...item, status: '活跃', updatedAt: new Date().toISOString() })); showToast('已确认，这条记忆现在参与检索'); }} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>确认</Text></Pressable>
              </View>
            </View>)}
            {pendingItems.length === 0 && <Text style={styles.empty}>没有待确认记忆</Text>}
          </SettingsCard>
          </>}
        </View>
      )}
      {tab === 'manage' && (
        <View style={styles.manageBody}>
          <View style={styles.search}><V9Icon name="system" size={16} color={colors.ink} /><TextInput testID="settings:memory:search" accessibilityLabel="搜索记忆内容" value={query} onChangeText={setQuery} placeholder="搜索记忆内容" placeholderTextColor={colors.mut} style={[styles.searchInput, { color: colors.ink }]} />{query ? <Pressable accessibilityRole="button" accessibilityLabel="清除搜索" onPress={() => setQuery('')} style={styles.clearSearch}><Text style={styles.clearSearchText}>×</Text></Pressable> : null}</View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll} contentContainerStyle={styles.filterRow}>
            {STATUS_FILTERS.map((item) => {
            const active = status === item.id;
            return <Pressable key={item.id} testID={`settings:memory:status-filter:${item.id}`} accessibilityRole="button" onPress={() => setStatus(item.id)} style={[styles.filter, active && styles.filterActive]}><Text style={[styles.filterText, active && styles.filterTextActive]}>{item.label}</Text></Pressable>;
          })}
          </ScrollView>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll} contentContainerStyle={styles.filterRow}>
            {TYPE_FILTERS.map((item) => {
            const active = type === item.id;
            return <Pressable key={item.id} testID={`settings:memory:type-filter:${item.id}`} accessibilityRole="button" onPress={() => setType(item.id)} style={[styles.filter, active && styles.filterActive]}><Text style={[styles.filterText, active && styles.filterTextActive]}>{item.label}</Text></Pressable>;
          })}
          </ScrollView>
          <View style={[styles.sectionHead, styles.manageSectionHead]}><Text style={styles.sectionTitle}>记忆列表</Text><Text style={styles.summaryCount}>{filtered.length} 条</Text></View>
          <SettingsCard testID="settings:memory:list" style={styles.memoryList}>
            {filtered.map((memory) => (
              <Pressable key={memory.id} testID={`settings:memory:row:${memory.id}`} accessibilityRole="button" onPress={() => openDetail(memory)} style={styles.memoryRow}>
                <View style={styles.memoryTop}><Text style={styles.memoryContent}>{memory.content}</Text><Text style={styles.chevron}>›</Text></View>
                <View style={styles.badges}><Text style={styles.badge}>{memory.type}</Text><Text style={styles.badge}>{memoryDisplayStatus(memory, expired)}</Text><Text style={styles.badge}>置信度 {Math.round(memory.confidence * 100)}%</Text></View>
                <Text style={styles.keywords}>{memory.keywords.join(' · ')}</Text>
                <Text style={styles.memoryMeta}>{formatMemoryDate(memory.updatedAt)} · 来源 {memory.sourceCount} 条</Text>
              </Pressable>
            ))}
            {filtered.length === 0 && <View testID="settings:memory:empty" style={styles.emptyState}>
              <Text style={styles.empty}>{memoryState === 'loading' ? '正在加载记忆…' : memoryState === 'error' ? '记忆加载失败' : items.length === 0 ? '还没有长期记忆' : '没有匹配的记忆'}</Text>
              {memoryState === 'error' && <Pressable accessibilityRole="button" onPress={retryLoad} style={styles.smallButton}><Text style={styles.smallButtonText}>重试</Text></Pressable>}
              {memoryState !== 'error' && items.length > 0 && <Pressable accessibilityRole="button" onPress={() => { setQuery(''); setStatus('all'); setType('all'); }} style={styles.smallButton}><Text style={styles.smallButtonText}>清除筛选</Text></Pressable>}
            </View>}
          </SettingsCard>
        </View>
      )}
      {tab === 'writes' && (
        <View style={styles.tabBody}>
          <View style={styles.sectionHead}><Text style={styles.sectionTitle}>写入台账</Text><Text style={styles.summaryCount}>{writesState === 'demo' ? '示例数据' : writesState === 'ready' ? `${writes.length} 条` : writesState === 'loading' ? '加载中' : '加载失败'}</Text></View>
          <SettingsCard testID="settings:memory:writes" style={styles.memoryList}>
            {writesState === 'demo' && V9_MEMORY_WRITES.map((write) => <View key={write.id} testID={`settings:memory:write:${write.id}`} style={styles.memoryRow}><View style={styles.writeHead}><Text style={styles.writeHeadText}>{write.head}</Text><Text style={styles.memoryMeta}>{write.time}</Text></View><Text style={styles.writeReason}>{write.reason}</Text><Text style={styles.writeSmall}>{write.small}</Text></View>)}
            {writesState === 'ready' && writes.map((write) => <View key={write.id} testID={`settings:memory:write:${write.id}`} style={styles.memoryRow}><View style={styles.writeHead}><Text style={styles.writeHeadText}>{write.head}</Text><Text style={styles.memoryMeta}>{write.time}</Text></View><Text style={styles.writeReason}>{write.reason}</Text><Text style={styles.writeSmall}>{write.small}</Text></View>)}
            {writesState === 'loading' && <Text style={styles.empty}>正在加载写入记录…</Text>}
            {writesState === 'error' && <View style={styles.emptyState}><Text style={styles.empty}>写入记录加载失败</Text><Pressable accessibilityRole="button" onPress={retryLoad} style={styles.smallButton}><Text style={styles.smallButtonText}>重试</Text></Pressable></View>}
            {writesState === 'ready' && writes.length === 0 && <Text style={styles.empty}>{memorySource?.listWrites ? '暂无写入记录' : '数据源未提供写入记录'}</Text>}
          </SettingsCard>
        </View>
      )}
      {tab === 'profile' && (
        <View style={styles.tabBody}>
          <SettingsCard testID="settings:memory:profile-hero" style={styles.profileHero}>
            <View style={styles.heroTop}><Text style={styles.profileHeroTitle}>可追溯画像</Text><Text style={styles.sample}>从记忆生成</Text></View>
            <Text style={styles.profileHeroNumber}>{profileView?.activeCount ?? activeCount}<Text style={styles.profileHeroUnit}>条当前事实</Text></Text>
          </SettingsCard>
          <View style={styles.profileToolbar}>
            <Pressable testID="settings:memory:history-toggle" accessibilityRole="button" onPress={() => setHistory((value) => !value)} style={[styles.chip, history && styles.chipActive]}><Text style={[styles.chipText, history && styles.chipTextActive]}>{history ? '隐藏历史版本' : '显示历史版本'}</Text></Pressable>
            <Pressable testID="settings:memory:refresh" accessibilityRole="button" onPress={() => {
              if (profileSource) {
                profileSource.load().then((view) => {
                  setProfileView(view);
                  showToast('画像已从记忆重新派生');
                }).catch(() => showToast('刷新失败'));
              } else {
                showToast('画像已从记忆重新派生');
              }
            }} style={styles.chip}><Text style={styles.chipText}>刷新画像</Text></Pressable>
          </View>
          {(profileView?.groups ?? profileGroups).map((group) => <View key={group.type}>
            <View style={styles.sectionHead}><Text style={styles.sectionTitle}>{group.type}</Text><Text style={styles.summaryCount}>{group.items.length} 条</Text></View>
            <SettingsCard testID={`settings:memory:profile-group:${group.type}`} style={styles.profileCard}>
              {group.items.map((memory) => {
                const status = memoryDisplayStatus(memory, expired);
                const actionable = status === '待确认' || status === '冲突待裁决' || status === '活跃';
                return <View key={memory.id} testID={`settings:memory:profile-row:${memory.id}`} style={styles.profileRow}>
                  <Pressable accessibilityRole="button" onPress={() => openDetail(memory)} style={styles.entryTop}>
                    <Text style={styles.profileText}>{memory.content}</Text>
                    <Text style={styles.chevron}>›</Text>
                  </Pressable>
                  <View style={styles.badges}>
                    <Text style={styles.badge}>{memory.type}</Text>
                    <Text style={styles.badge}>{status}</Text>
                    <Text style={styles.badge}>置信度 {Math.round(memory.confidence * 100)}%</Text>
                  </View>
                  <Text style={styles.keywords}>{memory.keywords.join(' · ')}</Text>
                  <Text style={styles.memoryMeta}>{formatMemoryDate(memory.updatedAt)} · 来源 {memory.sourceCount} 条</Text>
                  {actionable && <View style={styles.inlineActions}>
                    <Pressable accessibilityRole="button" onPress={() => { setSelected(memory); setConfirmAction('delete'); }} style={styles.smallButton}><Text style={styles.smallButtonText}>删除</Text></Pressable>
                    <Pressable accessibilityRole="button" onPress={() => { if (status === '活跃') startCorrection(memory); else { setSelected(memory); void resolveActionFor(memory, 'confirm'); } }} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>{status === '活跃' ? '纠正' : '确认'}</Text></Pressable>
                  </View>}
                </View>;
              })}
            </SettingsCard>
          </View>)}
          {history && <View>
            <View style={styles.sectionHead}><Text style={styles.sectionTitle}>历史与审计</Text><Text style={styles.summaryCount}>{historyItems.length} 条</Text></View>
            <SettingsCard testID="settings:memory:history-card" style={styles.profileCard}>{historyItems.map((memory) => <View key={memory.id} testID={`settings:memory:history:${memory.id}`} style={styles.profileRow}><Text style={styles.badge}>{memoryDisplayStatus(memory, expired)}</Text><Text style={styles.profileText}>{memory.content}</Text></View>)}</SettingsCard>
          </View>}
          <View style={styles.sectionHead}><Text style={styles.sectionTitle}>反馈历史</Text><Text style={styles.summaryCount}>{(profileView?.feedback ?? MEMORY_FEEDBACK).length} 条</Text></View>
          <SettingsCard testID="settings:memory:feedback-card" style={styles.feedbackCard}>{(profileView?.feedback ?? MEMORY_FEEDBACK).map((feedback) => <View key={feedback.id} testID={`settings:memory:feedback:${feedback.id}`} style={styles.feedbackRow}><Text style={styles.memoryType}>{feedback.action}</Text><View style={styles.feedbackMain}><Text style={styles.profileText}>{feedback.reason}</Text><Text style={styles.memoryMeta}>{feedback.time}</Text></View></View>)}</SettingsCard>
        </View>
      )}
    </SettingsPage>
  );
}

const lightStyles = { ...memorySharedStyles, ...StyleSheet.create({
  manageBody: { paddingTop: 14, gap: 9 },
  manageSectionHead: { marginTop: 9 },
  summarySection: { marginBottom: 14 },
  summaryCard: { padding: 16 },
  summaryHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  summaryCount: { marginLeft: 'auto', fontSize: 10, color: '#151715' },
  summarySectionTitle: { marginTop: 12, marginBottom: 8, fontSize: 15, fontWeight: '700', color: '#151715' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 2, marginBottom: 10 },
  sectionTitle: { fontSize: 12, fontWeight: '700', color: '#151715' },
  textButton: { marginLeft: 'auto' },
  textButtonText: { fontSize: 10, color: '#151715' },
  memoryList: { marginBottom: 14, borderRadius: 16 },
  entryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 9 },
  keywords: { marginTop: 8, fontSize: 9, color: '#151715' },
  emptyState: { alignItems: 'center' },
  clearSearch: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  clearSearchText: { fontSize: 16, color: '#151715' },
  filterTextActive: { color: '#ffffff' },
  writeHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  writeHeadText: { fontSize: 12, fontWeight: '700', color: '#151715' },
  writeReason: { marginTop: 7, fontSize: 11, color: '#151715' },
  writeSmall: { marginTop: 7, fontSize: 9, color: '#151715' },
  profileHero: { padding: 16, gap: 5 },
  profileHeroTitle: { fontSize: 15, fontWeight: '700', color: '#151715' },
  profileHeroSub: { fontSize: 10, color: '#151715' },
  profileHeroCount: { marginTop: 4, fontSize: 22, fontWeight: '800', color: '#151715' },
  profileHeroNumber: { marginTop: 8, fontSize: 26, fontWeight: '800', color: '#151715' },
  profileHeroUnit: { marginLeft: 5, fontSize: 11, fontWeight: '700', color: '#151715' },
  profileToolbar: { flexDirection: 'row', gap: 8, marginBottom: 2 },
  chip: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 999, backgroundColor: '#ffffff', borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)' },
  chipActive: { backgroundColor: 'rgba(16,40,68,0.055)' },
  chipText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  chipTextActive: { color: '#151715' },
  profileGroupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 14 },
  feedbackCard: { marginTop: 8 },
  feedbackRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  feedbackMain: { flex: 1 },
  statusNotice: { marginTop: 10, padding: 12, borderRadius: 10, backgroundColor: 'rgba(16,40,68,0.055)', fontSize: 11, lineHeight: 18, color: '#151715' },
  settingLabel: { marginTop: 16, marginBottom: 8, fontSize: 10, fontWeight: '700', color: '#151715' },
  detailRows: { marginBottom: 4 },
  sourceCard: { padding: 14, borderRadius: 12, backgroundColor: 'rgba(16,40,68,0.055)' },
  sourceQuote: { fontSize: 12, lineHeight: 19, color: '#151715' },
  detailActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 10 },
  correctionWrap: { marginTop: 14 },
  correction: { minHeight: 44, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)', borderRadius: 10 },
}) };

// 旧样式是浅色字面量：深色下用桥接表换成主题 token，浅色保持原样。
const darkStyles = createDarkStyleSheet(lightStyles);
function useStyles() {
  return useLegacyStyles(lightStyles, darkStyles);
}
