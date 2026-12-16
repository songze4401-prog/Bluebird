import React from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { Platform } from 'react-native';
import type { ImageSourcePropType } from 'react-native';

import { ChatAttachmentSheet } from '../../components/chat/ChatAttachmentSheet';
import { ChatAttachPopover } from '../../desktop/chat/ChatAttachPopover';
import type { DesktopPermissionMode } from '../../desktop/chat/ChatComposerPanels';
import { ChatHistoryDrawer } from '../../components/chat/ChatHistoryDrawer';
import { ChatImagePreview } from '../../components/chat/ChatImagePreview';
import { ChatMessageActionsSheet } from '../../components/chat/ChatMessageActionsSheet';
import { ChatMockKeyboard } from '../../components/chat/ChatMockKeyboard';
import { ChatRecallConfirmSheet } from '../../components/chat/ChatRecallConfirmSheet';
import { CallScreen } from '../../components/call/CallScreen';
import { OfficeComposeSheet } from '../../components/chat/OfficeComposeSheet';
import type {
  V9CallSource,
  V9ChatSource,
  V9ContextUsageView,
  V9HistorySource,
  V9OfficeFileFormat,
  V9OfficeSource,
  V9OfficeTemplate,
  V9Sticker,
  V9VoiceSource,
} from '../../backend/types';
import type { V9ChatMessage } from '../../data/chat-mock';
import type { V9MainPageId } from '../../navigation';
import type { V9Model } from '../../data/settings-mock';
import type { ChatOverlay } from './chatTypes';

/**
 * 聊天页的全部浮层：附件面板、历史抽屉、通话、消息操作、撤回、图片预览与假键盘。
 * 只负责渲染，状态与业务动作仍由聊天页持有。
 */
