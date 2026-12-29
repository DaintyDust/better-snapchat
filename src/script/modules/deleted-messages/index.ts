import settings from '@lib/settings';
import Module from '@lib/module';
import { logError } from '@lib/debug';
import storage from '@lib/storage';
import { getSnapchatStore } from '@utils/snapchat';
import styles from './index.scss';

const DELETED_MESSAGE_ATTR = 'deleted-message';
const DELETED_MESSAGE_TOOLBAR_ATTR = 'deleted-message-toolbar';
const UNTINTED_ATTR = 'deleted-message-untinted';
const LABEL_SLOT_ATTR = 'bs-label-slot';
const MEDIA_SLOT_ATTR = 'bs-media-slot';
const UNFRAMED_ATTR = 'bs-unframed';

const CLEAR_HISTORY_CLASS = 'bs-ClearHistory';
const DELETED_ACTION_CLASS = 'bs-DeletedAction';
const TINT_TOGGLE_CLASS = 'bs-TintToggle';
const CLEAR_HISTORY_LABEL_CLASS = 'bs-ClearHistoryLabel';
const CLEAR_HISTORY_LABEL_SLOT_CLASS = 'bs-ClearHistoryLabelSlot';
const RESTORED_MEDIA_CLASS = 'bs-RestoredMedia';

const MESSAGE_ELEMENT_SELECTOR = 'li > div';
const MEDIA_SELECTOR = 'img[src^="blob:"], video[src^="blob:"], video source[src^="blob:"]';

const CLEAR_HISTORY_LABEL = 'Clear history';
const HIDE_TINT_LABEL = 'Hide tint';
const SHOW_TINT_LABEL = 'Show tint';

const EYE_ICON =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2.5 12C4.5 7.5 8 5 12 5C16 5 19.5 7.5 21.5 12C19.5 16.5 16 19 12 19C8 19 4.5 16.5 2.5 12Z" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2.5"/></svg>';
const HISTORY_ICON =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M5.63606 18.3639C9.15077 21.8786 14.8493 21.8786 18.364 18.3639C21.8787 14.8492 21.8787 9.1507 18.364 5.63598C14.8493 2.12126 9.15077 2.12126 5.63606 5.63598C3.87757 7.39447 2.99889 9.6996 3.00002 12.0044L3 13.9999" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M1 11.9999L3 13.9999L5 11.9999" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M11 7.99994L11 12.9999L16 12.9999" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const MAX_STORED_MESSAGES = 500;
const MEDIA_MAX_AGE_MS = 10080 * 60 * 1000;
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const STORAGE_QUOTA_THRESHOLD = 0.8;
const MAX_MEDIA_CAPTURE_ATTEMPTS = 2;
const BROADCAST_CHANNEL_NAME = 'web-client-cache-sync';
const CHAT_CONTENT_TYPE = 2;
const DELETED_CONTENT_TYPE = 7;
const MEDIA_EVENTS = ['load', 'loadeddata', 'error'] as const;

const DB_NAME = 'web-client-cache';
const LEGACY_DB_NAME = 'bettersnap';
const DB_VERSION = 1;
const MESSAGES_STORE = 'deletedMessages';
const MEDIA_STORE = 'deletedMessageMedia';
const LEGACY_STORAGE_KEY = 'deleted_messages';

interface SnapchatStore {
  getState: () => any;
  setState: (state: any) => void;
  subscribe: (selector: (state: any) => any, listener: (value: any) => void) => () => void;
}

interface StoredMessageRecord {
  id: string;
  conversationId: string;
  stableId: string;
  deletedAt: number;
  message?: any;
  messageContent?: any;
  tintHidden?: boolean;
}

interface StoredMediaRecord {
  id: string;
  conversationId: string;
  stableId: string;
  blobs: Blob[];
  savedAt: number;
}

interface CachedMedia {
  url: string;
  isVideo: boolean;
}

let store: SnapchatStore | null = null;
let storeUnsubscribe: (() => void) | null = null;
let retryTimeout: number | null = null;
let sessionId = 0;

const storedRecordsByConversation = new Map<string, Map<string, StoredMessageRecord>>();
const restoredMessagesByConversation = new Map<string, Map<any, any>>();
const restoredMessageKeys = new Set<string>();
const originalMessages = new Map<string, any>();
const previousMessagesByConversation = new Map<string, Map<any, any>>();
const pendingMessageElements = new Set<Element>();
const inFlightMediaCaptures = new Set<string>();
const mediaCaptureFailures = new Map<string, number>();
const mediaUrlCache = new Map<string, CachedMedia[] | null>();

let styleElement: HTMLStyleElement | null = null;
let mutationObserver: MutationObserver | null = null;
let broadcastChannel: BroadcastChannel | null = null;
let rafScheduled = false;
let fullRescanRequested = false;
let domDirty = false;
let hasStoredMessages = false;
let storageLoaded = false;
let defaultLabelClass = 'eqWqT';
let dbPromise: Promise<IDBDatabase> | null = null;

function wrapHandler<T extends (...args: any[]) => void>(handler: T): T {
  return ((...args: Parameters<T>) => {
    try {
      handler(...args);
    } catch (error) {
      logError('Error in module Deleted Messages:', error);
    }
  }) as T;
}

function makeKey(conversationId: string, messageId: any): string {
  return `${conversationId}:${String(messageId)}`;
}

function getStableId(message: any): string | null {
  const senderId = message?.senderId?.str;
  const createdAt = message?.metadata?.createdAt;
  return senderId != null && createdAt != null ? `${senderId}:${String(createdAt)}` : null;
}

function isDeletedMessage(message: any): boolean {
  return message?.metadata?.tombstone === true || message?.messageContent?.contentType === DELETED_CONTENT_TYPE;
}

