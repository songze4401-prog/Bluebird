import { Platform } from 'react-native';

import type { V9ServerConnectionSource } from '../../app/v9/backend/types';
import { approveCleartextApiBaseUrl } from '../api/runtime-config';
import { canUseCleartextServerInCurrentBuild } from '../api/server-connection-policy';
import {
  disconnectServer,
  getSavedServerConnection,
  normalizeServerBaseUrl,
  saveServerConnection,
  testServerConnection,
} from '../api/server-connection';

export function createServerConnectionSource(): V9ServerConnectionSource | undefined {
  if (Platform.OS !== 'android') return undefined;
  return {
    getSaved: getSavedServerConnection,
    normalizeUrl: normalizeServerBaseUrl,
    canUseCleartext: canUseCleartextServerInCurrentBuild,
    authorizeCleartext: (baseUrl) => approveCleartextApiBaseUrl(normalizeServerBaseUrl(baseUrl)),
    test: testServerConnection,
    save: saveServerConnection,
    disconnect: disconnectServer,
  };
}
