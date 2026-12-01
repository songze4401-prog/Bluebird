/// <reference types="jest" />
import { V9ErrorBoundary } from '../../app/v9/components/primitives/ErrorBoundary';

describe('v9 错误边界', () => {
  it('捕获渲染异常并进入错误态', () => {
    const error = new Error('测试渲染异常');
    expect(V9ErrorBoundary.getDerivedStateFromError(error)).toEqual({ error });
  });

  it('降级界面带稳定的 testID（源码契约）', () => {
    // 降级界面只在生产根部挂载。这里用源码契约守住 testID：
    // React 错误边界在 RNTL 的 act 环境里渲染子组件抛错时会吞掉 render 返回值。
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../app/v9/components/primitives/ErrorBoundary.tsx'),
      'utf8'
    );
    expect(source).toContain('testID="v9:error-boundary"');
    expect(source).toContain('testID="v9:error-boundary:reset"');
  });
});
