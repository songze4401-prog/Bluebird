import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { editDiary, readDiary, readSource, type DiaryDay, type DiaryEntry } from '../../../../lib/adapters/diary';
import { SettingsCard, SettingsPage } from '../../components/settings/SettingsPrimitives';
import { useV9 } from '../../V9Provider';

const local = (ms: number) => new Date(ms + 28800000).toISOString();
const shift = (day: string, n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);

export function DiaryPage({ onBack }: { onBack: () => void }) {
  const { colors } = useV9();
  const [today] = useState(() => local(Date.now()).slice(0, 10));
  const [day, setDay] = useState(() => shift(today, -1));
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<DiaryDay>();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<DiaryEntry>();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [source, setSource] = useState<DiaryEntry>();
  const [quote, setQuote] = useState('');
  const ink = { color: colors.ink };
  const muted = { color: colors.sec };

  useEffect(() => {
    let current = true;
    readDiary(day, offset).then(result => {
      if (current) setData(result);
    }).catch(() => { if (current) setError('无法读取日记，请检查连接和服务端记忆设置。'); });
    return () => { current = false; };
  }, [day, offset, refresh]);

  useEffect(() => {
    if (!source) return;
    let current = true;
    readSource(day, source).then(text => {
      if (current) setQuote(text);
    }).catch(() => { if (current) setQuote('暂时无法读取原消息'); });
    return () => { current = false; };
  }, [day, source]);

  function reload(date: string, start = 0) {
    setData(undefined);
    setError('');
    setSource(undefined);
    setOffset(start);
    setDay(date);
    setRefresh(n => n + 1);
  }

  async function save() {
    if (!editing || saving) return;
    setSaving(true);
    setError('');
    try {
      const status = await editDiary(day, editing, draft.trim());
      if (status === 200) {
        setEditing(undefined);
        reload(day, offset);
      } else if (status === 409 || status === 404) {
        setError('日记已变化或来源已撤回。请复制草稿，取消编辑后刷新。');
      } else if (status === 422) {
        setError('请使用单行陈述，去除敏感信息、链接或问句。');
      } else setError('未能保存，请检查服务设置。');
    } catch { setError('未确认保存结果，请刷新核对。'); }
    finally { setSaving(false); }
  }

  function button(label: string, action: () => void, disabled = false) {
    return <Pressable accessibilityRole="button" disabled={disabled} onPress={action} style={styles.button}>
      <Text style={[styles.label, disabled ? { color: colors.mut } : ink]}>{label}</Text>
    </Pressable>;
  }

  const run = data?.maintenance;
  const cancel = () => { if (!saving) { setEditing(undefined); setError(''); } };
  return <SettingsPage testID="settings:diary" title="每日日记" subtitle="按北京时间记录 · 每天凌晨 4 点整理前一天"
    onBack={editing ? cancel : onBack}>
    <View style={styles.list}>
      <SettingsCard style={styles.card}>
        <View style={styles.row}>
          {button('前一天', () => reload(shift(day, -1)), !!editing)}
          <Text style={[styles.date, ink]}>{day}</Text>
          {button('后一天', () => reload(shift(day, 1)), day >= today || !!editing)}
        </View>
        {!editing && <View style={styles.row}>
          {button('昨天', () => reload(shift(today, -1)))}
          {button('今天', () => reload(today))}
          {button('刷新', () => reload(day, offset))}
        </View>}
        {data && <Text style={muted}>{run
          ? [run.through && '已整理至 ' + run.through, '最近一次新增 ' + run.written + ' 条，待确认 ' + run.pending + ' 条，失败 ' + run.failed + ' 条'].filter(Boolean).join('\n')
          : '暂无整理记录'}</Text>}
      </SettingsCard>
      {!editing && !!error && <Text style={ink}>{error}</Text>}
      {!data && !error && <Text style={muted}>正在读取日记…</Text>}
      {data && !data.entries.length && <Text style={muted}>此页暂无记录</Text>}
      {data?.entries.map(entry => <SettingsCard key={entry.id} style={styles.card}>
        <Text style={muted}>{local(Date.parse(entry.createdAt)).slice(11, 16)} · {entry.title || '会话'}{entry.edited && ' · 已编辑'}</Text>
        {entry.eventAt && <Text style={muted}>事件日期 {local(Date.parse(entry.eventAt)).slice(0, 10)}</Text>}
        {editing === entry ? <>
          <TextInput accessibilityLabel="日记内容" multiline maxLength={300} editable={!saving}
            value={draft} onChangeText={setDraft} style={[styles.editor, ink, { borderColor: colors.line }]} />
          <Text style={muted}>只修改日记，保留原消息和长期记忆。{draft.length}/300</Text>
          {!!error && <Text style={ink}>{error}</Text>}
          <View style={styles.row}>{button('取消', cancel, saving)}
            {button(saving ? '保存中…' : '保存', save, saving || !draft.trim() || draft.trim() === entry.text)}</View>
        </> : <>
          <Text selectable style={[styles.body, ink]}>{entry.text}</Text>
          {!editing && <View style={styles.row}>
            {entry.trimmed ? <Text style={muted}>原消息已裁剪</Text> :
              button(source === entry ? '收起原文' : '查看原文', () => {
                setQuote('');
                setSource(source === entry ? undefined : entry);
              })}
            {button('编辑', () => { setSource(undefined); setDraft(entry.text); setEditing(entry); })}
          </View>}
          {source === entry && <Text selectable style={muted}>{quote || '正在读取原文…'}</Text>}
        </>}
      </SettingsCard>)}
      {data && !editing && (offset > 0 || data.total > 20) && <View style={styles.row}>
        {button('上一页', () => reload(day, offset - 20), !offset)}
        <Text style={muted}>共 {data.total} 条</Text>
        {button('下一页', () => reload(day, offset + 20), offset + 20 >= data.total)}
      </View>}
    </View>
  </SettingsPage>;
}

const styles = StyleSheet.create({
  list: { gap: 14 },
  card: { padding: 16, gap: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' },
  date: { fontWeight: '700', fontSize: 17 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  label: { fontWeight: '600', fontSize: 15 },
  body: { fontSize: 17, lineHeight: 26 },
  editor: { borderWidth: 1, borderRadius: 12, padding: 12, minHeight: 100, fontSize: 16 },
});
