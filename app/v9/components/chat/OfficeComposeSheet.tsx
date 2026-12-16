import React, { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { useV9 } from '../../V9Provider';

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

// 客户端支持的格式（顺序即 UI 顺序）；docx/xlsx 只在服务端声明时才出现。
// 旧格式顺序保持 docx、md、csv、txt；Excel 仅在 officeTools 开启且交集含 xlsx 时展示。
const CLIENT_FORMATS = ['docx', 'pdf', 'xlsx', 'md', 'csv', 'txt'] as const;
// 老服务没有 officeFormats 时只允许 5C 的三种。
const LEGACY_FORMATS = ['md', 'csv', 'txt'] as const;
export type OfficeFormat = (typeof CLIENT_FORMATS)[number];
type OfficeTemplate = 'minutes' | 'report';

const FORMAT_LABEL: Record<OfficeFormat, string> = {
  docx: 'Word',
  pdf: 'PDF',
  xlsx: 'Excel',
  md: 'Markdown',
  csv: 'CSV',
  txt: 'TXT',
};

const DEFAULT_NAMES: Record<OfficeFormat, string> = {
  docx: '文档.docx',
  pdf: '文档.pdf',
  xlsx: '工作簿.xlsx',
  md: '文档.md',
  csv: '表格.csv',
  txt: '文本.txt',
};

/** 各格式 MIME（交付/阅读器展示与测试共用；生成仍只由服务端决定）。 */
export const OFFICE_FORMAT_MIME: Record<OfficeFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

export function officeDefaultFileName(format: string): string {
  const value = String(format || '').trim().toLowerCase();
  return DEFAULT_NAMES[value as OfficeFormat] ?? `文件.${value || 'txt'}`;
}

const TEMPLATE_OPTIONS: { key: OfficeTemplate; label: string }[] = [
  { key: 'minutes', label: '会议纪要' },
  { key: 'report', label: '工作报告' },
];
const DEFAULT_TEMPLATE: OfficeTemplate = 'minutes';

interface FileRow {
  key: number;
  name: string;
  format: OfficeFormat;
  /** docx/pdf：用户选择的模板，随计划持久化。 */
  template?: OfficeTemplate;
  /** 仅 docx：明确勾选才同源生成 PDF；不按扩展名自动绑定。 */
  withPdf?: boolean;
}

const MAX_FILES = 5;

/**
 * 可用格式 = 服务端能力（officeFormats）∩ 客户端支持。
 * 老服务没有该字段（null/undefined）时回落到 5C 的三种；显式空数组表示
 * 服务端当前没有可生成的格式（入口应隐藏，而不是硬编码放行）。
 */
export function officeFormatOptions(
  serverFormats?: string[] | null,
  options: { officeTools?: boolean } = {}
): OfficeFormat[] {
  if (!Array.isArray(serverFormats)) return [...LEGACY_FORMATS];
  const allowed = new Set(
    serverFormats
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase())
  );
  const toolsOn = options.officeTools !== false;
  return CLIENT_FORMATS.filter((format) => {
    if ((format === 'xlsx' || format === 'pdf') && !toolsOn) return false;
    return allowed.has(format);
  });
}

/**
 * 默认文件行：不改变旧格式默认选择。
 * Word 可用时仍默认 Word + 次选（优先 md，其次 csv/txt）；没有 Word 时仍从 md 起步。
 * Excel 只有用户主动选择或仅有它可选时才作为默认项出现。
 */
function defaultFiles(options: OfficeFormat[]): FileRow[] {
  if (options.length === 0) return [];
  const legacyOrder: OfficeFormat[] = ['docx', 'md', 'csv', 'txt'];
  const first: OfficeFormat =
    legacyOrder.find((format) => options.includes(format)) ?? options[0];
  const second =
    legacyOrder.find((format) => format !== first && options.includes(format)) ??
    options.find((format) => format !== first);
  const row = (key: number, format: OfficeFormat): FileRow => ({
    key,
    name: DEFAULT_NAMES[format],
    format,
    ...(format === 'docx' || format === 'pdf' ? { template: DEFAULT_TEMPLATE } : {}),
  });
  return second ? [row(1, first), row(2, second)] : [row(1, first)];
}

