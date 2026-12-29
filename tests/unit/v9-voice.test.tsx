/// <reference types="jest" />

import React from 'react';
import { Animated, Pressable } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9ChatSource, V9VoiceConfig, V9VoiceProfile, V9VoiceSource } from '../../app/v9/backend/types';
import { parseChatReply } from '../../app/v9/backend/chat-reply';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import type { V9ChatMessage } from '../../app/v9/data/chat-mock';
import { ChatMessageBubble } from '../../app/v9/components/chat/ChatMessageBubble';
import { VoiceBubble } from '../../app/v9/components/chat/VoiceBubble';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { VoicePage } from '../../app/v9/screens/settings/VoicePage';
import { V9Provider } from '../../app/v9/V9Provider';
import { ApiError } from '../../app/v9/backend/errors';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

var mockPlay = jest.fn();
var mockPause = jest.fn();
var mockReplace = jest.fn();
var mockSeekTo = jest.fn();
var mockStatusPlaying = false;
jest.mock('../../app/v9/components/voice/useVoicePlayer', () => ({
  useVoicePlayer: () => ({ play: mockPlay, pause: mockPause, replace: mockReplace, seekTo: mockSeekTo, duration: 5 }),
  useVoicePlayerStatus: () => ({ playing: mockStatusPlaying, duration: 5, isLoaded: true, didJustFinish: false }),
}));

const PROFILES: V9VoiceProfile[] = [
  { id: 'p_default', name: '千问语音', model: 'qwen3-tts-flash', voice: 'Cherry', languageType: 'Chinese', createdAt: null },
  { id: 'p_male', name: '男声播报', model: 'qwen3-tts-flash', voice: 'Ethan', languageType: 'Chinese', createdAt: null },
];

const CONFIG: V9VoiceConfig = {
  enabled: false,
  mode: 'all',
  threshold: 80,
  hideText: false,
  provider: 'dashscope',
  region: 'beijing',
  apiKeySet: false,
  endpoint: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  savedAt: null,
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
  timeoutMs: 15000,
  activeProfileId: 'p_default',
  profiles: PROFILES,
  voices: [
    { id: 'Cherry', label: 'Cherry（女声）' },
    { id: 'Ethan', label: 'Ethan（男声）' },
  ],
};

function makeSource(overrides: Partial<V9VoiceSource> = {}): V9VoiceSource {
  return {
    loadConfig: jest.fn().mockResolvedValue(CONFIG),
    saveConfig: jest.fn().mockImplementation(async (patch) => ({ ...CONFIG, ...patch }) as V9VoiceConfig),
    addProfile: jest.fn().mockImplementation(async (input) => ({
      ...CONFIG,
      profiles: [
        ...CONFIG.profiles,
        {
          id: 'p_new',
          name: input.name || '新模型',
          model: input.model,
          voice: input.voice,
          languageType: 'Chinese',
          createdAt: null,
        },
      ],
    }) as V9VoiceConfig),
    updateProfile: jest.fn().mockImplementation(async (id, patch) => ({
      ...CONFIG,
      profiles: CONFIG.profiles.map(profile => (profile.id === id ? { ...profile, ...patch } : profile)),
    }) as V9VoiceConfig),
    removeProfile: jest.fn().mockImplementation(async (id) => ({
      ...CONFIG,
      profiles: CONFIG.profiles.filter(profile => profile.id !== id),
    }) as V9VoiceConfig),
    synthesize: jest.fn().mockResolvedValue({ url: '/voice/audio/a.wav', cached: false, characters: 2, model: 'qwen3-tts-flash', voice: 'Cherry' }),
    test: jest.fn().mockResolvedValue({ url: '/voice/audio/test.wav', cached: false, characters: 8, model: 'qwen3-tts-flash', voice: 'Cherry' }),
    audioSource: jest.fn((path: string) => ({ uri: `http://api${path}`, headers: { Authorization: 'Bearer test' } })),
    connect: jest.fn().mockResolvedValue({ ok: true, endpoint: CONFIG.endpoint, elapsedMs: 321 }),
    ...overrides,
  };
}

