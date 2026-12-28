import { createDownloadResumable } from 'expo-file-system/legacy';

import { downloadTaskOfficeFileToCache } from '../../lib/api/office-files';
import { downloadWorkspaceFileToCache } from '../../lib/api/workspace-files';

type MockFile = {
  name: string;
  uri: string;
  delete: jest.Mock;
  move: jest.Mock;
};

const mockFiles: MockFile[] = [];
const mockDirectory = { uri: 'file:///cache', create: jest.fn() };
let mockCancelInFlight: (() => void) | undefined;
const mockDownloadAsync = jest.fn();
const mockCancelAsync = jest.fn();

jest.mock('expo-file-system', () => ({
  File: jest.fn().mockImplementation((directory: { uri: string }, name: string) => {
    const file: MockFile = {
      name,
      uri: `${directory.uri}/${name}`,
      delete: jest.fn(),
      move: jest.fn(async () => undefined),
    };
    mockFiles.push(file);
    return file;
  }),
}));

jest.mock('expo-file-system/legacy', () => ({
  createDownloadResumable: jest.fn(() => ({
    downloadAsync: (...args: unknown[]) => mockDownloadAsync(...args),
    cancelAsync: (...args: unknown[]) => mockCancelAsync(...args),
  })),
}));

jest.mock('../../lib/api/client', () => ({
  apiFetch: jest.fn(),
  TIMEOUTS: { upload: 60_000 },
}));

jest.mock('../../lib/api/runtime-config', () => ({
  getApiBaseUrl: () => 'https://server.example.test',
  getApiToken: () => 'test-token',
  registerApiRequest: (cancel: () => void) => {
    mockCancelInFlight = cancel;
    return jest.fn();
  },
}));

jest.mock('../../lib/api/server-cache', () => ({
  getServerCacheDirectory: async () => mockDirectory,
  getServerCacheFileName: (name: string) => `cache-${name}`,
}));

async function expectCancelledDownloadToRemovePartialFile(download: () => Promise<unknown>): Promise<void> {
  let rejectDownload!: (error: Error) => void;
  mockDownloadAsync.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    rejectDownload = reject;
  }));
  mockCancelAsync.mockImplementationOnce(async () => {
    rejectDownload(Object.assign(new Error('download cancelled'), { name: 'AbortError' }));
  });

  const pending = download();
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
  expect(mockFiles).toHaveLength(2);
  const partial = mockFiles[1];
  expect(partial.name).toContain('.part-');
  expect(mockCancelInFlight).toBeDefined();

  mockCancelInFlight?.();
  await expect(pending).rejects.toThrow('download cancelled');
  expect(mockCancelAsync).toHaveBeenCalledTimes(1);
  expect(partial.delete).toHaveBeenCalledTimes(1);
  expect(partial.move).not.toHaveBeenCalled();
}

beforeEach(() => {
  mockFiles.length = 0;
  mockDirectory.create.mockClear();
  mockCancelInFlight = undefined;
  mockDownloadAsync.mockReset();
  mockCancelAsync.mockReset();
  (createDownloadResumable as unknown as jest.Mock).mockClear();
});

test('服务器切换取消工作区原生下载时删除部分临时文件', async () => {
  await expectCancelledDownloadToRemovePartialFile(() =>
    downloadWorkspaceFileToCache('notes/report.md', 'report.md')
  );
});

test('服务器切换取消办公文件原生下载时删除部分临时文件', async () => {
  await expectCancelledDownloadToRemovePartialFile(() =>
    downloadTaskOfficeFileToCache('task-1', 'file-1', 'report.docx')
  );
});
