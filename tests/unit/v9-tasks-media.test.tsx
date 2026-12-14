import React from 'react';
import { Animated, Platform } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9AgentResultEvent, V9ChatSource } from '../../app/v9/backend/types';

jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
);

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));

jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));

import * as DocumentPicker from 'expo-document-picker';
import { readAsStringAsync } from 'expo-file-system/legacy';

const FILE_ASSET = {
  uri: 'file:///tmp/report.pdf',
  mimeType: 'application/pdf',
  name: 'report.pdf',
  size: 2048,
};

function makeChatSource(overrides: Partial<V9ChatSource> = {}): V9ChatSource {
  return {
    loadHistory: jest.fn().mockResolvedValue([]),
    loadHistoryPage: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
    uploadImage: jest.fn().mockResolvedValue('img-1'),
    send: jest.fn().mockResolvedValue({ id: 'm-live-1', text: '好的' }),
    newSession: jest.fn().mockResolvedValue('s-live'),
    latestSessionId: jest.fn().mockResolvedValue(null),
    ...overrides,
  };
}

function wrap(node: React.ReactNode) {
  return render(
    <V9Provider>
      {node}
      <V9Toast />
    </V9Provider>,
  );
}

type RenderedUtils = Awaited<ReturnType<typeof wrap>>;

async function pickFile(utils: RenderedUtils) {
  await fireEvent.press(utils.getByTestId('chat:attach-button'));
  await fireEvent.press(utils.getByTestId('chat:attach-action:file'));
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Animated, 'timing').mockImplementation(
    () =>
      ({
        start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
        stop: () => undefined,
        reset: () => undefined,
      }) as ReturnType<typeof Animated.timing>,
  );
  (DocumentPicker.getDocumentAsync as unknown as jest.Mock).mockResolvedValue({
    canceled: false,
    assets: [FILE_ASSET],
  });
  (readAsStringAsync as unknown as jest.Mock).mockResolvedValue('aGVsbG8=');
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { useV9 } from '../../app/v9/V9Provider';
jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  launchImageLibraryAsync: jest.fn(async () => ({
    assets: [{ uri: 'file:///tmp/example.jpg', type: 'image' }],
  })),
}));
const press = (u: RenderedUtils, id: string) => fireEvent.press(u.getByTestId(id));
const task = (id: string) => ({ id, title: id, agent: 'review', status: 'running', badge: 'R' });
it('clicking B must cancel B', async () => {
  const cancel = jest.fn().mockResolvedValue(undefined);
  const s = { listActive: async () => [task('A'), task('B')], listDone: async () => [], cancel };
  const u = await wrap(<TasksScreen taskSource={s} />);
  await press(u, 'tasks:running-task:B');
  await press(u, 'tasks:task-stop');
  expect(cancel).toHaveBeenCalledWith('B');
});
let state: ReturnType<typeof useV9>;
function Capture() {
  state = useV9();
  return null;
}
it('last task finishes while detail open', async () => {
  let push: (events: V9AgentResultEvent[]) => void = jest.fn();
  const s = {
    listActive: async () => [task('A')],
    listDone: async () => [],
    cancel: jest.fn(),
    subscribeResults: async (f: typeof push) => {
      push = f;
    },
  };
  const u = await wrap(
    <>
      <Capture />
      <TasksScreen taskSource={s} />
    </>,
  );
  await press(u, 'tasks:running-task');
  await act(async () => {
    push([{ taskId: 'A', type: 'result', summary: 'ok' }]);
  });
  expect(u.queryByTestId('tasks:task-detail')).toBeNull();
  expect(state.overlayOpen).toBe(false);
});
it('image-only forwards upload id', async () => {
  const s = makeChatSource();
  const u = await wrap(<ChatScreen chatSource={s} />);
  await press(u, 'chat:attach-button');
  await press(u, 'chat:attach-action:image');
  expect(s.uploadImage).toHaveBeenCalledTimes(1);
  await press(u, 'chat:send-button');
  expect((s.send as jest.Mock).mock.calls[0]?.[2]).toEqual(['img-1']);
});
it('sticker retry must preserve sticker', async () => {
  const s = makeChatSource({
    listStickers: async () => [{ id: 's1', name: 'sample', imageUrl: 'https://example.invalid/sample' }],
    sendSticker: jest.fn().mockRejectedValue(Error('offline')),
  });
  const u = await wrap(<ChatScreen chatSource={s} />);
  await press(u, 'chat:attach-button');
  await press(u, 'chat:sticker-entry');
  await press(u, 'chat:sticker:s1');
  expect(s.sendSticker).toHaveBeenCalledTimes(1);
  await fireEvent.press(u.getByTestId(/chat:retry:/));
  expect(s.sendSticker).toHaveBeenCalledTimes(2);
  expect((s.sendSticker as jest.Mock).mock.calls[1]).toEqual((s.sendSticker as jest.Mock).mock.calls[0]);
});

