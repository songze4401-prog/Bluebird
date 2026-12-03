import React from 'react';
import { StyleSheet, Text } from 'react-native';

/**
 * 轻量 Markdown 渲染：标题、列表、行内粗体/斜体/代码。
 * 不引新依赖，也不支持表格/图片/链接——那些在文件页按纯文本展示。
 */
function inline(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith('**') && part.endsWith('**')) {
      return <Text key={key} style={styles.bold}>{part.slice(2, -2)}</Text>;
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return <Text key={key} style={styles.code}>{part.slice(1, -1)}</Text>;
    }
    if (part.startsWith('*') && part.endsWith('*')) {
      return <Text key={key} style={styles.italic}>{part.slice(1, -1)}</Text>;
    }
    return <Text key={key}>{part}</Text>;
  });
}

export function V9MarkdownText({ content, testID }: { content: string; testID?: string }) {
  const lines = content.split(/\r?\n/);
  return (
    <Text testID={testID} style={styles.body}>
      {lines.map((line, index) => {
        const key = `line-${index}`;
        if (/^###\s+/.test(line)) {
          return <Text key={key} style={styles.h3}>{'\n'}{inline(line.replace(/^###\s+/, ''), key)}</Text>;
        }
        if (/^##\s+/.test(line)) {
          return <Text key={key} style={styles.h2}>{'\n'}{inline(line.replace(/^##\s+/, ''), key)}</Text>;
        }
        if (/^#\s+/.test(line)) {
          return <Text key={key} style={styles.h1}>{'\n'}{inline(line.replace(/^#\s+/, ''), key)}</Text>;
        }
        if (/^\s*[-*+]\s+/.test(line)) {
          return <Text key={key} style={styles.list}>{'\n• '}{inline(line.replace(/^\s*[-*+]\s+/, ''), key)}</Text>;
        }
        if (!line.trim()) return <Text key={key}>{'\n'}</Text>;
        return <Text key={key} style={styles.paragraph}>{'\n'}{inline(line, key)}</Text>;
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