export function ChatOverlays({
  overlay,
  setOverlay,
  desktop,
  keyboardOpen,
  setKeyboardOpen,
  desktopComposerBottom,
  onAttach,
  stickers,
  showStickers,
  setShowStickers,
  openStickers,
  selectSticker,
  models,
  chatModel,
  setChatModel,
  permissionMode,
  setPermissionMode,
  chatSource,
  contextUsage,
  onRefreshContext,
  onSetContextLimit,
  officeEnabled,
  officeFormats,
  officeComposeOpen,
  setOfficeComposeOpen,
  submitOfficeCompose,
  officeSource,
  historyDrawerOpen,
  historySource,
  onCloseHistory,
  onHistorySelect,
  onHistoryDelete,
  callSource,
  voiceSource,
  callSessionId,
  selectedMessage,
  onCopy,
  onFavorite,
  onRecall,
  onShare,
  onHide,
  onToggleVoice,
  preview,
  confirmRecall,
  showToast,
  setView,
}: {
  overlay: ChatOverlay;
  setOverlay: (value: ChatOverlay) => void;
  desktop: boolean;
  keyboardOpen: boolean;
  setKeyboardOpen: (open: boolean) => void;
  desktopComposerBottom: number;
  onAttach: (value: '拍照' | '相册' | '文件') => void | Promise<void>;
  stickers: V9Sticker[];
  showStickers: boolean;
  setShowStickers: Dispatch<SetStateAction<boolean>>;
  openStickers: () => void;
  selectSticker: (sticker: V9Sticker) => void;
  models: V9Model[];
  chatModel: { providerId?: string; modelId: string } | null;
  setChatModel: Dispatch<SetStateAction<{ providerId?: string; modelId: string } | null>>;
  permissionMode: DesktopPermissionMode;
  setPermissionMode: Dispatch<SetStateAction<DesktopPermissionMode>>;
  chatSource?: V9ChatSource;
  contextUsage: V9ContextUsageView | null | undefined;
  onRefreshContext: () => void;
  onSetContextLimit?: (tokens: number | null) => void;
  officeEnabled: boolean;
  officeFormats: string[];
  officeComposeOpen: boolean;
  setOfficeComposeOpen: Dispatch<SetStateAction<boolean>>;
  submitOfficeCompose: (input: {
    goal: string;
    files: {
      name: string;
      format: V9OfficeFileFormat;
      template?: V9OfficeTemplate;
      sourceId?: string;
    }[];
    clientMessageId: string;
  }) => Promise<boolean>;
  officeSource?: V9OfficeSource;
  historyDrawerOpen: boolean;
  historySource?: V9HistorySource;
  onCloseHistory: () => void;
  onHistorySelect: (id: string, title: string) => void;
  onHistoryDelete: (id: string, title: string) => Promise<boolean>;
  callSource?: V9CallSource;
  voiceSource?: V9VoiceSource;
  callSessionId: string;
  selectedMessage: V9ChatMessage | null;
  onCopy: () => void;
  onFavorite: () => void;
  onRecall: () => void;
  onShare: () => void;
  onHide: () => void;
  onToggleVoice: () => void;
  preview: { source: ImageSourcePropType; name: string } | null;
  confirmRecall: () => void;
  showToast: (message: string) => void;
  setView: (view: V9MainPageId) => void;
}) {
  return (
    <>
      {keyboardOpen && overlay === null && Platform.OS === 'web' && !desktop && (
        <ChatMockKeyboard onDismiss={() => setKeyboardOpen(false)} />
      )}
      {overlay === 'attach' && (desktop ? (
        <ChatAttachPopover
          bottomOffset={desktopComposerBottom}
          onClose={() => { setOverlay(null); setShowStickers(false); }}
          onAttach={onAttach}
          stickers={stickers}
          showStickers={showStickers}
          onSticker={openStickers}
          onStickerBack={() => setShowStickers(false)}
          onStickerSelect={selectSticker}
          models={models}
          selectedModel={chatModel}
          onSelectModel={(model) => setChatModel({ providerId: model.providerId, modelId: model.id })}
          onConfigureModels={() => {
            setOverlay(null);
            setView('settings');
          }}
          permissionMode={permissionMode}
          onChangePermissionMode={setPermissionMode}
          contextUsage={chatSource?.getContextUsage ? contextUsage : undefined}
          contextModelWindow={
            models.find(
              (model) =>
                model.id === chatModel?.modelId &&
                (model.providerId ?? '') === (chatModel?.providerId ?? '')
            )?.contextWindow ?? null
          }
          onRefreshContext={onRefreshContext}
          onSetContextLimit={onSetContextLimit}
          showOffice={officeEnabled && officeFormats.length > 0}
          onOffice={() => {
            setOverlay(null);
            setOfficeComposeOpen(true);
          }}
        />
      ) : (
        <ChatAttachmentSheet
          onClose={() => { setOverlay(null); setShowStickers(false); }}
          onAttach={onAttach}
          showOffice={officeEnabled && officeFormats.length > 0}
          onOffice={() => {
            setOverlay(null);
            setOfficeComposeOpen(true);
          }}
          onRecent={chatSource ? undefined : (label) => showToast(`已选择 ${label}`)}
          stickers={stickers}
          showStickers={showStickers}
          onSticker={openStickers}
          onStickerBack={() => setShowStickers(false)}
          onStickerSelect={selectSticker}
        />
      ))}
      {officeComposeOpen && officeSource ? (
        <OfficeComposeSheet
          onClose={() => setOfficeComposeOpen(false)}
          onSubmit={submitOfficeCompose}
          formats={officeFormats}
          officeTools={officeEnabled}
        />
      ) : null}
      {!desktop && historyDrawerOpen && (
        <ChatHistoryDrawer
          historySource={historySource}
          onClose={onCloseHistory}
          onSelect={onHistorySelect}
          onDelete={onHistoryDelete}
        />
      )}
      {overlay === 'call' && (
        <CallScreen
          callSource={callSource}
          voiceSource={voiceSource}
          sessionId={callSessionId}
          onClose={() => setOverlay(null)}
        />
      )}
      {overlay === 'message-actions' && selectedMessage && (
        <ChatMessageActionsSheet
          message={selectedMessage}
          onClose={() => setOverlay(null)}
          onCopy={onCopy}
          onFavorite={onFavorite}
          onRecall={onRecall}
          onShare={onShare}
          onHide={onHide}
          onToggleVoice={onToggleVoice}
        />
      )}
      {overlay === 'recall' && (
        <ChatRecallConfirmSheet onCancel={() => setOverlay(null)} onConfirm={confirmRecall} />
      )}
      {overlay === 'image-preview' && preview && (
        <ChatImagePreview source={preview.source} name={preview.name} onClose={() => setOverlay(null)} />
      )}
    </>
  );
}