function wrap(node: React.ReactNode) {
  return render(<V9Provider>{node}<V9Toast /></V9Provider>);
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
  mockPlay.mockClear();
  mockPause.mockClear();
  mockReplace.mockClear();
  mockStatusPlaying = false;
});

afterEach(() => jest.restoreAllMocks());

describe('v9 语音设置页', () => {
  async function ready(source: V9VoiceSource) {
    const utils = await wrap(<VoicePage onBack={jest.fn()} voiceSource={source} />);
    await waitFor(() => expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy());
    return utils;
  }

  it('加载真实配置并在顶部保存开关', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:enabled'));

    await waitFor(() => expect(source.saveConfig).toHaveBeenCalledWith({ enabled: true }));
  });

  it('朗读模式与阈值收在高级里，展开后可改', async () => {
    const source = makeSource();
    const utils = await ready(source);

    // 默认收起：主界面只有开关、通用配置和模型列表。
    expect(utils.queryByTestId('settings:voice:mode')).toBeNull();
    await fireEvent.press(utils.getByTestId('settings:voice:advanced-toggle'));
    await fireEvent.press(utils.getByText('智能混合'));

    const input = utils.getByTestId('settings:voice:threshold');
    expect(input.props.value).toBe('80');
    await fireEvent.changeText(input, '60');
    await fireEvent(input, 'endEditing');

    await waitFor(() => expect(source.saveConfig).toHaveBeenCalledWith({ threshold: 60 }));
  });

  it('试听调用 test 接口并播放音频', async () => {
    const source = makeSource();
    const utils = await ready(source);
    await fireEvent.press(utils.getByTestId('settings:voice:profile-play:p_default'));

    await waitFor(() => expect(source.test).toHaveBeenCalledWith(undefined, 'p_default'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith(expect.objectContaining({
      uri: 'http://api/voice/audio/test.wav',
      headers: expect.any(Object),
    })));
    expect(mockPlay).toHaveBeenCalled();
  });

  it('同一句重复试听（缓存命中、URL 不变）仍会重新播放', async () => {
    const source = makeSource({
      test: jest.fn().mockImplementation(async () => ({
        url: '/voice/audio/same.wav',
        cached: true,
        characters: 8,
        model: 'qwen3-tts-flash',
        voice: 'Cherry',
      })),
    });
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:profile-play:p_default'));
    await waitFor(() => expect(mockPlay).toHaveBeenCalledTimes(1));
    await fireEvent.press(utils.getByTestId('settings:voice:profile-play:p_default'));
    await waitFor(() => expect(mockPlay).toHaveBeenCalledTimes(2));
  });

  it('点另一条档案即切换，两条都还在列表里', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:profile:p_male'));

    await waitFor(() => expect(source.saveConfig).toHaveBeenCalledWith({ activeProfileId: 'p_male' }));
    expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy();
    expect(utils.getByTestId('settings:voice:profile:p_male')).toBeTruthy();
    // 页面上只保留一个配置入口：列表里不再有「添加模型」。
    expect(utils.queryByTestId('settings:voice:profile-add')).toBeNull();
  });

  it('添加模型走 addProfile，不覆盖原有档案', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:config'));
    await fireEvent.press(utils.getByTestId('settings:voice:profile-add'));
    await fireEvent.changeText(utils.getByTestId('settings:voice:profile-name'), '夜间低沉');
    await fireEvent.changeText(utils.getByTestId('settings:voice:profile-model'), 'qwen3-tts-flash');
    await fireEvent.press(utils.getByTestId('settings:voice:profile-voice:Ethan'));
    await fireEvent.press(utils.getByTestId('settings:voice:profile-save'));

    await waitFor(() => expect(source.addProfile).toHaveBeenCalledWith({
      name: '夜间低沉',
      model: 'qwen3-tts-flash',
      voice: 'Ethan',
    }));
    // 新加的模型直接切成当前使用，不用再点一次。
    await waitFor(() => expect(source.saveConfig).toHaveBeenCalledWith({ activeProfileId: 'p_new' }));
    expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy();
  });

  it('编辑档案走 updateProfile', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:profile-menu:p_male'));
    await fireEvent.changeText(utils.getByTestId('settings:voice:profile-name'), '夜间男声');
    await fireEvent.press(utils.getByTestId('settings:voice:profile-save'));

    await waitFor(() => expect(source.updateProfile).toHaveBeenCalledWith('p_male', {
      name: '夜间男声',
      model: 'qwen3-tts-flash',
      voice: 'Ethan',
    }));
  });

  it('删除档案需要二次确认', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:profile-menu:p_male'));
    await fireEvent.press(utils.getByTestId('settings:voice:profile-delete'));
    expect(source.removeProfile).not.toHaveBeenCalled();

    await fireEvent.press(utils.getByTestId('settings:voice:profile-delete'));
    await waitFor(() => expect(source.removeProfile).toHaveBeenCalledWith('p_male'));
  });

  it('试听指定档案不改变当前激活项', async () => {
    const source = makeSource();
    const utils = await ready(source);

    await fireEvent.press(utils.getByTestId('settings:voice:profile-play:p_male'));

    await waitFor(() => expect(source.test).toHaveBeenCalledWith(undefined, 'p_male'));
    expect(source.saveConfig).not.toHaveBeenCalled();
    expect(utils.getByText(/千问语音 · 使用中/)).toBeTruthy();
  });
});

