/// <reference types="jest" />

import React, { useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, render } from '@testing-library/react-native';
import { Text } from 'react-native';

import { V9Provider, useV9 } from '../../app/v9/V9Provider';

jest.mock('expo-file-system', () => {
  const files = new Set<string>();

  class FakeDirectory {
    uri: string;

    constructor(...parts: (string | { uri: string })[]) {
      const [first, ...rest] = parts;
      const base = typeof first === 'string' ? first : first?.uri ?? '';
      this.uri = rest.reduce<string>(
        (current, part) => `${current.replace(/\/+$/, '')}/${String(part).replace(/^\/+/, '')}`,
        base
      );
    }

    get exists() {
      return true;
    }

    create() {
      return this;
    }
  }

  class FakeFile {
    uri: string;

    constructor(...parts: (string | { uri: string })[]) {
      const [first, ...rest] = parts;
      const base = typeof first === 'string' ? first : first?.uri ?? '';
      this.uri = rest.reduce<string>(
        (current, part) => `${current.replace(/\/+$/, '')}/${String(part).replace(/^\/+/, '')}`,
        base
      );
    }

    get exists() {
      return files.has(this.uri);
    }

    async copy(destination: FakeFile) {
      files.add(destination.uri);
    }

    delete() {
      files.delete(this.uri);
    }
  }

  return {
    Directory: FakeDirectory,
    File: FakeFile,
    Paths: { document: new FakeDirectory('file:///app/documents') },
    __reset: () => files.clear(),
    __hasFile: (uri: string) => files.has(uri),
  };
});

const fileSystemMock = jest.requireMock('expo-file-system') as {
  __reset: () => void;
  __hasFile: (uri: string) => boolean;
};

type AvatarSetter = (uri: string | null) => Promise<void>;

function AvatarHarness({ onReady }: { onReady?: (setter: AvatarSetter) => void }) {
  const { avatarUri, setAvatarUri } = useV9();
  useEffect(() => { onReady?.(setAvatarUri); }, [onReady, setAvatarUri]);
  return <Text testID="avatar-uri">{avatarUri ?? 'none'}</Text>;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  fileSystemMock.__reset();
});

describe('v9 avatar persistence', () => {
  it('copies a selected avatar into app documents and restores it after the provider remounts', async () => {
    let saveAvatar: AvatarSetter | undefined;
    const captureSetter = (setter: AvatarSetter) => { saveAvatar = setter; };
    const firstLaunch = await render(
      <V9Provider>
        <AvatarHarness onReady={captureSetter} />
      </V9Provider>
    );

    await act(async () => {
      await saveAvatar?.('file:///picker-cache/cropped.jpg');
    });

    const savedUri = firstLaunch.getByTestId('avatar-uri').props.children as string;
    expect(savedUri).toMatch(/^file:\/\/\/app\/documents\/avatars\/avatar-/);
    expect(savedUri).not.toBe('file:///picker-cache/cropped.jpg');
    expect(fileSystemMock.__hasFile(savedUri)).toBe(true);

    await firstLaunch.unmount();
    const relaunchedApp = await render(
      <V9Provider>
        <AvatarHarness />
      </V9Provider>
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(relaunchedApp.getByTestId('avatar-uri').props.children).toBe(savedUri);
  });
});
