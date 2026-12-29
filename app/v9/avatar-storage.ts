import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const AVATAR_URI_STORAGE_KEY = 'bluebird.v9.avatar.uri.v1';
const AVATAR_DIRECTORY_NAME = 'avatars';
const PERSISTENT_FILE_PLATFORMS = new Set(['android', 'ios']);
let avatarFileSequence = 0;

function supportsPersistentAvatarFiles(): boolean {
  return PERSISTENT_FILE_PLATFORMS.has(Platform.OS);
}

function getAvatarDirectory(): Directory {
  return new Directory(Paths.document, AVATAR_DIRECTORY_NAME);
}

function isOwnedAvatarFile(uri: string, directory: Directory): boolean {
  const prefix = `${directory.uri.replace(/\/+$/, '')}/`;
  return uri.startsWith(prefix);
}

function fileExtension(uri: string): string {
  const path = uri.split(/[?#]/, 1)[0] ?? uri;
  const extension = path.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase();
  if (!extension) return '.jpg';
  return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif'].includes(extension)
    ? `.${extension}`
    : '.jpg';
}

function deleteOwnedAvatarFile(uri: string | null, directory: Directory): void {
  if (!uri || !isOwnedAvatarFile(uri, directory)) return;
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // A stale file should not prevent the avatar preference from being updated.
  }
}

/** Copies a picked image into app-owned document storage before returning its durable URI. */
export async function persistAvatarImage(uri: string): Promise<string> {
  if (!supportsPersistentAvatarFiles()) return uri;

  const directory = getAvatarDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const previousUri = await AsyncStorage.getItem(AVATAR_URI_STORAGE_KEY);
  avatarFileSequence += 1;
  const destination = new File(
    directory,
    `avatar-${Date.now()}-${avatarFileSequence}${fileExtension(uri)}`
  );

  try {
    await new File(uri).copy(destination);
    await AsyncStorage.setItem(AVATAR_URI_STORAGE_KEY, destination.uri);
  } catch (error) {
    deleteOwnedAvatarFile(destination.uri, directory);
    throw error;
  }

  if (previousUri !== destination.uri) deleteOwnedAvatarFile(previousUri, directory);
  return destination.uri;
}

/** Returns the saved avatar only while its app-owned image file is still available. */
export async function restoreAvatarImage(): Promise<string | null> {
  if (!supportsPersistentAvatarFiles()) return null;

  const storedUri = await AsyncStorage.getItem(AVATAR_URI_STORAGE_KEY);
  if (!storedUri) return null;

  const directory = getAvatarDirectory();
  if (!isOwnedAvatarFile(storedUri, directory)) {
    await AsyncStorage.removeItem(AVATAR_URI_STORAGE_KEY);
    return null;
  }

  try {
    if (new File(storedUri).exists) return storedUri;
  } catch {
    // Treat inaccessible files as stale state and fall through to remove the key.
  }
  await AsyncStorage.removeItem(AVATAR_URI_STORAGE_KEY);
  return null;
}

/** Removes both the saved URI and the app-owned image file, if present. */
export async function clearAvatarImage(): Promise<null> {
  if (!supportsPersistentAvatarFiles()) return null;

  const storedUri = await AsyncStorage.getItem(AVATAR_URI_STORAGE_KEY);
  await AsyncStorage.removeItem(AVATAR_URI_STORAGE_KEY);
  deleteOwnedAvatarFile(storedUri, getAvatarDirectory());
  return null;
}