describe('v9 语音气泡', () => {
  it('播放并从 0 开始，气泡上不再有单条关闭按钮', async () => {
    const utils = await wrap(<VoiceBubble source={{ uri: 'http://api/voice/audio/a.wav', headers: {} }} />);

    expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy();
    expect(utils.getByText('5″')).toBeTruthy();
    expect(utils.queryByTestId('chat:voice-mute')).toBeNull();
    await fireEvent.press(utils.getByTestId('chat:voice-play'));
    expect(mockSeekTo).toHaveBeenCalledWith(0);
    expect(mockPlay).toHaveBeenCalled();
  });

  it('播放中按状态调用暂停', async () => {
    mockStatusPlaying = true;
    const utils = await wrap(<VoiceBubble source={{ uri: 'http://api/voice/audio/a.wav', headers: {} }} />);
    expect(utils.getByLabelText('暂停语音')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('chat:voice-play'));
    expect(mockPause).toHaveBeenCalled();
  });

  it('隐藏文字时消息只显示语音条', async () => {
    const message: V9ChatMessage = {
      id: 'm-voice-1',
      role: 'assistant',
      text: '短句',
      time: '12:00',
      voice: { path: '/voice/audio/a.wav' },
    };
    const utils = await wrap(
      <ChatMessageBubble
        message={message}
        onLongPress={jest.fn()}
        onImagePress={jest.fn()}
        voiceAudioSource={{ uri: 'http://api/voice/audio/a.wav', headers: {} }}
        hideVoiceText
      />
    );

    expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy();
    expect(utils.queryByText('短句')).toBeNull();
  });
});


describe('voice 透传', () => {
  it('parseChatReply 保留服务端 voice 字段', () => {
    const parsed = parseChatReply({
      reply: '短句',
      assistantMessageId: 'm-1',
      voice: { url: '/voice/audio/a.wav', cached: false, characters: 2, model: 'qwen3-tts-flash', voice: 'Cherry' },
    });
    expect(parsed.id).toBe('m-1');
    expect(parsed.voice?.url).toBe('/voice/audio/a.wav');
  });

  it('没有 voice 时正常返回文字', () => {
    expect(parseChatReply({ reply: '长句', assistantMessageId: 'm-2' }).voice).toBeUndefined();
  });

  it('parseChatReply 读取 persisted：false 原样透传，缺省按已落盘', () => {
    expect(parseChatReply({ reply: '未保存', persisted: false }).persisted).toBe(false);
    expect(parseChatReply({ reply: '已保存', persisted: true }).persisted).toBe(true);
    expect(parseChatReply({ reply: '老服务端' }).persisted).toBe(true);
  });

  it('ChatScreen 收到带 voice 的回复会渲染语音气泡', async () => {
    const voiceSource = makeSource();
    const chatSource: V9ChatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      uploadImage: jest.fn().mockResolvedValue('img-1'),
      send: jest.fn().mockResolvedValue({
        id: 'm-live-voice',
        text: '短句',
        voice: { url: '/voice/audio/live.wav', cached: false, characters: 2, model: 'qwen3-tts-flash', voice: 'Cherry' },
      }),
      newSession: jest.fn().mockResolvedValue('s-live'),
      latestSessionId: jest.fn().mockResolvedValue(null),
    };
    const utils = await wrap(<ChatScreen chatSource={chatSource} voiceSource={voiceSource} />);

    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(chatSource.send).toHaveBeenCalled());
    await waitFor(() => expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy());
    expect(voiceSource.audioSource).toHaveBeenCalledWith('/voice/audio/live.wav');

    const message = utils.getByTestId('chat:message:m-live-voice');
    await fireEvent(message, 'longPress');
    expect(utils.getByText('转成文字')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('chat:message-action:voice-toggle'));
    await waitFor(() => expect(utils.queryByTestId('chat:voice-bubble')).toBeNull());

    await fireEvent(utils.getByTestId('chat:message:m-live-voice'), 'longPress');
    expect(utils.getByText('转回语音')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('chat:message-action:voice-toggle'));
    await waitFor(() => expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy());
  });
});


