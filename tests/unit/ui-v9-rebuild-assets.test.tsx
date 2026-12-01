/// <reference types="jest" />

import React from 'react';
import { View } from 'react-native';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { render } from '@testing-library/react-native';

import {
  V9_ICON_DEFINITIONS,
  V9_ICON_NAMES,
  V9Icon,
  buildV9IconXml,
} from '../../app/v9/assets/icons';
import { V9_ICON_NAMES as MANIFEST_ICON_NAMES } from '../../app/v9/ui-manifest';

const DEMO_IMAGE = path.resolve(__dirname, '../../app/v9/assets/bluebird-chat-demo-9x16.jpg');

describe('v9 SVG 图标与图片资源', () => {
  it('58 枚图标与 UI 清单完全一致', () => {
    expect(V9_ICON_NAMES).toHaveLength(58);
    expect(new Set(V9_ICON_NAMES).size).toBe(58);
    expect(V9_ICON_NAMES).toEqual(MANIFEST_ICON_NAMES);
  });

  it('图标内部 SVG 与冻结提取结果逐字一致', () => {
    const extracted = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../artifacts/v9-freeze/extracted/icons.json'),
        'utf8'
      )
    ) as Record<string, { viewBox: string; inner: string }>;
    for (const name of V9_ICON_NAMES) {
      expect(V9_ICON_DEFINITIONS[name].viewBox).toBe(extracted[name].viewBox);
      expect(V9_ICON_DEFINITIONS[name].inner).toBe(extracted[name].inner);
    }
  });

  it('每个图标都能生成合法 SVG XML 并替换当前颜色', () => {
    for (const name of V9_ICON_NAMES) {
      const xml = buildV9IconXml(name, '#123456');
      expect(xml.startsWith('<svg')).toBe(true);
      expect(xml).toContain('viewBox=');
      expect(xml).toContain('#123456');
      expect(xml).not.toContain('currentColor');
    }
  });

  it('每个图标都能在 React Native 测试渲染器中渲染', async () => {
    const utils = await render(
      <View>
        {V9_ICON_NAMES.map((name) => (
          <V9Icon key={name} name={name} testID={`v9-icon-${name}`} />
        ))}
      </View>
    );
    for (const name of V9_ICON_NAMES) {
      expect(utils.getByTestId(`v9-icon-${name}`)).toBeTruthy();
    }
  });

  it('演示图片与冻结参考哈希一致', () => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(DEMO_IMAGE)).digest('hex');
    expect(hash).toBe('4a4d33e341de52d57e21175f3127a75a39c1f09a08df98c418af633f2a4c332d');
  });
});