function getStoredRecord(conversationId: string, stableId: string): StoredMessageRecord | undefined {
  return storedRecordsByConversation.get(conversationId)?.get(stableId);
}

function addStoredRecord(record: StoredMessageRecord) {
  let records = storedRecordsByConversation.get(record.conversationId);
  if (records == null) {
    records = new Map();
    storedRecordsByConversation.set(record.conversationId, records);
  }
  records.set(record.stableId, record);
}

function removeStoredRecordById(id: string) {
  for (const records of storedRecordsByConversation.values()) {
    for (const [stableId, record] of records) {
      if (record.id === id) {
        records.delete(stableId);
        return;
      }
    }
  }
}

function evictOldStoredMessages() {
  const allRecords = [...storedRecordsByConversation.values()].flatMap((records) => [...records.values()]);
  allRecords
    .sort((a, b) => a.deletedAt - b.deletedAt)
    .slice(0, Math.max(0, allRecords.length - MAX_STORED_MESSAGES))
    .forEach((record) => {
      removeStoredRecordById(record.id);
      deleteStoredMessage(record.id).catch((error) => logError('Deleted Messages: failed to evict message', error));
    });
}

function storeDeletedMessage(conversationId: string, message: any) {
  const stableId = getStableId(message);
  if (stableId == null || getStoredRecord(conversationId, stableId)?.message != null) {
    return;
  }
  const record: StoredMessageRecord = {
    id: makeKey(conversationId, stableId),
    conversationId,
    stableId,
    deletedAt: Date.now(),
    message,
  };
  addStoredRecord(record);
  putStoredMessage(record)
    .then(() => broadcastChannel?.postMessage({ type: 'put', record }))
    .catch((error) => logError('Deleted Messages: failed to store message', error));
  evictOldStoredMessages();
}

function isTintHidden(conversationId: string, message: any): boolean {
  const stableId = getStableId(message);
  return stableId != null && getStoredRecord(conversationId, stableId)?.tintHidden === true;
}

function toggleTint(conversationId: string, message: any) {
  const stableId = getStableId(message);
  const record = stableId != null ? getStoredRecord(conversationId, stableId) : undefined;
  if (record == null) {
    return;
  }
  const updatedRecord: StoredMessageRecord = { ...record, tintHidden: !record.tintHidden };
  addStoredRecord(updatedRecord);
  putStoredMessage(updatedRecord)
    .then(() => broadcastChannel?.postMessage({ type: 'put', record: updatedRecord }))
    .catch((error) => logError('Deleted Messages: failed to store tint', error));
  scheduleDomUpdate(true);
}

function removeStoredMessage(conversationId: string, message: any) {
  const stableId = getStableId(message);
  if (stableId == null) {
    return;
  }
  const id = makeKey(conversationId, stableId);
  removeStoredRecordById(id);
  revokeMediaUrls(id);
  deleteStoredMessage(id)
    .then(() => broadcastChannel?.postMessage({ type: 'remove', id }))
    .catch((error) => logError('Deleted Messages: failed to remove message', error));
}

function isValidBroadcastMessage(data: any): boolean {
  if (data?.type === 'remove') {
    return typeof data.id === 'string';
  }
  const record = data?.record;
  return data?.type === 'put' && typeof record?.id === 'string' && typeof record.conversationId === 'string' && typeof record.stableId === 'string';
}

function handleBroadcastMessage(event: MessageEvent) {
  if (!isValidBroadcastMessage(event.data)) {
    return;
  }
  if (event.data.type === 'put') {
    addStoredRecord(event.data.record);
    if (store != null) {
      handleConversationsChange(store.getState().messaging?.conversations);
    }
    return;
  }
  const { id } = event.data;
  removeStoredRecordById(id);
  for (const [conversationId, messages] of restoredMessagesByConversation) {
    for (const [messageId, message] of messages) {
      const stableId = getStableId(message);
      if (stableId != null && makeKey(conversationId, stableId) === id) {
        clearRestoredMessage(conversationId, messageId, false);
        return;
      }
    }
  }
}

function findSenderId(messages: Map<any, any>, senderStr: string, message: any) {
  if (message?.senderId?.str === senderStr) {
    return message.senderId;
  }
  for (const candidate of messages.values()) {
    if (candidate?.senderId?.str === senderStr) {
      return candidate.senderId;
    }
  }
  return null;
}

function fixRestoredMessage(message: any, messageId: any, messages: Map<any, any>, original?: any) {
  const senderId = findSenderId(messages, message.senderId?.str, original) ?? message.senderId;
  const conversationId = original?.descriptor?.conversationId ?? messages.values().next().value?.descriptor?.conversationId ?? message.descriptor?.conversationId;
  if (message.senderId === senderId && message.descriptor?.messageId === messageId && message.descriptor?.conversationId === conversationId) {
    return message;
  }
  return {
    ...message,
    senderId,
    descriptor: {
      ...message.descriptor,
      messageId,
      conversationId,
    },
  };
}

function generateSyntheticMessageId(messages: Map<any, any>, conversationId: string): any {
  const BigIntCtor = (window as any).BigInt;
  let id = BigIntCtor(-1);
  while (messages.has(id) || restoredMessagesByConversation.get(conversationId)?.has(id)) {
    id -= BigIntCtor(1);
  }
  return id;
}

function getRestoredMessage(record: StoredMessageRecord, message: any): any {
  if (record.message != null) {
    return record.message;
  }
  if (message != null && record.messageContent != null) {
    return { ...message, messageContent: record.messageContent };
  }
  return null;
}

