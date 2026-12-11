// expo-audio 在 Node/Jest 下会触碰原生模块；UI 测试统一用轻量桩。
export function useAudioPlayer() {
  return {
    play: jest.fn(),
    pause: jest.fn(),
    replace: jest.fn(),
    remove: jest.fn(),
    seekTo: jest.fn(),
    duration: 5,
    currentTime: 0,
  };
}

export function useAudioPlayerStatus() {
  return {
    playing: false,
    duration: 5,
    isLoaded: true,
    didJustFinish: false,
    currentTime: 0,
  };
}

export const RecordingPresets = {
  HIGH_QUALITY: { extension: '.m4a', sampleRate: 44100, numberOfChannels: 2 },
};

export function useAudioRecorder() {
  return {
    prepareToRecordAsync: jest.fn().mockResolvedValue(undefined),
    record: jest.fn(),
    stop: jest.fn().mockResolvedValue(undefined),
    pause: jest.fn(),
    getStatus: jest.fn(() => ({ metering: -60, isRecording: false, durationMillis: 0 })),
    isRecording: false,
    uri: null as string | null,
    currentTime: 0,
  };
}

export async function requestRecordingPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function getRecordingPermissionsAsync() {
  return { granted: true, status: 'granted' };
}

export async function setAudioModeAsync() {
  return undefined;
}

// 实时通话用：PCM 采集流。测试里不真的开麦，只保证 hook 能拿到 start/stop。
export function useAudioStream(_options: { onBuffer?: (buffer: unknown) => void } = {}) {
  return {
    stream: {
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn(),
      sampleRate: 16000,
      channels: 1,
      isStreaming: false,
    },
    isStreaming: false,
  };
}
