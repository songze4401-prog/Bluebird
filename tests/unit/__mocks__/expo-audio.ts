// expo-audio 在 Node/Jest 下会触碰原生模块；UI 测试统一用轻量桩。
export function useAudioPlayer() {
  return {
    play: jest.fn(),
    pause: jest.fn(),
    replace: jest.fn(),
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