function addRestoredMessage(conversationId: string, messageId: any, message: any, shouldStore = true) {
  let messages = restoredMessagesByConversation.get(conversationId);
  if (messages == null) {
    messages = new Map();
    restoredMessagesByConversation.set(conversationId, messages);
  }
  messages.set(messageId, message);
  restoredMessageKeys.add(makeKey(conversationId, messageId));
  domDirty = true;
  if (shouldStore) {
    storeDeletedMessage(conversationId, message);
  }
}

function removeRestoredMessage(conversationId: string, messageId: any) {
  restoredMessagesByConversation.get(conversationId)?.delete(messageId);
  restoredMessageKeys.delete(makeKey(conversationId, messageId));
  originalMessages.delete(makeKey(conversationId, messageId));
  domDirty = true;
}

function clearRestoredMessage(conversationId: string, messageId: any, shouldStore = true) {
  const message = restoredMessagesByConversation.get(conversationId)?.get(messageId);
  if (message == null) {
    return;
  }
  const original = originalMessages.get(makeKey(conversationId, messageId));
  if (shouldStore) {
    removeStoredMessage(conversationId, message);
  } else {
    revokeMediaUrls(makeKey(conversationId, getStableId(message) ?? ''));
  }
  removeRestoredMessage(conversationId, messageId);
  const currentStore = store;
  if (currentStore == null) {
    return;
  }
  const messaging = currentStore.getState().messaging;
  if (messaging == null) {
    return;
  }
  const conversation = messaging.conversations?.[conversationId];
  if (conversation?.messages == null) {
    return;
  }
  const messages = new Map(conversation.messages);
  if (original != null) {
    messages.set(messageId, original);
  } else {
    messages.delete(messageId);
  }
  previousMessagesByConversation.set(conversationId, messages);
  currentStore.setState({
    messaging: {
      ...messaging,
      conversations: {
        ...messaging.conversations,
        [conversationId]: { ...conversation, messages },
      },
    },
  });
}

function getMinOrderKey(messages: Map<any, any>): any {
  let min: any = null;
  for (const message of messages.values()) {
    if (message?.orderKey != null && (min == null || message.orderKey < min)) {
      min = message.orderKey;
    }
  }
  return min;
}

function sortMessages(messages: Map<any, any>): Map<any, any> {
  return new Map(
    [...messages].sort(([keyA, messageA], [keyB, messageB]) => {
      const orderA = messageA?.orderKey ?? keyA;
      const orderB = messageB?.orderKey ?? keyB;
      return orderA < orderB ? -1 : orderA > orderB ? 1 : 0;
    }),
  );
}

function handleConversationsChange(conversations: Record<string, any> | undefined) {
  const currentStore = store;
  if (conversations == null || currentStore == null) {
    return;
  }
  const changed: Record<string, any> = {};
  hasStoredMessages = false;

  for (const [conversationId, conversation] of Object.entries(conversations)) {
    const messages: Map<any, any> | undefined = conversation?.messages;
    if (messages == null || conversation.loadingMessages) {
      previousMessagesByConversation.delete(conversationId);
      continue;
    }

    const previousMessages = previousMessagesByConversation.get(conversationId);
    const presentStableIds = new Set<string>();

    for (const [messageId, message] of messages) {
      const stableId = getStableId(message);
      if (stableId != null) {
        presentStableIds.add(stableId);
      }

      const restored = restoredMessagesByConversation.get(conversationId)?.get(messageId);
      if (restored != null && restored !== message && getStableId(restored) !== stableId) {
        removeRestoredMessage(conversationId, messageId);
      }

      if (!isDeletedMessage(message) || restoredMessagesByConversation.get(conversationId)?.has(messageId)) {
        continue;
      }

      const previousMessage = previousMessages?.get(messageId);
      if (previousMessage != null && !isDeletedMessage(previousMessage)) {
        addRestoredMessage(conversationId, messageId, previousMessage);
        continue;
      }

      const record = stableId != null ? getStoredRecord(conversationId, stableId) : undefined;
      const restoredMessage = record != null ? getRestoredMessage(record, message) : null;
      if (restoredMessage != null) {
        addRestoredMessage(conversationId, messageId, fixRestoredMessage(restoredMessage, messageId, messages, message), false);
      }
    }

    const minOrderKey = getMinOrderKey(messages);
    const restoredStableIds = new Set([...(restoredMessagesByConversation.get(conversationId)?.values() ?? [])].map(getStableId));

    for (const record of storedRecordsByConversation.get(conversationId)?.values() ?? []) {
      const storedMessage = record.message;
      if (
        storedMessage == null ||
        presentStableIds.has(record.stableId) ||
        restoredStableIds.has(record.stableId) ||
        minOrderKey == null ||
        (conversation.hasMoreMessages && storedMessage.orderKey < minOrderKey)
      ) {
        continue;
      }
      const newId = generateSyntheticMessageId(messages, conversationId);
      addRestoredMessage(conversationId, newId, fixRestoredMessage(storedMessage, newId, messages), false);
    }

    let updatedMessages: Map<any, any> | null = null;
    for (const [messageId, restoredMessage] of restoredMessagesByConversation.get(conversationId) ?? []) {
      const currentMessage = messages.get(messageId);
      if (currentMessage === restoredMessage) {
        continue;
      }
      const stableId = getStableId(restoredMessage);
      if (currentMessage == null && stableId != null && presentStableIds.has(stableId)) {
        removeRestoredMessage(conversationId, messageId);
        continue;
      }
      if (currentMessage != null && !isDeletedMessage(currentMessage)) {
        removeRestoredMessage(conversationId, messageId);
        continue;
      }
      if (currentMessage != null) {
        originalMessages.set(makeKey(conversationId, messageId), currentMessage);
      }
      if (updatedMessages == null) {
        updatedMessages = new Map(messages);
      }
      updatedMessages.set(messageId, restoredMessage);
    }

    if (!hasStoredMessages) {
      hasStoredMessages = (restoredMessagesByConversation.get(conversationId)?.size ?? 0) > 0;
    }

    if (updatedMessages == null) {
      previousMessagesByConversation.set(conversationId, messages);
      continue;
    }

    const sortedMessages = sortMessages(updatedMessages);
    previousMessagesByConversation.set(conversationId, sortedMessages);
    changed[conversationId] = { ...conversation, messages: sortedMessages };
  }

  const hasChanges = Object.keys(changed).length > 0;
  const needsRescan = domDirty || hasChanges;
  domDirty = false;
  if (hasChanges) {
    const messaging = currentStore.getState().messaging;
    if (messaging != null) {
      currentStore.setState({
        messaging: {
          ...messaging,
          conversations: { ...messaging.conversations, ...changed },
        },
      });
    }
  }
  scheduleDomUpdate(needsRescan);
}

