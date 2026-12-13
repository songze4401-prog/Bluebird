import { StyleSheet } from 'react-native';

import { V9_RADII } from '../../theme';

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

// 记忆页与系统页共用的视觉样式。
// 只有逐字相同的定义才抽到这里；两页同名但值不同的样式仍各自定义。
export const memorySharedStyles = StyleSheet.create({
  badge: { paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: 'rgba(16,40,68,0.055)', fontSize: 9, fontWeight: '700', color: '#151715' },
  cardText: { fontSize: 12, lineHeight: 19, color: '#151715' },
  cardTitle: { marginBottom: 8, fontSize: 14, fontWeight: '700', color: '#151715' },
  chevron: { fontSize: 18, lineHeight: 18, color: '#151715' },
  close: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  deleteText: { fontSize: 10, fontWeight: '700', color: '#b23a2f' },
  detailContent: { marginTop: 8, marginBottom: 8, fontSize: 14, lineHeight: 22, color: '#151715' },
  empty: { padding: 20, textAlign: 'center', fontSize: 12, color: '#151715' },
  filter: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, borderRadius: 999, backgroundColor: 'rgba(16,40,68,0.055)' },
  filterActive: { backgroundColor: '#151715' },
  filterRow: { flexDirection: 'row', gap: 6 },
  filterScroll: { flexGrow: 0 },
  filterText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  grab: { width: 36, height: 4, marginTop: 10, marginBottom: 4, alignSelf: 'center', borderRadius: 2, backgroundColor: 'rgba(16,40,68,0.08)' },
  heroCard: { padding: 18 },
  heroLabel: { fontSize: 11, fontWeight: '700' },
  heroNumber: { marginTop: 8, fontSize: 34, fontWeight: '800', lineHeight: 38 },
  heroTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heroUnit: { marginLeft: 5, fontSize: 11, fontWeight: '700' },
  inlineActions: { flexDirection: 'row', gap: 7, marginTop: 12 },
  memoryContent: { flex: 1, fontSize: 12, fontWeight: '700', lineHeight: 18, color: '#151715' },
  memoryMeta: { marginTop: 7, fontSize: 9, color: '#151715' },
  memoryRow: { padding: 14, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  memoryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  memoryType: { fontSize: 9, fontWeight: '700', color: '#151715' },
  profileCard: { marginBottom: 14 },
  // 画像行是纵向堆叠（内容 / badges / 关键词 / 时间）；row 会让长文本被挤成竖排。
  profileRow: { minHeight: 50, flexDirection: 'column', alignItems: 'flex-start', gap: 10, paddingVertical: 12, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  profileText: { flex: 1, fontSize: 11, lineHeight: 17, color: '#151715' },
  refresh: { minHeight: 36, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  refreshText: { fontSize: 11, fontWeight: '700', color: '#151715' },
  sample: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, backgroundColor: 'rgba(16,40,68,0.055)', fontSize: 9 },
  scrim: { ...FILL, zIndex: 20, backgroundColor: 'rgba(21,23,21,.36)' },
  search: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)', borderRadius: 13, backgroundColor: 'rgba(255,255,255,0.7)' },
  searchInput: { flex: 1, fontSize: 12 },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '86%', zIndex: 21, overflow: 'hidden', borderTopLeftRadius: V9_RADII.sheet, borderTopRightRadius: V9_RADII.sheet, backgroundColor: 'rgba(255,255,255,0.94)' },
  sheetBody: { flex: 1, paddingTop: 14, paddingHorizontal: 20, paddingBottom: 26 },
  sheetHead: { minHeight: 60, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  sheetTitle: { flex: 1, fontSize: 17, color: '#151715' },
  smallButton: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)', borderRadius: 9, backgroundColor: 'rgba(255,255,255,0.7)' },
  smallButtonText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  smallPrimary: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 9, backgroundColor: '#151715' },
  smallPrimaryText: { fontSize: 10, fontWeight: '700', color: '#ffffff' },
  stat: { flex: 1, paddingVertical: 10, borderRadius: 12, backgroundColor: 'rgba(16,40,68,0.055)', alignItems: 'center' },
  statLabel: { fontSize: 9, color: '#151715' },
  statValue: { marginTop: 4, fontSize: 17, fontWeight: '800', color: '#151715' },
  statsGrid: { flexDirection: 'row', gap: 8, marginTop: 16 },
  tabBody: { paddingTop: 14, gap: 14 },
});
