import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment } from '../../components/settings/SettingsPrimitives';
import {
  V9_MEMORIES,
  V9_MEMORY_MANAGE_ORDER,
  V9_MEMORY_WRITES,
  type V9Memory,
} from '../../data/settings-mock';
import { V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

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

const MEMORY_TYPE_ORDER = ['身份', '关系', '目标', '偏好', '事实'] as const;
const MEMORY_EXPIRED = Date.now() >= Date.parse('2026-11-30T00:00:00.000Z');

const MEMORY_FEEDBACK = [
  { id: 'fb-pref-1', action: '确认', reason: '用户确认', time: '11月27日 22:32' },
  { id: 'fb-archive-1', action: '否认', reason: '用户否认', time: '11月24日 16:00' },
  { id: 'fb-pref-2', action: '确认', reason: '用户确认', time: '11月13日 02:40' },
] as const;

const MEMORY_CONFIRM_COPY: Record<string, { title: string; body: string; confirm: string }> = {
  reject: { title: '拒绝这条候选？', body: '拒绝后这条候选不会进入记忆中心。', confirm: '拒绝' },
  archive: { title: '归档这条记忆？', body: '归档后不参与检索，可在“已归档”中查看。', confirm: '归档' },
  delete: { title: '删除这条记忆？', body: '删除不可恢复；服务端也不会保留这条记忆的完整删除事件。', confirm: '删除' },
  deny: { title: '否认这条记忆？', body: '条目会归档并保留审计；同源异步抽取不能再复活它。', confirm: '否认' },
};

function memoryDisplayStatus(memory: V9Memory, expired: boolean) {
  if (memory.id === 'mem-expired-1' && expired) return '已过期';
  return memory.status;
}

function memoryIsEffective(memory: V9Memory, expired: boolean) {
  return memory.status === '活跃' && !(memory.id === 'mem-expired-1' && expired);
}

function formatMemoryDate(value: string) {
  const date = new Date(value);
  return `${date.getMonth() + 1}月${date.getDate()}日 ${date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })}`;
}

export function MemoryPage({ onBack }: { onBack: () => void }) {
  const { colors, showToast } = useV9();
  const [tab, setTab] = useState<(typeof MEMORY_TABS)[number]['id']>('overview');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<string>('all');
  const [type, setType] = useState<string>('all');
  const [items, setItems] = useState<V9Memory[]>(V9_MEMORIES);
  const [selected, setSelected] = useState<V9Memory | null>(null);
  const [confirmAction, setConfirmAction] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState('');
  const [history, setHistory] = useState(false);
  const expired = MEMORY_EXPIRED;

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
  }

  function updateMemory(id: string, update: (memory: V9Memory) => V9Memory) {
    setItems((previous) => previous.map((memory) => memory.id === id ? update(memory) : memory));
  }

  function resolveActionFor(memory: V9Memory, action: 'confirm') {
    if (action === 'confirm') {
      updateMemory(memory.id, (item) => ({ ...item, status: '活跃', updatedAt: new Date().toISOString() }));
      showToast('已确认，这条记忆现在参与检索');
    }
  }

  function resolveAction(action: string) {
    if (!selected) return;
    if (action === 'correct') {
      setCorrecting(true);
      setCorrection(selected.content);
      return;
    }
    if (action === 'confirm') {
      updateMemory(selected.id, (memory) => ({ ...memory, status: '活跃', updatedAt: new Date().toISOString() }));
      setSelected(null);
      showToast('已确认，这条记忆现在参与检索');
      return;
    }
    setConfirmAction(action);
  }

  function confirmResolve() {
    if (!selected || !confirmAction) return;
    if (confirmAction === 'delete') {
      setItems((previous) => previous.filter((memory) => memory.id !== selected.id));
    } else {
      updateMemory(selected.id, (memory) => ({ ...memory, status: '已归档', updatedAt: new Date().toISOString() }));
    }
    const messages: Record<string, string> = {
      reject: '已拒绝，这条候选不会进入记忆中心',
      archive: '已归档，不再参与记忆检索',
      delete: '已删除',
      deny: '已否认，条目归档并保留审计',
    };
    showToast(messages[confirmAction]);
    setConfirmAction(null);
    setSelected(null);
  }

  function saveCorrection() {
    if (!selected) return;
    const next = correction.trim();
    if (!next) {
      showToast('纠正内容不能为空');
      return;
    }
    if (next === selected.content) {
      showToast('纠正内容与当前记忆相同');
      return;
    }
    const newId = `mem-${Date.now()}`;
    const now = new Date().toISOString();
    setItems((previous) => previous.flatMap((memory) => memory.id === selected.id
      ? [
          { ...memory, status: '历史版本' as const, updatedAt: now, supersededBy: newId },
          { ...memory, id: newId, content: next, status: '活跃' as const, createdAt: now, updatedAt: now, validFrom: now, validTo: undefined, supersededBy: undefined },
        ]
      : [memory]));
    setSelected(null);
    showToast('已纠正，新版本生效，旧版本保留为历史');
  }

  const selectedStatus = selected ? memoryDisplayStatus(selected, expired) : '';

  const memoryOverlay = (
    <>
      {selected && !confirmAction && (
        <>
          <Pressable testID="settings:memory:detail-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setSelected(null)} style={styles.scrim} />
          <View testID="settings:memory:detail" accessibilityRole="dialog" style={styles.sheet}>
            <View style={styles.grab} />
            <View style={styles.sheetHead}><Text style={styles.sheetTitle}>记忆详情</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setSelected(null)} style={styles.close}><V9Icon name="close" size={16} color="#151715" /></Pressable></View>
            <ScrollView style={styles.sheetBody}>
              <Text style={styles.detailContent}>{selected.content}</Text>
              <View style={styles.badges}><Text style={styles.badge}>{selected.type}</Text><Text style={styles.badge}>{selectedStatus}</Text><Text style={styles.badge}>置信度 {Math.round(selected.confidence * 100)}%</Text></View>
              <Text style={styles.statusNotice}>{selectedStatus === '活跃' ? '活跃记忆，会参与相关对话的检索。' : selectedStatus === '待确认' ? '待确认候选，尚未进入检索。' : selectedStatus === '冲突待裁决' ? '冲突待裁决，暂不参与检索；请确认一方或否认。' : selectedStatus === '历史版本' ? '历史版本，已被新版本取代。' : selectedStatus === '已过期' ? '已过期，不参与检索。' : '已归档，不参与记忆检索。'}</Text>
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
              {selected.status !== '历史版本' && selected.status !== '已归档' && <><Text style={styles.settingLabel}>画像治理</Text><View style={styles.detailActions}><Pressable testID="settings:memory:action-confirm" accessibilityRole="button" onPress={() => resolveAction('confirm')} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>确认</Text></Pressable><Pressable testID="settings:memory:action-reject" accessibilityRole="button" onPress={() => resolveAction('reject')} style={styles.smallButton}><Text style={styles.smallButtonText}>拒绝</Text></Pressable><Pressable testID="settings:memory:action-correct" accessibilityRole="button" onPress={() => resolveAction('correct')} style={styles.smallButton}><Text style={styles.smallButtonText}>纠正</Text></Pressable><Pressable testID="settings:memory:action-deny" accessibilityRole="button" onPress={() => resolveAction('deny')} style={styles.smallButton}><Text style={styles.smallButtonText}>否认</Text></Pressable><Pressable testID="settings:memory:action-archive" accessibilityRole="button" onPress={() => resolveAction('archive')} style={styles.smallButton}><Text style={styles.smallButtonText}>归档</Text></Pressable><Pressable testID="settings:memory:action-delete" accessibilityRole="button" onPress={() => resolveAction('delete')} style={styles.smallButton}><Text style={styles.deleteText}>删除</Text></Pressable></View></>}
              {correcting && <View style={styles.correctionWrap}><TextInput testID="settings:memory:correction" accessibilityLabel="纠正记忆" value={correction} onChangeText={setCorrection} maxLength={100} placeholder="输入纠正后的记忆" placeholderTextColor={colors.mut} style={[styles.correction, { color: colors.ink }]} /><View style={styles.inlineActions}><Pressable testID="settings:memory:save-correction" accessibilityRole="button" onPress={saveCorrection} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>保存纠正</Text></Pressable><Pressable accessibilityRole="button" onPress={() => { setCorrecting(false); setCorrection(selected.content); }} style={styles.smallButton}><Text style={styles.smallButtonText}>取消</Text></Pressable></View></View>}
              <Text style={styles.settingLabel}>生命周期</Text><Text style={styles.cardText}>创建于 {formatMemoryDate(selected.createdAt)}，更新于 {formatMemoryDate(selected.updatedAt)}。</Text>
            </ScrollView>
          </View>
        </>
      )}
      {confirmAction && selected && (
        <>
          <Pressable testID="settings:memory:confirm-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setConfirmAction(null)} style={styles.scrim} />
          <View testID="settings:memory:confirm" accessibilityRole="dialog" style={styles.sheet}>
            <View style={styles.grab} />
            <View style={styles.sheetHead}><Text style={styles.sheetTitle}>确认操作</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setConfirmAction(null)} style={styles.close}><V9Icon name="close" size={16} color="#151715" /></Pressable></View>
            <View style={styles.sheetBody}><Text style={styles.detailContent}>{MEMORY_CONFIRM_COPY[confirmAction].title}</Text><Text style={styles.cardText}>{MEMORY_CONFIRM_COPY[confirmAction].body}</Text><View style={styles.inlineActions}><Pressable testID="settings:memory:confirm-yes" accessibilityRole="button" onPress={confirmResolve} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>{MEMORY_CONFIRM_COPY[confirmAction].confirm}</Text></Pressable><Pressable accessibilityRole="button" onPress={() => setConfirmAction(null)} style={styles.smallButton}><Text style={styles.smallButtonText}>取消</Text></Pressable></View></View>
          </View>
        </>
      )}
    </>
  );

  return (
    <SettingsPage testID="settings:memory:screen" title="记忆" onBack={onBack} overlay={memoryOverlay}>
      <SettingsSegment testID="settings:memory:tabs" options={MEMORY_TABS} value={tab} onChange={setTab} />
      {tab === 'overview' && (
        <View style={styles.tabBody}>
          <SettingsCard testID="settings:memory:overview-stats" style={styles.heroCard}>
            <View style={styles.heroTop}><Text style={[styles.heroLabel, { color: colors.ink }]}>记忆总量</Text><Text style={[styles.sample, { color: colors.ink }]}>示例数据</Text></View>
            <Text style={[styles.heroNumber, { color: colors.ink }]}>9<Text style={styles.heroUnit}>条长期记忆</Text></Text>
            <View style={styles.statsGrid}>
              {[['活跃', activeCount], ['待确认', pendingItems.length], ['冲突', items.filter((memory) => memory.status === '冲突待裁决').length], ['已归档', items.filter((memory) => memory.status === '已归档').length]].map(([label, value]) => <View key={String(label)} style={styles.stat}><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{value}</Text></View>)}
            </View>
          </SettingsCard>
          {!!summary && <View style={styles.summarySection}>
            <View style={styles.sectionHead}><V9Icon name="memory" size={17} color={colors.ink} /><Text style={styles.sectionTitle}>当前记忆摘要</Text><Text style={styles.summaryCount}>{activeCount} 条有效</Text></View>
            <SettingsCard testID="settings:memory:summary" style={styles.summaryCard}><Text style={styles.summarySectionTitle}>协作方式与项目偏好</Text><Text style={styles.cardText}>{summary}。</Text></SettingsCard>
          </View>}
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
            {filtered.length === 0 && <View testID="settings:memory:empty" style={styles.emptyState}><Text style={styles.empty}>没有匹配的记忆</Text><Pressable accessibilityRole="button" onPress={() => { setQuery(''); setStatus('all'); setType('all'); }} style={styles.smallButton}><Text style={styles.smallButtonText}>清除筛选</Text></Pressable></View>}
          </SettingsCard>
        </View>
      )}
      {tab === 'writes' && (
        <View style={styles.tabBody}>
          <View style={styles.sectionHead}><Text style={styles.sectionTitle}>写入台账</Text><Text style={styles.summaryCount}>{V9_MEMORY_WRITES.length} 条</Text></View>
          <SettingsCard testID="settings:memory:writes" style={styles.memoryList}>
            {V9_MEMORY_WRITES.map((write) => <View key={write.id} testID={`settings:memory:write:${write.id}`} style={styles.memoryRow}><View style={styles.writeHead}><Text style={styles.writeHeadText}>{write.head}</Text><Text style={styles.memoryMeta}>{write.time}</Text></View><Text style={styles.writeReason}>{write.reason}</Text><Text style={styles.writeSmall}>{write.small}</Text></View>)}
          </SettingsCard>
        </View>
      )}
      {tab === 'profile' && (
        <View style={styles.tabBody}>
          <SettingsCard testID="settings:memory:profile-hero" style={styles.profileHero}>
            <View style={styles.heroTop}><Text style={styles.profileHeroTitle}>可追溯画像</Text><Text style={styles.sample}>从记忆生成</Text></View>
            <Text style={styles.profileHeroNumber}>{activeCount}<Text style={styles.profileHeroUnit}>条当前事实</Text></Text>
          </SettingsCard>
          <View style={styles.profileToolbar}>
            <Pressable testID="settings:memory:history-toggle" accessibilityRole="button" onPress={() => setHistory((value) => !value)} style={[styles.chip, history && styles.chipActive]}><Text style={[styles.chipText, history && styles.chipTextActive]}>{history ? '隐藏历史版本' : '显示历史版本'}</Text></Pressable>
            <Pressable testID="settings:memory:refresh" accessibilityRole="button" onPress={() => showToast('画像已从记忆重新派生')} style={styles.chip}><Text style={styles.chipText}>刷新画像</Text></Pressable>
          </View>
          {profileGroups.map((group) => <View key={group.type}>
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
                    <Pressable accessibilityRole="button" onPress={() => { setSelected(memory); setConfirmAction('deny'); }} style={styles.smallButton}><Text style={styles.smallButtonText}>否认</Text></Pressable>
                    <Pressable accessibilityRole="button" onPress={() => { setSelected(memory); if (status === '活跃') setConfirmAction('correct'); else resolveActionFor(memory, 'confirm'); }} style={styles.smallPrimary}><Text style={styles.smallPrimaryText}>{status === '活跃' ? '纠正' : '确认'}</Text></Pressable>
                  </View>}
                </View>;
              })}
            </SettingsCard>
          </View>)}
          {history && <View>
            <View style={styles.sectionHead}><Text style={styles.sectionTitle}>历史与审计</Text><Text style={styles.summaryCount}>{historyItems.length} 条</Text></View>
            <SettingsCard testID="settings:memory:history-card" style={styles.profileCard}>{historyItems.map((memory) => <View key={memory.id} testID={`settings:memory:history:${memory.id}`} style={styles.profileRow}><Text style={styles.badge}>{memoryDisplayStatus(memory, expired)}</Text><Text style={styles.profileText}>{memory.content}</Text></View>)}</SettingsCard>
          </View>}
          <View style={styles.sectionHead}><Text style={styles.sectionTitle}>反馈历史</Text><Text style={styles.summaryCount}>{MEMORY_FEEDBACK.length} 条</Text></View>
          <SettingsCard testID="settings:memory:feedback-card" style={styles.feedbackCard}>{MEMORY_FEEDBACK.map((feedback) => <View key={feedback.id} testID={`settings:memory:feedback:${feedback.id}`} style={styles.feedbackRow}><Text style={styles.memoryType}>{feedback.action}</Text><View style={styles.feedbackMain}><Text style={styles.profileText}>{feedback.reason}</Text><Text style={styles.memoryMeta}>{feedback.time}</Text></View></View>)}</SettingsCard>
        </View>
      )}
    </SettingsPage>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  tabBody: { paddingTop: 14, gap: 14 },
  manageBody: { paddingTop: 14, gap: 9 },
  manageSectionHead: { marginTop: 9 },
  heroCard: { padding: 18 },
  heroTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heroLabel: { fontSize: 11, fontWeight: '700' },
  sample: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, backgroundColor: '#efefec', fontSize: 9 },
  heroNumber: { marginTop: 8, fontSize: 34, fontWeight: '800', lineHeight: 38 },
  heroUnit: { marginLeft: 5, fontSize: 11, fontWeight: '700' },
  statsGrid: { flexDirection: 'row', gap: 8, marginTop: 16 },
  stat: { flex: 1, paddingVertical: 10, borderRadius: 12, backgroundColor: '#efefec', alignItems: 'center' },
  statLabel: { fontSize: 9, color: '#151715' },
  statValue: { marginTop: 4, fontSize: 17, fontWeight: '800', color: '#151715' },
  summarySection: { marginBottom: 14 },
  summaryCard: { padding: 16 },
  summaryHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  summaryCount: { marginLeft: 'auto', fontSize: 10, color: '#151715' },
  summarySectionTitle: { marginTop: 12, marginBottom: 8, fontSize: 15, fontWeight: '700', color: '#151715' },
  cardTitle: { marginBottom: 8, fontSize: 14, fontWeight: '700', color: '#151715' },
  cardText: { fontSize: 12, lineHeight: 19, color: '#151715' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 2, marginBottom: 10 },
  sectionTitle: { fontSize: 12, fontWeight: '700', color: '#151715' },
  textButton: { marginLeft: 'auto' },
  textButtonText: { fontSize: 10, color: '#151715' },
  inlineActions: { flexDirection: 'row', gap: 7, marginTop: 12 },
  smallPrimary: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 9, backgroundColor: '#151715' },
  smallPrimaryText: { fontSize: 10, fontWeight: '700', color: '#ffffff' },
  smallButton: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 9, backgroundColor: '#ffffff' },
  smallButtonText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  memoryList: { marginBottom: 14, borderRadius: 16 },
  memoryRow: { padding: 14, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  memoryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  memoryContent: { flex: 1, fontSize: 12, fontWeight: '700', lineHeight: 18, color: '#151715' },
  chevron: { fontSize: 18, lineHeight: 18, color: '#151715' },
  entryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 9 },
  badge: { paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: '#efefec', fontSize: 9, fontWeight: '700', color: '#151715' },
  keywords: { marginTop: 8, fontSize: 9, color: '#151715' },
  memoryMeta: { marginTop: 7, fontSize: 9, color: '#151715' },
  memoryType: { fontSize: 9, fontWeight: '700', color: '#151715' },
  empty: { padding: 20, textAlign: 'center', fontSize: 12, color: '#151715' },
  emptyState: { alignItems: 'center' },
  search: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 13, backgroundColor: '#ffffff' },
  searchInput: { flex: 1, fontSize: 12 },
  clearSearch: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  clearSearchText: { fontSize: 16, color: '#151715' },
  filterScroll: { flexGrow: 0 },
  filterRow: { flexDirection: 'row', gap: 6 },
  filter: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, borderRadius: 999, backgroundColor: '#efefec' },
  filterActive: { backgroundColor: '#151715' },
  filterText: { fontSize: 10, fontWeight: '700', color: '#151715' },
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
  chip: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 999, backgroundColor: '#ffffff', borderWidth: 1, borderColor: 'rgba(21,23,21,.09)' },
  chipActive: { backgroundColor: '#efefec' },
  chipText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  chipTextActive: { color: '#151715' },
  profileCard: { marginBottom: 14 },
  profileGroupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 14 },
  profileRow: { minHeight: 50, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  profileText: { flex: 1, fontSize: 11, lineHeight: 17, color: '#151715' },
  refresh: { minHeight: 36, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  refreshText: { fontSize: 11, fontWeight: '700', color: '#151715' },
  feedbackCard: { marginTop: 8 },
  feedbackRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  feedbackMain: { flex: 1 },
  scrim: { ...FILL, zIndex: 20, backgroundColor: 'rgba(21,23,21,.36)' },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '86%', zIndex: 21, overflow: 'hidden', borderTopLeftRadius: V9_RADII.sheet, borderTopRightRadius: V9_RADII.sheet, backgroundColor: '#ffffff' },
  grab: { width: 36, height: 4, marginTop: 10, marginBottom: 4, alignSelf: 'center', borderRadius: 2, backgroundColor: 'rgba(21,23,21,.09)' },
  sheetHead: { minHeight: 60, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  sheetTitle: { flex: 1, fontSize: 17, color: '#151715' },
  close: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  sheetBody: { flex: 1, paddingTop: 14, paddingHorizontal: 20, paddingBottom: 26 },
  detailContent: { marginTop: 8, marginBottom: 8, fontSize: 14, lineHeight: 22, color: '#151715' },
  statusNotice: { marginTop: 10, padding: 12, borderRadius: 10, backgroundColor: '#efefec', fontSize: 11, lineHeight: 18, color: '#151715' },
  settingLabel: { marginTop: 16, marginBottom: 8, fontSize: 10, fontWeight: '700', color: '#151715' },
  detailRows: { marginBottom: 4 },
  sourceCard: { padding: 14, borderRadius: 12, backgroundColor: '#efefec' },
  sourceQuote: { fontSize: 12, lineHeight: 19, color: '#151715' },
  detailActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 10 },
  deleteText: { fontSize: 10, fontWeight: '700', color: '#b23a2f' },
  correctionWrap: { marginTop: 14 },
  correction: { minHeight: 44, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 10 },
});