function restoreOriginalMessages() {
  const currentStore = store;
  if (currentStore == null) {
    return;
  }
  const messaging = currentStore.getState().messaging;
  if (messaging == null) {
    return;
  }
  const changed: Record<string, any> = {};
  for (const [conversationId, messages] of restoredMessagesByConversation) {
    const conversation = messaging.conversations?.[conversationId];
    if (conversation?.messages == null || messages.size === 0) {
      continue;
    }
    const updatedMessages = new Map(conversation.messages);
    for (const [messageId, restoredMessage] of messages) {
      if (updatedMessages.get(messageId) !== restoredMessage) {
        continue;
      }
      const original = originalMessages.get(makeKey(conversationId, messageId));
      if (original != null) {
        updatedMessages.set(messageId, original);
      } else {
        updatedMessages.delete(messageId);
      }
    }
    changed[conversationId] = { ...conversation, messages: updatedMessages };
  }
  if (Object.keys(changed).length > 0) {
    currentStore.setState({
      messaging: {
        ...messaging,
        conversations: { ...messaging.conversations, ...changed },
      },
    });
  }
}

function cleanup() {
  restoreOriginalMessages();
  previousMessagesByConversation.clear();
  restoredMessagesByConversation.clear();
  restoredMessageKeys.clear();
  originalMessages.clear();
  storedRecordsByConversation.clear();
  pendingMessageElements.clear();
  inFlightMediaCaptures.clear();
  mediaCaptureFailures.clear();
  [...mediaUrlCache.keys()].forEach(revokeMediaUrls);
  hasStoredMessages = false;
  fullRescanRequested = false;
  domDirty = false;
  storageLoaded = false;
  document.querySelectorAll(`[${DELETED_MESSAGE_ATTR}]`).forEach((element) => element.removeAttribute(DELETED_MESSAGE_ATTR));
  document.querySelectorAll(`[${UNTINTED_ATTR}]`).forEach((element) => element.removeAttribute(UNTINTED_ATTR));
  document.querySelectorAll(`[${DELETED_MESSAGE_TOOLBAR_ATTR}]`).forEach((element) => element.removeAttribute(DELETED_MESSAGE_TOOLBAR_ATTR));
  document.querySelectorAll(`[${LABEL_SLOT_ATTR}]`).forEach((element) => element.removeAttribute(LABEL_SLOT_ATTR));
  document.querySelectorAll(`[${MEDIA_SLOT_ATTR}]`).forEach((element) => element.removeAttribute(MEDIA_SLOT_ATTR));
  document
    .querySelectorAll(`.${DELETED_ACTION_CLASS}, .${CLEAR_HISTORY_LABEL_CLASS}, .${CLEAR_HISTORY_LABEL_SLOT_CLASS}, .${RESTORED_MEDIA_CLASS}`)
    .forEach((element) => element.remove());
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(): Promise<IDBDatabase> {
  if (dbPromise != null) {
    return dbPromise;
  }
  dbPromise = new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
          db.createObjectStore(MESSAGES_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(MEDIA_STORE)) {
          db.createObjectStore(MEDIA_STORE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error);
      };
      request.onblocked = () => {
        dbPromise = null;
        reject(new Error('Deleted Messages: database open blocked'));
      };
    } catch (error) {
      dbPromise = null;
      reject(error);
    }
  });
  return dbPromise;
}

async function withStore<T>(storeName: string, mode: IDBTransactionMode, callback: (objectStore: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return requestToPromise(callback(db.transaction(storeName, mode).objectStore(storeName)));
}

function getAllStoredMessages(): Promise<StoredMessageRecord[]> {
  return withStore<StoredMessageRecord[]>(MESSAGES_STORE, 'readonly', (objectStore) => objectStore.getAll());
}

function putStoredMessage(record: StoredMessageRecord): Promise<IDBValidKey> {
  return withStore(MESSAGES_STORE, 'readwrite', (objectStore) => objectStore.put(record));
}

function deleteStoredMessage(id: string): Promise<void> {
  return Promise.all([withStore(MESSAGES_STORE, 'readwrite', (objectStore) => objectStore.delete(id)), deleteStoredMedia(id)]).then(() => undefined);
}

function getStoredMedia(id: string): Promise<StoredMediaRecord | undefined> {
  return withStore<StoredMediaRecord | undefined>(MEDIA_STORE, 'readonly', (objectStore) => objectStore.get(id));
}

function hasStoredMedia(id: string): Promise<boolean> {
  return withStore<number>(MEDIA_STORE, 'readonly', (objectStore) => objectStore.count(id)).then((count) => count > 0);
}

function putStoredMedia(record: StoredMediaRecord): Promise<IDBValidKey> {
  return withStore(MEDIA_STORE, 'readwrite', (objectStore) => objectStore.put(record));
}

function deleteStoredMedia(id: string): Promise<void> {
  return withStore(MEDIA_STORE, 'readwrite', (objectStore) => objectStore.delete(id)).then(() => undefined);
}

async function pruneStoredMedia(keepIds: Set<string>, maxAgeMs: number): Promise<void> {
  const db = await openDatabase();
  const objectStore = db.transaction(MEDIA_STORE, 'readwrite').objectStore(MEDIA_STORE);
  const cutoff = Date.now() - maxAgeMs;
  await new Promise<void>((resolve, reject) => {
    const cursorRequest = objectStore.openCursor();
    cursorRequest.onerror = () => reject(cursorRequest.error);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor == null) {
        resolve();
        return;
      }
      const value = cursor.value as StoredMediaRecord;
      if (!keepIds.has(value.id) && value.savedAt < cutoff) {
        cursor.delete();
      }
      cursor.continue();
    };
  });
}