import { WorkspaceFilesScreen } from '../../app/v9/screens/WorkspaceFilesScreen';
it('PDF should be openable even if text preview is unsupported', async () => {
  const s = {
    list: async () => [
      { id: 'sample.pdf', type: 'FILE' as const, title: 'sample.pdf', size: '4KB', date: 'today' },
    ],
    read: jest.fn().mockRejectedValue({ status: 415, code: 'workspace_not_text' }),
    open: jest.fn().mockResolvedValue(undefined),
  };
  const u = await wrap(<WorkspaceFilesScreen fileSource={s} />);
  await press(u, 'files:file-card:sample.pdf');
  expect(s.open).toHaveBeenCalled();
});
it('done list outage should not erase unrelated running tasks', async () => {
  const s = {
    listActive: async () => [task('A')],
    listDone: async () => {
      throw Error('offline');
    },
    cancel: jest.fn(),
  };
  const u = await wrap(
    <TasksScreen taskSource={s} approvalSource={{ listPending: async () => [], decide: jest.fn() }} />,
  );
  expect(u.queryByTestId('tasks:running-task') !== null).toBe(true);
});
import * as Pick from 'expo-image-picker';
it('finishing one video must not cancel the second video poll', async () => {
  let n = 0,
    slow = 0;
  const s = makeChatSource({
    uploadVideo: jest.fn(async () => String(++n)),
    getVideoJob: jest.fn(async (id) => ({
      id,
      status: id === '2' && ++slow === 1 ? 'analyzing' : 'done',
      error: null,
    })),
    getVideoTimeline: jest.fn(async () => ({
      timeline: [{ start: 1, end: 2, text: 'sample video' }],
      partial: false,
    })),
  });
  const u = await wrap(<ChatScreen chatSource={s} />);
  for (const i of [1, 2]) {
    (Pick.launchImageLibraryAsync as jest.Mock).mockResolvedValueOnce({
      assets: [
        {
          type: 'video',
          uri: 'file:///tmp/' + i + '.mp4',
          fileName: i + '.mp4',
          duration: 3000,
          fileSize: 1024,
        },
      ],
    });
    await press(u, 'chat:attach-button');
    await press(u, 'chat:attach-action:image');
  }
  expect(s.uploadVideo).toHaveBeenCalledTimes(2);
  await press(u, 'chat:send-button');
  for (let i = 0; i < 4; i++)
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
  expect(s.getVideoTimeline).toHaveBeenCalledTimes(2);
  expect(s.send).toHaveBeenCalledTimes(1);
});

it('live task details use actual status and hide demo schedules', async () => {
  const s = { listActive: async () => [task('A')], listDone: async () => [], cancel: jest.fn() };
  const u = await wrap(<TasksScreen taskSource={s} />);
  expect(u.queryByTestId('tasks:scheduled-task')).toBeNull();
  await press(u, 'tasks:running-task');
  expect(u.getByText('running')).toBeTruthy();
  expect(u.queryByText('检查输入区')).toBeNull();
});
it('web uploads real image and document data without demo thumbnails', async () => {
  const originalReader = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  const original = Platform.OS;
  try {
    Object.defineProperty(globalThis, 'FileReader', {
      configurable: true,
      value: class {
        result = 'data:application/octet-stream;base64,YWJj';
        onload?: () => void;
        readAsDataURL() { this.onload?.(); }
      },
    });
    const s = makeChatSource({ uploadFile: jest.fn().mockResolvedValue({ id: 'doc1' }) });
    const u = await wrap(<ChatScreen chatSource={s} />);
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    (Pick.launchImageLibraryAsync as jest.Mock).mockResolvedValueOnce({
      assets: [{ type: 'image', uri: 'blob:photo', fileName: 'a.jpg', file: {} }],
    });
    await press(u, 'chat:attach-button');
    expect(u.queryByTestId(/^chat:recent-image:/)).toBeNull();
    await press(u, 'chat:attach-action:image');
    expect(s.uploadImage).toHaveBeenCalledWith('data:image/jpeg;base64,YWJj', 'a.jpg');
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({
      assets: [{ ...FILE_ASSET, file: {} }],
    });
    await pickFile(u);
    expect(s.uploadFile).toHaveBeenCalledWith('data:application/pdf;base64,YWJj', 'report.pdf');
    await press(u, 'chat:send-button');
    expect((s.send as jest.Mock).mock.calls[0][6].fileIds).toEqual(['doc1']);
  } finally {
    if (originalReader) Object.defineProperty(globalThis, 'FileReader', originalReader);
    else Reflect.deleteProperty(globalThis, 'FileReader');
    Object.defineProperty(Platform, 'OS', { configurable: true, value: original });
  }
});
