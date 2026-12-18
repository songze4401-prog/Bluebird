import React from 'react';
import { StyleSheet, Text } from 'react-native';

/**
 * 轻量 Markdown 渲染：标题、列表、行内粗体/斜体/代码。
 * 不引新依赖，也不支持表格/图片/链接——那些在文件页按纯文本展示。
 */
function inline(text: string, keyPrefix: string, codeBackground: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith('**') && part.endsWith('**')) {
      return <Text key={key} style={styles.bold}>{part.slice(2, -2)}</Text>;
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return <Text key={key} style={[styles.code, { backgroundColor: codeBackground }]}>{part.slice(1, -1)}</Text>;
    }
    if (part.startsWith('*') && part.endsWith('*')) {
      return <Text key={key} style={styles.italic}>{part.slice(1, -1)}</Text>;
    }
    return <Text key={key}>{part}</Text>;
  });
}

export function V9MarkdownText({
  content,
  testID,
  color = '#151715',
  codeBackground = '#efefec',
}: {
  content: string;
  testID?: string;
  /** 正文颜色：随宿主主题传入，深色面板下必须用浅色，否则文字不可见。 */
  color?: string;
  codeBackground?: string;
}) {
  const lines = content.split(/\r?\n/);
  return (
    <Text testID={testID} style={[styles.body, { color }]}>
      {lines.map((line, index) => {
        const key = `line-${index}`;
        if (/^###\s+/.test(line)) {
          return <Text key={key} style={styles.h3}>{'\n'}{inline(line.replace(/^###\s+/, ''), key, codeBackground)}</Text>;
        }
        if (/^##\s+/.test(line)) {
          return <Text key={key} style={styles.h2}>{'\n'}{inline(line.replace(/^##\s+/, ''), key, codeBackground)}</Text>;
        }
        if (/^#\s+/.test(line)) {
          return <Text key={key} style={styles.h1}>{'\n'}{inline(line.replace(/^#\s+/, ''), key, codeBackground)}</Text>;
        }
        if (/^\s*[-*+]\s+/.test(line)) {
          return <Text key={key} style={styles.list}>{'\n• '}{inline(line.replace(/^\s*[-*+]\s+/, ''), key, codeBackground)}</Text>;
        }
        if (!line.trim()) return <Text key={key}>{'\n'}</Text>;
        return <Text key={key} style={styles.paragraph}>{'\n'}{inline(line, key, codeBackground)}</Text>;
      })}
    </Text>
  );
}

const styles = StyleSheet.create({
  body: { fontSize: 12, lineHeight: 19, color: '#151715' },
  paragraph: { fontSize: 12, lineHeight: 19 },
  h1: { fontSize: 18, fontWeight: '800', lineHeight: 26 },
  h2: { fontSize: 15, fontWeight: '800', lineHeight: 23 },
  h3: { fontSize: 13, fontWeight: '800', lineHeight: 21 },
  list: { fontSize: 12, lineHeight: 19, paddingLeft: 8 },
  bold: { fontWeight: '800' },
  italic: { fontStyle: 'italic' },
  code: { backgroundColor: '#efefec', fontFamily: 'monospace' },
});