async function getAllFromStore(db: IDBDatabase, storeName: string): Promise<any[]> {
  if (!db.objectStoreNames.contains(storeName)) {
    return [];
  }
  return requestToPromise(db.transaction(storeName, 'readonly').objectStore(storeName).getAll());
}

async function migrateLegacyDatabase(): Promise<void> {
  try {
    const databases = (await (indexedDB as any).databases?.()) ?? [];
    if (!databases.some((database: any) => database.name === LEGACY_DB_NAME)) {
      return;
    }
    const legacyDb = await requestToPromise(indexedDB.open(LEGACY_DB_NAME));
    const [messages, media] = await Promise.all([getAllFromStore(legacyDb, MESSAGES_STORE), getAllFromStore(legacyDb, MEDIA_STORE)]);
    legacyDb.close();
    await Promise.all([...messages.map((record) => putStoredMessage(record)), ...media.map((record) => putStoredMedia(record))]);
    const deleteRequest = indexedDB.deleteDatabase(LEGACY_DB_NAME);
    deleteRequest.onerror = () => logError('Deleted Messages: failed to delete legacy database', deleteRequest.error);
  } catch (error) {
    logError('Deleted Messages: legacy database migration failed', error);
  }
}

function reviveSerializedMessage(text: string): any {
  return JSON.parse(text, (_key, value) => {
    if (value?.$bigint != null) {
      return (window as any).BigInt(value.$bigint);
    }
    if (value?.$map != null) {
      return new Map(value.$map);
    }
    if (value?.$set != null) {
      return new Set(value.$set);
    }
    if (value?.$bytes != null) {
      const bytes = Uint8Array.from(atob(value.$bytes), (char) => char.charCodeAt(0));
      const typedArrayCtor = (window as any)[value.$typed ?? 'Uint8Array'];
      return typeof typedArrayCtor === 'function' && typedArrayCtor !== Uint8Array ? new typedArrayCtor(bytes.buffer) : bytes;
    }
    return value;
  });
}

async function migrateLegacyLocalStorage(): Promise<void> {
  const legacy = storage.get(LEGACY_STORAGE_KEY);
  if (legacy == null || typeof legacy !== 'object') {
    return;
  }
  try {
    for (const [conversationId, messages] of Object.entries(legacy as Record<string, Record<string, any>>)) {
      for (const [stableId, entry] of Object.entries(messages)) {
        const { messageContent, deletedAt } = entry;
        const text = typeof messageContent === 'string' ? messageContent : JSON.stringify(messageContent);
        if (text == null) {
          continue;
        }
        await putStoredMessage({
          id: makeKey(conversationId, stableId),
          conversationId,
          stableId,
          deletedAt,
          messageContent: reviveSerializedMessage(text),
        });
      }
    }
    storage.remove(LEGACY_STORAGE_KEY);
  } catch (error) {
    logError('Deleted Messages: legacy storage migration failed', error);
  }
}

async function loadStoredMessages(currentSession: number): Promise<void> {
  await migrateLegacyDatabase();
  await migrateLegacyLocalStorage();
  const records = await getAllStoredMessages();
  if (sessionId !== currentSession) {
    return;
  }
  records.forEach(addStoredRecord);
  storageLoaded = true;
  await pruneStoredMedia(new Set(records.map((record) => record.id)), MEDIA_MAX_AGE_MS);
}

function revokeMediaUrls(id: string) {
  mediaUrlCache.get(id)?.forEach(({ url }) => URL.revokeObjectURL(url));
  mediaUrlCache.delete(id);
}

function getMediaElements(element: Element): Element[] {
  return [...element.querySelectorAll('img, video')].filter((mediaElement) => !mediaElement.classList.contains(RESTORED_MEDIA_CLASS));
}

function hasLoadedMedia(element: Element): boolean {
  return getMediaElements(element).some(
    (mediaElement) =>
      (mediaElement instanceof HTMLImageElement && mediaElement.complete && mediaElement.naturalWidth > 0) ||
      (mediaElement instanceof HTMLVideoElement && mediaElement.readyState > 0),
  );
}

function hasLoadingMedia(element: Element): boolean {
  return getMediaElements(element).some(
    (mediaElement) =>
      (mediaElement instanceof HTMLImageElement && !mediaElement.complete) ||
      (mediaElement instanceof HTMLVideoElement && mediaElement.readyState === 0 && mediaElement.error == null && mediaElement.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE),
  );
}

function findMediaContainer(element: Element): Element {
  const firstMedia = getMediaElements(element)[0];
  if (firstMedia?.parentElement != null) {
    return firstMedia.parentElement;
  }
  let candidate: Element | null = null;
  for (const div of element.querySelectorAll('div')) {
    const { width, height } = div.getBoundingClientRect();
    if (div.childElementCount === 0 && width >= 40 && height >= 40) {
      candidate = div;
    }
  }
  return candidate?.parentElement ?? element;
}