describe('语音 Key 与端点', () => {
  it('在通用配置弹层里保存 Key 和端点，并在卡片上显示已保存', async () => {
    const source = makeSource({
      saveConfig: jest.fn().mockImplementation(async (patch) => ({
        ...CONFIG,
        ...patch,
        apiKeySet: Boolean(patch.apiKey) || CONFIG.apiKeySet,
        savedAt: '2026-12-04T10:00:00.000Z',
      }) as V9VoiceConfig),
    });
    const utils = await wrap(<VoicePage onBack={jest.fn()} voiceSource={source} />);
    await waitFor(() => expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('settings:voice:config'));
    await fireEvent.changeText(utils.getByTestId('settings:voice:api-key'), '  sk-test  ');
    await fireEvent.changeText(utils.getByTestId('settings:voice:endpoint'), ' https://example.test/tts ');
    await fireEvent.press(utils.getByTestId('settings:voice:save'));

    await waitFor(() => expect(source.saveConfig).toHaveBeenCalledWith({
      apiKey: 'sk-test',
      endpoint: 'https://example.test/tts',
    }));
    await waitFor(() => expect(utils.getByTestId('settings:voice:key-state').props.children).toBe('已保存'));
  });

  it('测试连接按钮显示连通性结果', async () => {
    const source = makeSource({
      connect: jest.fn().mockResolvedValue({ ok: true, endpoint: CONFIG.endpoint, elapsedMs: 456 }),
    });
    const utils = await wrap(<VoicePage onBack={jest.fn()} voiceSource={source} />);
    await waitFor(() => expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('settings:voice:connect'));

    await waitFor(() => expect(source.connect).toHaveBeenCalled());
    await waitFor(() => expect(utils.getByText(/连接正常 · 456ms/)).toBeTruthy());
  });
});

describe('语音状态跨页面保留', () => {
  it('切换页面后返回，语音气泡仍是语音而不是文本', async () => {
    function Host() {
      const [visible, setVisible] = React.useState(true);
      return (
        <>
          {visible && <ChatScreen chatSource={chatSource} voiceSource={voiceSource} />}
          <Pressable testID="host:hide" onPress={() => setVisible(false)} />
          <Pressable testID="host:show" onPress={() => setVisible(true)} />
        </>
      );
    }
    const voiceSource = makeSource();
    const chatSource: V9ChatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      uploadImage: jest.fn().mockResolvedValue('img-1'),
      send: jest.fn().mockResolvedValue({
        id: 'm-persist-voice',
        text: '短句',
        voice: { url: '/voice/audio/persist.wav', cached: false, characters: 2, model: 'qwen3-tts-flash', voice: 'Cherry' },
      }),
      newSession: jest.fn().mockResolvedValue('s-live'),
      latestSessionId: jest.fn().mockResolvedValue(null),
    };
    const utils = await wrap(<Host />);

    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await waitFor(() => expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('host:hide'));
    await fireEvent.press(utils.getByTestId('host:show'));
    await waitFor(() => expect(utils.getByTestId('chat:voice-bubble')).toBeTruthy());
  });
});

