import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

type Props = { children: React.ReactNode };
type State = { error: Error | null };

/**
 * 应用级错误边界：渲染异常时显示可恢复的降级界面，避免整棵树卸载白屏。
 * 仅挂在 index.ts 的根部（V9Provider 之外），不进入 V9Root，单测渲染路径不受影响；
 * 因此降级界面不读取 V9 主题 context，使用固定配色。
 */
export class V9ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  private reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message || '界面渲染失败';
    return (
      <View testID="v9:error-boundary" style={styles.wrap}>
        <Text style={styles.title}>出错了</Text>
        <Text style={styles.detail}>{message}</Text>
        <Pressable testID="v9:error-boundary:reset" accessibilityRole="button" onPress={this.reset} style={styles.button}>
          <Text style={styles.buttonText}>重试</Text>
        </Pressable>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 32, backgroundColor: '#f7f7f5' },
  title: { fontSize: 20, fontWeight: '700', color: '#151715' },
  detail: { fontSize: 12, color: '#151715', textAlign: 'center' },
  button: { minHeight: 40, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: '#ffffff' },
  buttonText: { fontSize: 13, fontWeight: '700', color: '#151715' },
});