async function captureMessageMedia(element: Element, message: any) {
  const conversationId = message.descriptor?.conversationId?.str;
  const stableId = getStableId(message);
  if (conversationId == null || stableId == null || isDeletedMessage(message) || message.messageContent?.contentType === CHAT_CONTENT_TYPE) {
    return;
  }
  const id = makeKey(conversationId, stableId);
  if (inFlightMediaCaptures.has(id) || (mediaCaptureFailures.get(id) ?? 0) >= MAX_MEDIA_CAPTURE_ATTEMPTS) {
    return;
  }
  inFlightMediaCaptures.add(id);
  try {
    if (await hasStoredMedia(id)) {
      return;
    }
    const estimate = await (navigator as any).storage?.estimate?.();
    if (estimate?.usage != null && estimate.quota != null && estimate.usage > estimate.quota * STORAGE_QUOTA_THRESHOLD) {
      return;
    }
    const urls = [
      ...new Set(
        [...element.querySelectorAll(MEDIA_SELECTOR)]
          .filter((mediaElement) => !mediaElement.classList.contains(RESTORED_MEDIA_CLASS))
          .map((mediaElement) => mediaElement.getAttribute('src'))
          .filter((src): src is string => src != null),
      ),
    ];
    if (urls.length === 0) {
      return;
    }
    const blobs = await Promise.all(urls.map((url) => fetch(url).then((response) => response.blob())));
    if (blobs.reduce((total, blob) => total + blob.size, 0) > MAX_MEDIA_BYTES) {
      return;
    }
    await putStoredMedia({
      id,
      conversationId,
      stableId,
      blobs,
      savedAt: Date.now(),
    });
    revokeMediaUrls(id);
  } catch (error) {
    const failures = (mediaCaptureFailures.get(id) ?? 0) + 1;
    mediaCaptureFailures.set(id, failures);
    if (failures >= MAX_MEDIA_CAPTURE_ATTEMPTS) {
      logError('Deleted Messages: failed to capture media', error);
    }
  } finally {
    inFlightMediaCaptures.delete(id);
  }
}

async function restoreMessageMedia(element: Element, conversationId: string, message: any) {
  const stableId = getStableId(message);
  if (stableId == null || element.querySelector(`.${RESTORED_MEDIA_CLASS}`) != null || hasLoadedMedia(element) || hasLoadingMedia(element)) {
    return;
  }
  const id = makeKey(conversationId, stableId);
  if (!mediaUrlCache.has(id)) {
    mediaUrlCache.set(id, null);
    const record = await getStoredMedia(id);
    if (record == null) {
      mediaUrlCache.delete(id);
      return;
    }
    mediaUrlCache.set(
      id,
      record.blobs.map((blob) => ({
        url: URL.createObjectURL(blob),
        isVideo: blob.type.startsWith('video/'),
      })),
    );
  }
  const media = mediaUrlCache.get(id);
  if (media == null || media.length === 0 || !element.isConnected || element.querySelector(`.${RESTORED_MEDIA_CLASS}`) != null || hasLoadedMedia(element)) {
    return;
  }
  const container = findMediaContainer(element);
  const unframed = container !== element;
  if (unframed) {
    container.setAttribute(MEDIA_SLOT_ATTR, '');
  }
  media.forEach(({ url, isVideo }) => {
    const mediaElement = document.createElement(isVideo ? 'video' : 'img');
    mediaElement.toggleAttribute(UNFRAMED_ATTR, !unframed);
    mediaElement.className = RESTORED_MEDIA_CLASS;
    mediaElement.src = url;
    if (mediaElement instanceof HTMLVideoElement) {
      mediaElement.controls = true;
    }
    container.appendChild(mediaElement);
  });
}

function getMessageFromElement(element: Element): any {
  const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber'));
  let fiber = fiberKey != null ? (element as any)[fiberKey] : null;
  for (let depth = 0; fiber != null && depth < 3; depth++) {
    const message = fiber.memoizedProps?.message;
    if (message?.descriptor != null) {
      return message;
    }
    fiber = fiber.return;
  }
  return null;
}

function processMessageElement(element: Element) {
  const message = getMessageFromElement(element);
  if (message == null) {
    return;
  }
  const conversationId = message.descriptor.conversationId?.str;
  const restored = conversationId != null && restoredMessageKeys.has(makeKey(conversationId, message.descriptor.messageId));
  if (restored !== element.hasAttribute(DELETED_MESSAGE_ATTR)) {
    element.toggleAttribute(DELETED_MESSAGE_ATTR, restored);
  }
  const untinted = restored && conversationId != null && isTintHidden(conversationId, message);
  if (untinted !== element.hasAttribute(UNTINTED_ATTR)) {
    element.toggleAttribute(UNTINTED_ATTR, untinted);
  }
  if (!restored) {
    element.querySelectorAll(`.${DELETED_ACTION_CLASS}`).forEach((action) => action.remove());
    element.querySelectorAll(`[${DELETED_MESSAGE_TOOLBAR_ATTR}]`).forEach((toolbar) => toolbar.removeAttribute(DELETED_MESSAGE_TOOLBAR_ATTR));
  }
  if (hasLoadedMedia(element)) {
    element.querySelectorAll(`.${RESTORED_MEDIA_CLASS}`).forEach((mediaElement) => mediaElement.remove());
    element.querySelectorAll(`[${MEDIA_SLOT_ATTR}]`).forEach((slot) => slot.removeAttribute(MEDIA_SLOT_ATTR));
    captureMessageMedia(element, message);
  } else if (restored && conversationId != null && message.messageContent?.contentType !== CHAT_CONTENT_TYPE) {
    restoreMessageMedia(element, conversationId, message).catch((error) => logError('Deleted Messages: failed to restore media', error));
  }
  if (restored && conversationId != null) {
    injectMessageActions(element, conversationId, message.descriptor.messageId);
  }
}