describe('v9 契约修复（P3-2 / P3-3 / P3-4）', () => {
  it('parseChatReply 把 429 的 code/status 保留为 ApiError', () => {
    let caught: unknown = null;
    try {
      parseChatReply({ error: '请求太频繁', code: 'rate_limit', status: 429 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: 429, code: 'rate_limit', message: '请求太频繁' });
  });

  it('parseChatReply 消费服务端分段 replies', () => {
    const parsed = parseChatReply({
      reply: '整段文本',
      assistantMessageId: 'm-root',
      persisted: true,
      replies: [
        { id: 'seg-1', content: '第一段' },
        { id: 'seg-2', content: '第二段' },
      ],
    });
    expect(parsed.replies?.map(item => item.id)).toEqual(['seg-1', 'seg-2']);
    expect(parsed.replies?.map(item => item.text)).toEqual(['第一段', '第二段']);
  });

  it('ChatScreen 把 replies 渲染为多个气泡，语音只在最后一格', async () => {
    const voiceSource = makeSource();
    const chatSource: V9ChatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      uploadImage: jest.fn().mockResolvedValue('img-1'),
      send: jest.fn().mockResolvedValue({
        id: 'm-root',
        text: '整段文本',
        replies: [
          { id: 'seg-1', text: '第一段' },
          { id: 'seg-2', text: '第二段' },
        ],
        voice: { url: '/voice/audio/multi.wav', cached: false, characters: 2, model: 'qwen3-tts-flash', voice: 'Cherry' },
      }),
      newSession: jest.fn().mockResolvedValue('s-live'),
      latestSessionId: jest.fn().mockResolvedValue(null),
    };
    const utils = await wrap(<ChatScreen chatSource={chatSource} voiceSource={voiceSource} />);
    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(utils.getByTestId('chat:message:seg-1')).toBeTruthy());
    expect(utils.getByTestId('chat:message:seg-2')).toBeTruthy();
    expect(utils.queryByTestId('chat:message:m-root')).toBeNull();
    expect(voiceSource.audioSource).toHaveBeenCalledWith('/voice/audio/multi.wav');
  });

  it('ChatScreen 429 显示可执行提示而不是固定文案', async () => {
    const voiceSource = makeSource();
    const chatSource: V9ChatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      uploadImage: jest.fn().mockResolvedValue('img-1'),
      send: jest.fn().mockRejectedValue(
        new ApiError('请求太频繁', { status: 429, code: 'rate_limit' })
      ),
      newSession: jest.fn().mockResolvedValue('s-live'),
      latestSessionId: jest.fn().mockResolvedValue(null),
    };
    const utils = await wrap(<ChatScreen chatSource={chatSource} voiceSource={voiceSource} />);
    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(utils.getAllByText(/服务商侧限流了/).length).toBeGreaterThan(0));
  });
});

describe('v9 语音保存失败恢复（阶段 4）', () => {
  it('保存失败恢复已确认音色，并可重选同一项（B25）', async () => {
    let fail = true;
    const saveConfig = jest.fn(async (patch: Partial<V9VoiceConfig>) => {
      if (fail) throw new Error('offline');
      return { ...CONFIG, ...patch } as V9VoiceConfig;
    });
    const source = makeSource({ saveConfig });
    const utils = await wrap(<VoicePage onBack={jest.fn()} voiceSource={source} />);
    await waitFor(() => expect(utils.getByTestId('settings:voice:profile:p_default')).toBeTruthy());

    await act(async () => {
      await fireEvent.press(utils.getByTestId('settings:voice:profile:p_male'));
    });
    await waitFor(() => expect(utils.getByText('设置保存失败')).toBeTruthy());
    // 失败后界面必须停留在服务端已确认的配置，不能显示成已切换。
    expect(utils.getByText(/千问语音 · 使用中/)).toBeTruthy();
    expect(utils.queryByText(/男声播报 · 使用中/)).toBeNull();

    // 同一项可以再次点击重试，成功后只保留一个「使用中」。
    fail = false;
    await act(async () => {
      await fireEvent.press(utils.getByTestId('settings:voice:profile:p_male'));
    });
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(2));
    expect(utils.getByText(/男声播报 · 使用中/)).toBeTruthy();
    expect(utils.queryByText(/千问语音 · 使用中/)).toBeNull();
  });
});