/**
 * 一次制作请求的业务签名（阶段 5C P1 二次验收）。
 * 幂等键只在「同一份请求」内复用：需求、文件名、格式、文件数量任一变化都算新请求，
 * 必须换新键；否则服务端会把修改后的需求判成同键冲突（409）。
 */
export function officeComposeSignature(
  goal: string,
  files: {
    name: string;
    format: string;
    template?: string;
    sourceId?: string;
    withPdf?: boolean;
  }[]
): string {
  return JSON.stringify({
    goal: goal.trim(),
    files: files.map(
      (file) =>
        `${file.name.trim()}|${file.format}|${file.template ?? ''}|${file.sourceId ?? ''}|${file.withPdf === true ? '1' : ''}`
    ),
  });
}

export function OfficeComposeSheet({
  onClose,
  onSubmit,
  formats,
  officeTools = false,
}: {
  onClose: () => void;
  /** 提交由数据源执行：返回 true 表示任务已创建（幂等键由调用方持有）。 */
  onSubmit: (input: {
    goal: string;
    files: { name: string; format: OfficeFormat; template?: OfficeTemplate }[];
    clientMessageId: string;
  }) => Promise<boolean>;
  /** 服务端可生成的格式；缺省按 5C 的三种处理。 */
  formats?: string[];
  /** 服务端 officeTools 开关：只有开启时才展示 Excel（默认保守关闭）。 */
  officeTools?: boolean;
}) {
  const { colors, resolvedTheme, showToast } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const options = officeFormatOptions(formats, { officeTools });
  const [goal, setGoal] = useState('');
  const [files, setFiles] = useState<FileRow[]>(() => defaultFiles(options));
  const [submitting, setSubmitting] = useState(false);
  // 幂等键与请求签名绑定：签名不变（原样网络重试）复用同一个键；
  // 用户改了需求/文件名/格式/数量后签名变化，下一次提交换新键。
  const submissionRef = useRef<{ signature: string; clientMessageId: string } | null>(null);
  const nextKeyRef = useRef(3);

  function addFile() {
    if (expandedCount >= MAX_FILES || submitting) return;
    if (options.length === 0) return;
    // 新增行沿用旧格式循环偏好（docx → md → csv → txt），最后才落到 xlsx。
    const rotation = (['docx', 'md', 'csv', 'txt', 'xlsx'] as OfficeFormat[]).filter((format) =>
      options.includes(format)
    );
    const fallback: OfficeFormat =
      rotation[(nextKeyRef.current - 3) % rotation.length] ?? options[0];
    // 行 key 必须在入队前取定：setFiles 的更新函数在提交后才执行，
    // 里面再读 nextKeyRef 会拿到已自增的值，导致行号跳号（同源 sourceId 也会跟着漂）。
    const rowKey = nextKeyRef.current;
    nextKeyRef.current += 1;
    setFiles((previous) => [
      ...previous,
      {
        key: rowKey,
        name: DEFAULT_NAMES[fallback],
        format: fallback,
        ...(fallback === 'docx' || fallback === 'pdf' ? { template: DEFAULT_TEMPLATE } : {}),
      },
    ]);
  }

  function removeFile(key: number) {
    if (files.length <= 1 || submitting) return;
    setFiles((previous) => previous.filter((file) => file.key !== key));
  }

  function setFormat(key: number, format: OfficeFormat) {
    setFiles((previous) =>
      previous.map((file) => {
        if (file.key !== key) return file;
        const next: FileRow = {
          ...file,
          format,
          // 切格式时把扩展名对齐，避免出现「表格.md」这类错配。
          name: withExtension(file.name.replace(/\.[a-zA-Z0-9]+$/, ''), format),
        };
        // Word → Excel：清除 Word 模板及残留字段，绝不把模板带进 xlsx 请求。
        if (format === 'docx' || format === 'pdf') next.template = file.template || DEFAULT_TEMPLATE;
        else delete next.template;
        // 6D2B P2：离开 docx 必须清掉同源勾选。否则用户改格式后切回来，
        // 会隐式带出第 6 份交付物，等于没重新勾选就绑回来源。
        if (format !== 'docx') delete next.withPdf;
        return next;
      })
    );
  }

  function setName(key: number, name: string) {
    setFiles((previous) => previous.map((file) => (file.key === key ? { ...file, name } : file)));
  }

  function setTemplate(key: number, template: OfficeTemplate) {
    setFiles((previous) =>
      previous.map((file) => (file.key === key ? { ...file, template } : file))
    );
  }

  function toggleWithPdf(key: number) {
    setFiles((previous) => previous.map((file) =>
      file.key === key ? { ...file, withPdf: !file.withPdf } : file
    ));
  }

  const expandedCount = files.length + files.filter((file) => file.format === 'docx' && file.withPdf).length;

  async function submit() {
    const trimmedGoal = goal.trim();
    if (submitting) return;
    if (!trimmedGoal) {
      showToast('请先描述制作需求');
      return;
    }
    type SubmittedFile = {
      key: number;
      name: string;
      format: OfficeFormat;
      template?: OfficeTemplate;
      sourceId?: string;
    };
    const cleaned: SubmittedFile[] = [];
    for (const file of files) {
      const name = sanitizeFileName(file.name, file.format);
      if (!name) continue;
      if (file.format === 'docx' && file.withPdf) {
        // 明确勾选的同源关系：稳定 sourceId + 同模板，关系变化参与幂等签名。
        const sourceId = `src_${file.key}`;
        const template = file.template || DEFAULT_TEMPLATE;
        cleaned.push({ key: file.key, name, format: 'docx', template, sourceId });
        const pdfName = sanitizeFileName(name.replace(/\.docx$/i, '.pdf'), 'pdf');
        if (!pdfName) continue;
        cleaned.push({ key: file.key + 1000, name: pdfName, format: 'pdf', template, sourceId });
      } else if (file.format === 'docx' || file.format === 'pdf') {
        cleaned.push({
          key: file.key,
          name,
          format: file.format,
          template: file.template || DEFAULT_TEMPLATE,
        });
      } else {
        cleaned.push({ key: file.key, name, format: file.format });
      }
    }
    if (cleaned.length === 0) {
      showToast('至少保留一个文件');
      return;
    }
    // 6D2B P2：提交前以「展开后的真实交付数量」为准做上限核验。
    // 同源 PDF 会把一行展开成两份，不能只看面板上的行数。
    if (cleaned.length > MAX_FILES) {
      showToast(`一次最多生成 ${MAX_FILES} 个文件，请取消部分同源 PDF`);
      return;
    }
    const names = new Set<string>();
    for (const file of cleaned) {
      const lower = file.name.toLowerCase();
      if (names.has(lower)) {
        showToast('文件名重复，请修改后再发起');
        return;
      }
      names.add(lower);
    }
    // 幂等键跟着业务签名走：原样重试复用；改了需求或文件规格就换新键。
    const signature = officeComposeSignature(trimmedGoal, cleaned);
    const previous = submissionRef.current;
    if (!previous || previous.signature !== signature) {
      submissionRef.current = {
        signature,
        clientMessageId: `office-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      };
    }
    setSubmitting(true);
    try {
      const ok = await onSubmit({
        goal: trimmedGoal,
        files: cleaned.map((file) => ({
          name: file.name,
          format: file.format,
          ...(file.format === 'docx' || file.format === 'pdf'
            ? { template: file.template || DEFAULT_TEMPLATE }
            : {}),
          ...(file.sourceId ? { sourceId: file.sourceId } : {}),
        })),
        clientMessageId: (submissionRef.current as { clientMessageId: string }).clientMessageId,
      });
      if (ok) {
        showToast('已发起制作，完成后会显示在对话里');
        onClose();
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '发起制作失败，请重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <Pressable
        testID="office:compose-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭制作文件面板"
        onPress={submitting ? undefined : onClose}
        style={styles.scrim}
      />
      <View testID="office:compose-sheet" accessibilityRole="alert" style={styles.sheet}>
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        <View style={[styles.head, { borderBottomColor: colors.line }]}>
          <View style={styles.titleBox}>
            <Text style={[styles.title, { color: colors.ink }]}>制作文件</Text>
            <Text style={[styles.subTitle, { color: colors.mut }]}>
              交给执行 Agent 生成；一次可制作多个文件
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭制作文件面板"
            onPress={submitting ? undefined : onClose}
            style={[styles.close, { backgroundColor: glass.wash }]}
          >
            <V9Icon name="close" size={15} color={colors.ink} />
          </Pressable>
        </View>
        <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
          <Text style={[styles.label, { color: colors.mut }]}>制作需求</Text>
          <TextInput
            testID="office:compose-goal"
            accessibilityLabel="制作需求"
            value={goal}
            onChangeText={setGoal}
            multiline
            placeholder="例如：整理这次讨论的要点，生成一份会议纪要和行动项表"
            placeholderTextColor={colors.mut}
            style={[styles.goalInput, { color: colors.ink, borderColor: colors.line, backgroundColor: glass.wash }]}
          />
          <View style={styles.fileHead}>
            <Text style={[styles.label, { color: colors.mut }]}>交付文件（{expandedCount}/{MAX_FILES}）</Text>
            <Pressable
              testID="office:add-file"
              accessibilityRole="button"
              accessibilityLabel="添加一个文件"
              onPress={addFile}
              disabled={expandedCount >= MAX_FILES}
              style={[styles.addRow, { backgroundColor: glass.wash }]}
            >
              <V9Icon name="plus" size={13} strokeWidth={2} color={colors.ink} />
              <Text style={[styles.addText, { color: colors.ink }]}>添加</Text>
            </Pressable>
          </View>
          {files.map((file) => (
            <View key={file.key} style={[styles.fileRow, { backgroundColor: glass.wash }]}>
              <TextInput
                testID={`office:file-name:${file.key}`}
                accessibilityLabel="文件名"
                value={file.name}
                onChangeText={(value) => setName(file.key, value)}
                style={[styles.nameInput, { color: colors.ink }]}
              />
              <View style={styles.formatRow}>
                {options.map((format) => (
                  <Pressable
                    key={format}
                    testID={`office:format:${file.key}:${format}`}
                    accessibilityRole="button"
                    accessibilityLabel={`格式 ${FORMAT_LABEL[format]}`}
                    accessibilityState={{ selected: file.format === format }}
                    onPress={() => setFormat(file.key, format)}
                    style={[
                      styles.formatChip,
                      file.format === format && { backgroundColor: colors.ink },
                    ]}
                  >
                    <Text
                      style={[
                        styles.formatText,
                        { color: file.format === format ? colors.on : colors.sec },
                      ]}
                    >
                      {FORMAT_LABEL[format]}
                    </Text>
                  </Pressable>
                ))}
                {files.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`移除 ${file.name}`}
                    onPress={() => removeFile(file.key)}
                    style={styles.removeButton}
                  >
                    <V9Icon name="close" size={12} color={colors.mut} />
                  </Pressable>
                ) : null}
              </View>
              {file.format === 'docx' ? (
                <View style={styles.templateRow}>
                  <Text style={[styles.templateLabel, { color: colors.mut }]}>模板</Text>
                  {TEMPLATE_OPTIONS.map((option) => {
                    const active = (file.template || DEFAULT_TEMPLATE) === option.key;
                    return (
                      <Pressable
                        key={option.key}
                        testID={`office:template:${file.key}:${option.key}`}
                        accessibilityRole="button"
                        accessibilityLabel={`文档模板 ${option.label}`}
                        accessibilityState={{ selected: active }}
                        onPress={() => setTemplate(file.key, option.key)}
                        style={[
                          styles.templateChip,
                          active && { backgroundColor: colors.ink },
                        ]}
                      >
                        <Text
                          style={[
                            styles.templateText,
                            { color: active ? colors.on : colors.sec },
                          ]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {file.format === 'docx' && options.includes('pdf') ? (
                <Pressable
                  testID={`office:with-pdf:${file.key}`}
                  accessibilityRole="checkbox"
                  accessibilityLabel={`为 ${file.name} 同时生成同源 PDF`}
                  accessibilityState={{ checked: file.withPdf === true }}
                  onPress={() => toggleWithPdf(file.key)}
                  style={styles.templateRow}
                >
                  <Text style={[styles.templateLabel, { color: colors.mut }]}>
                    同源 PDF
                  </Text>
                  <Text style={[styles.templateText, { color: file.withPdf ? colors.ink : colors.mut }]}>
                    {file.withPdf ? '已选择（同模板、一次输入）' : '未选择（独立制作需单独添加）'}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ))}
          <Text style={[styles.note, { color: colors.mut }]}>
            交付契约由服务端注入：任务必须真实生成文件才算完成，只说不做会被拦截。
          </Text>
        </ScrollView>
        <View style={styles.footer}>
          <Pressable
            testID="office:compose-submit"
            accessibilityRole="button"
            accessibilityLabel="发起制作"
            accessibilityState={{ busy: submitting }}
            disabled={submitting}
            onPress={submit}
            style={[styles.submit, { backgroundColor: colors.ink }, submitting && styles.submitBusy]}
          >
            <Text style={[styles.submitText, { color: colors.on }]}>
              {submitting ? '正在发起…' : '发起制作'}
            </Text>
          </Pressable>
        </View>
      </View>
    </>
  );
}

function withExtension(stem: string, format: OfficeFormat): string {
  return `${stem || '文件'}.${format}`;
}

function sanitizeFileName(name: string, format: OfficeFormat): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|]/g, '');
  const stem = trimmed.replace(/\.[a-zA-Z0-9]+$/, '');
  return withExtension(stem, format);
}

const styles = StyleSheet.create({
  scrim: {
    ...FILL,
    zIndex: 30,
    backgroundColor: 'rgba(21,23,21,.36)',
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '86%',
    maxHeight: '86%',
    zIndex: 31,
    overflow: 'hidden',
    borderTopLeftRadius: V9_RADII.sheet,
    borderTopRightRadius: V9_RADII.sheet,
    shadowOpacity: 0.18,
    shadowRadius: 44,
    shadowOffset: { width: 0, height: -18 },
    elevation: 18,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  titleBox: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.34,
  },
  subTitle: {
    fontSize: 11,
    marginTop: 3,
  },
  close: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
  },
  body: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 20,
    paddingTop: 14,
  },
  label: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  goalInput: {
    minHeight: 76,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 8,
    marginBottom: 16,
    textAlignVertical: 'top',
  },
  fileHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  addRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 9,
  },
  addText: {
    fontSize: 11,
    fontWeight: '600',
  },
  fileRow: {
    borderRadius: 12,
    padding: 10,
    marginBottom: 8,
    gap: 8,
  },
  nameInput: {
    minHeight: 36,
    fontSize: 13,
    fontWeight: '500',
  },
  formatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  formatChip: {
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: V9_RADII.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(16,40,68,.12)',
  },
  formatText: {
    fontSize: 11,
    fontWeight: '600',
  },
  templateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  templateLabel: {
    fontSize: 10.5,
    fontWeight: '500',
  },
  templateChip: {
    minHeight: 26,
    paddingHorizontal: 10,
    borderRadius: V9_RADII.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(16,40,68,.12)',
  },
  templateText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  removeButton: {
    marginLeft: 'auto',
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  note: {
    fontSize: 10,
    lineHeight: 15,
    marginTop: 4,
    marginBottom: 12,
  },
  footer: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 24,
  },
  submit: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 13,
  },
  submitBusy: {
    opacity: 0.6,
  },
  submitText: {
    fontSize: 13,
    fontWeight: '600',
  },
});