function isEmptyIconButton(button: Element): boolean {
  return button.textContent?.trim() === '' && button.querySelector('svg') != null;
}

function isToolbarContainer(container: Element): boolean {
  const buttons: HTMLButtonElement[] = [];
  for (const child of container.children) {
    if (child instanceof SVGElement || child.classList.contains(DELETED_ACTION_CLASS)) {
      continue;
    }
    const firstChild = child.firstElementChild;
    if (child.childElementCount !== 1 || firstChild?.tagName !== 'BUTTON') {
      return false;
    }
    buttons.push(firstChild as HTMLButtonElement);
  }
  return buttons.length >= 2 || (buttons.length === 1 && buttons[0] != null && isEmptyIconButton(buttons[0]));
}

function getHeaderTimeElement(element: Element): Element | null {
  const previous = element.previousElementSibling;
  if (previous?.tagName !== 'HEADER') {
    return null;
  }
  return previous.querySelector('time')?.parentElement ?? null;
}

function createLabel(text: string): HTMLSpanElement {
  const label = document.createElement('span');
  label.className = CLEAR_HISTORY_LABEL_CLASS;
  label.textContent = text;
  return label;
}

function setHeaderLabel(header: Element, text: string) {
  const existing = header.querySelector(`.${CLEAR_HISTORY_LABEL_CLASS}`);
  if (existing != null) {
    existing.textContent = text;
    return;
  }
  header.setAttribute(LABEL_SLOT_ATTR, '');
  header.appendChild(createLabel(text));
}

function setToolbarLabel(toolbar: Element, text: string) {
  const previous = toolbar.previousElementSibling;
  const existing = previous?.querySelector(`.${CLEAR_HISTORY_LABEL_CLASS}`);
  if (existing != null) {
    existing.textContent = text;
    return;
  }
  const label = createLabel(text);
  if (previous != null) {
    previous.setAttribute(LABEL_SLOT_ATTR, '');
    previous.appendChild(label);
    return;
  }
  const wrapper = document.createElement('span');
  wrapper.className = `${defaultLabelClass} ${CLEAR_HISTORY_LABEL_SLOT_CLASS}`;
  wrapper.appendChild(label);
  toolbar.before(wrapper);
}

function removeLabel(element: Element | null | undefined) {
  if (element != null && element.classList.contains(CLEAR_HISTORY_LABEL_SLOT_CLASS)) {
    element.remove();
    return;
  }
  element?.removeAttribute(LABEL_SLOT_ATTR);
  element?.querySelector(`.${CLEAR_HISTORY_LABEL_CLASS}`)?.remove();
}

function clearLabelsIfNotHovering() {
  if (document.querySelector(`.${DELETED_ACTION_CLASS} button:hover`) == null) {
    document.querySelectorAll(`.${CLEAR_HISTORY_LABEL_SLOT_CLASS}, [${LABEL_SLOT_ATTR}]`).forEach(removeLabel);
  }
}

