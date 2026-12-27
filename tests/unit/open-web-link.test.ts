/// <reference types="jest" />
import { openWebLink } from '../../app/v9/desktop/open-web-link';

jest.mock('react-native', () => ({
  Linking: { openURL: jest.fn() },
  Dimensions: { get: jest.fn(() => ({ width: 1440, height: 900 })) },
}));
jest.mock('../../app/v9/desktop/detect', () => ({ hasWebPreviewBridge: jest.fn() }));
jest.mock('../../app/v9/desktop/web-preview-bus', () => ({ openWebPreview: jest.fn() }));

const { Linking } = require('react-native');
const { hasWebPreviewBridge } = require('../../app/v9/desktop/detect');
const { openWebPreview } = require('../../app/v9/desktop/web-preview-bus');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('openWebLink', () => {
  it('桌面代理/预览失败时不降级到系统浏览器直连', async () => {
    hasWebPreviewBridge.mockReturnValue(true);
    openWebPreview.mockResolvedValue('error');

    await expect(openWebLink('https://example.com/')).resolves.toBe('invalid');
    expect(openWebPreview).toHaveBeenCalledTimes(1);
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it('桌面桥接未能创建预览时也不绕过网络边界', async () => {
    hasWebPreviewBridge.mockReturnValue(true);
    openWebPreview.mockResolvedValue('no_bridge');

    await expect(openWebLink('https://example.com/')).resolves.toBe('invalid');
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it('没有内置预览桥接的 Web/手机环境仍使用系统浏览器', async () => {
    hasWebPreviewBridge.mockReturnValue(false);
    Linking.openURL.mockResolvedValue(undefined);

    await expect(openWebLink('https://example.com/')).resolves.toBe('external');
    expect(Linking.openURL).toHaveBeenCalledWith('https://example.com/');
  });
});