function injectMessageActions(element: Element, conversationId: string, messageId: any) {
  const actionButton = [...element.querySelectorAll<HTMLButtonElement>('button')].find((button) => {
    const container = button.parentElement?.parentElement;
    return container != null && isToolbarContainer(container);
  });
  const toolbar = actionButton?.parentElement?.parentElement;
  if (actionButton == null || toolbar == null || toolbar.querySelector(`.${DELETED_ACTION_CLASS}`) != null) {
    return;
  }
  const previous = toolbar.previousElementSibling;
  if (previous != null && !previous.classList.contains(CLEAR_HISTORY_LABEL_SLOT_CLASS)) {
    defaultLabelClass = previous.className;
  }
  toolbar.setAttribute(DELETED_MESSAGE_TOOLBAR_ATTR, '');
  const setLabel = (text: string) => {
    const header = getHeaderTimeElement(element);
    if (header != null) {
      setHeaderLabel(header, text);
    } else {
      setToolbarLabel(toolbar, text);
    }
  };
  const clearLabel = () => {
    removeLabel(toolbar.previousElementSibling);
    removeLabel(getHeaderTimeElement(element));
  };
  const createAction = (actionClass: string, icon: string, getLabel: () => string, onClick: (button: HTMLButtonElement) => void) => {
    const wrapper = document.createElement('div');
    wrapper.className = `${actionButton.parentElement?.className ?? ''} ${DELETED_ACTION_CLASS} ${actionClass}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = actionButton.className;
    button.setAttribute('aria-label', getLabel());
    button.innerHTML = icon;
    button.addEventListener(
      'click',
      wrapHandler((event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        onClick(button);
      }),
    );
    button.addEventListener('mouseenter', () => setLabel(getLabel()));
    button.addEventListener('mouseleave', clearLabel);
    wrapper.appendChild(button);
    return wrapper;
  };
  const restoredMessage = restoredMessagesByConversation.get(conversationId)?.get(messageId);
  const getTintLabel = () => (restoredMessage != null && isTintHidden(conversationId, restoredMessage) ? SHOW_TINT_LABEL : HIDE_TINT_LABEL);
  const tintAction = createAction(TINT_TOGGLE_CLASS, EYE_ICON, getTintLabel, (button) => {
    if (restoredMessage != null) {
      toggleTint(conversationId, restoredMessage);
      button.setAttribute('aria-label', getTintLabel());
      setLabel(getTintLabel());
    }
  });
  const clearAction = createAction(
    CLEAR_HISTORY_CLASS,
    HISTORY_ICON,
    () => CLEAR_HISTORY_LABEL,
    () => {
      clearLabel();
      clearRestoredMessage(conversationId, messageId);
    },
  );
  const separator = toolbar.querySelector(':scope > svg')?.cloneNode(true) as Element | null;
  separator?.classList.add(DELETED_ACTION_CLASS);
  toolbar.append(...[tintAction, separator, clearAction].filter((node): node is Element => node != null));
}

function processDomUpdates() {
  rafScheduled = false;
  clearLabelsIfNotHovering();
  if (fullRescanRequested) {
    fullRescanRequested = false;
    pendingMessageElements.clear();
    document.querySelectorAll(MESSAGE_ELEMENT_SELECTOR).forEach(processMessageElement);
    return;
  }
  for (const element of pendingMessageElements) {
    if (element.isConnected) {
      processMessageElement(element);
    }
  }
  pendingMessageElements.clear();
}

function scheduleDomUpdate(force = false) {
  if (force) {
    fullRescanRequested = true;
  }
  if (rafScheduled || (!fullRescanRequested && pendingMessageElements.size === 0)) {
    return;
  }
  rafScheduled = true;
  requestAnimationFrame(wrapHandler(processDomUpdates));
}

function handleMutations(mutations: MutationRecord[]) {
  for (const mutation of mutations) {
    const nodes = mutation.type === 'attributes' ? [mutation.target] : [...mutation.addedNodes];
    for (const node of nodes) {
      if (!(node instanceof Element)) {
        continue;
      }
      if (node.closest(`.${DELETED_ACTION_CLASS}, .${CLEAR_HISTORY_LABEL_SLOT_CLASS}, .${RESTORED_MEDIA_CLASS}`) != null) {
        continue;
      }
      const hasMedia = node.matches(MEDIA_SELECTOR) || node.querySelector(MEDIA_SELECTOR) != null;
      if (!hasStoredMessages && !hasMedia) {
        continue;
      }
      const messageElement = node.closest(MESSAGE_ELEMENT_SELECTOR);
      if (messageElement != null) {
        pendingMessageElements.add(messageElement);
      }
      node.querySelectorAll(MESSAGE_ELEMENT_SELECTOR).forEach((element) => pendingMessageElements.add(element));
    }
  }
  scheduleDomUpdate();
}

function handleMediaLoad(event: Event) {
  const target = event.target;
  if (!(target instanceof HTMLImageElement || target instanceof HTMLVideoElement) || target.classList.contains(RESTORED_MEDIA_CLASS)) {
    return;
  }
  const messageElement = target.closest(MESSAGE_ELEMENT_SELECTOR);
  if (messageElement != null) {
    pendingMessageElements.add(messageElement);
    scheduleDomUpdate();
  }
}

class DeletedMessages extends Module {
  constructor() {
    super('Deleted Messages');
    settings.on('KEEP_DELETED_MESSAGES.setting:update', () => this.load());
  }

  load() {
    try {
      const enabled = settings.getSetting('KEEP_DELETED_MESSAGES');
      if (enabled) {
        this.enable();
      } else {
        this.disable();
      }
    } catch (error) {
      logError('Deleted Messages: failed to load module', error);
    }
  }

  private scheduleRetry() {
    if (retryTimeout != null) {
      return;
    }
    retryTimeout = window.setTimeout(() => {
      retryTimeout = null;
      this.load();
    }, 1000);
  }

  private enable() {
    if (storeUnsubscribe != null) {
      return;
    }
    let snapchatStore: SnapchatStore | null = null;
    try {
      snapchatStore = getSnapchatStore() as SnapchatStore | null;
    } catch (error) {
      logError('Deleted Messages: failed to get Snapchat store, retrying...', error);
    }
    if (snapchatStore == null) {
      this.scheduleRetry();
      return;
    }
    try {
      store = snapchatStore;
      const currentSession = ++sessionId;
      styleElement = document.createElement('style');
      styleElement.textContent = styles;
      (document.head ?? document.documentElement).appendChild(styleElement);
      mutationObserver = new MutationObserver(wrapHandler(handleMutations));
      const observeTarget = document.body ?? document.documentElement;
      if (observeTarget != null) {
        mutationObserver.observe(observeTarget, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src'],
        });
      }
      MEDIA_EVENTS.forEach((eventName) => document.addEventListener(eventName, handleMediaLoad, true));
      broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.onmessage = wrapHandler(handleBroadcastMessage);
      const handler = wrapHandler(handleConversationsChange);
      storeUnsubscribe = snapchatStore.subscribe((state: any) => state.messaging?.conversations, handler);
      handler(snapchatStore.getState().messaging?.conversations);
      if (!storageLoaded) {
        loadStoredMessages(currentSession)
          .then(() => {
            if (sessionId !== currentSession || storeUnsubscribe == null) {
              return;
            }
            handler(snapchatStore.getState().messaging?.conversations);
          })
          .catch((error) => logError('Deleted Messages: failed to load stored messages', error));
      }
    } catch (error) {
      this.disable();
      throw error;
    }
  }

  private disable() {
    if (retryTimeout != null) {
      window.clearTimeout(retryTimeout);
      retryTimeout = null;
    }
    sessionId++;
    if (storeUnsubscribe != null) {
      storeUnsubscribe();
      storeUnsubscribe = null;
    }
    mutationObserver?.disconnect();
    mutationObserver = null;
    MEDIA_EVENTS.forEach((eventName) => document.removeEventListener(eventName, handleMediaLoad, true));
    broadcastChannel?.close();
    broadcastChannel = null;
    styleElement?.remove();
    styleElement = null;
    cleanup();
    store = null;
  }
}

export default new DeletedMessages();
