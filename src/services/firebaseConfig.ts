import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  Firestore,
  doc,
  getDocFromServer,
  terminate,
} from 'firebase/firestore';
import appletFirebaseConfig from '../../firebase-applet-config.json';
import { SyncStatus } from '../types/certificate';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

export interface FirestoreConnectionDiagnostics {
  ok: boolean;
  projectId: string;
  databaseId: string;
  syncStatus?: SyncStatus | null;
  serverUnchanged?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

const CUSTOM_FIREBASE_CONFIG_KEY = 'gdqp_custom_firebase_config_v1';
const SERVER_VERSION_SIG_KEY_PREFIX = 'gdqp_server_version_sig_v1_';

/**
 * Mẫu cấu hình trống để tham khảo khi triển khai lên dự án Firebase khác
 */
export const TEMPLATE_FIREBASE_CONFIG = `// Cấu hình Firebase Web SDK v9+ (Modular)
const firebaseConfig = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};`;

/**
 * Đọc cấu hình Firebase tùy chỉnh đã lưu trong trình duyệt (nếu quản trị viên đã dán vào bảng Cài đặt No-Code)
 */
export function getCustomFirebaseConfig(): FirebaseWebConfig | null {
  try {
    const raw = localStorage.getItem(CUSTOM_FIREBASE_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as FirebaseWebConfig;
    if (parsed && parsed.apiKey && parsed.projectId) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function isUsingCustomFirebaseConfig(): boolean {
  return getCustomFirebaseConfig() !== null;
}

/**
 * Tự động bóc tách các thông số từ đoạn mã firebaseConfig được dán trực tiếp từ Firebase Console
 * Hỗ trợ cả JS object (`const firebaseConfig = { apiKey: '...' }`), JSON, hoặc có comment.
 */
export function parseFirebaseConfigText(rawText: string): FirebaseWebConfig | null {
  if (!rawText || !rawText.trim()) return null;

  const extractField = (key: string): string => {
    const regex = new RegExp(`["']?${key}["']?\\s*:\\s*["'\`]([^"'\`]+)["'\`]`, 'i');
    const match = rawText.match(regex);
    return match ? match[1].trim() : '';
  };

  const apiKey = extractField('apiKey');
  const projectId = extractField('projectId');
  const authDomain = extractField('authDomain') || (projectId ? `${projectId}.firebaseapp.com` : '');
  const storageBucket = extractField('storageBucket') || (projectId ? `${projectId}.firebasestorage.app` : '');
  const messagingSenderId = extractField('messagingSenderId');
  const appId = extractField('appId');
  const firestoreDatabaseId = extractField('firestoreDatabaseId');

  if (!apiKey || !projectId) {
    return null;
  }

  return {
    apiKey,
    authDomain,
    projectId,
    storageBucket,
    messagingSenderId,
    appId,
    ...(firestoreDatabaseId ? { firestoreDatabaseId } : {}),
  };
}

function resolveInitialConfig(): FirebaseWebConfig {
  const custom = getCustomFirebaseConfig();
  if (custom) return custom;

  const envConfigSnippet = (import.meta.env.VITE_FIREBASE_CONFIG || '').trim();
  if (envConfigSnippet) {
    const parsedEnv = parseFirebaseConfigText(envConfigSnippet);
    if (parsedEnv) {
      const envDbOverride = (import.meta.env.VITE_FIREBASE_DATABASE_ID || '').trim();
      return {
        ...parsedEnv,
        ...(envDbOverride ? { firestoreDatabaseId: envDbOverride } : {}),
      };
    }
  }

  const envApiKey = (import.meta.env.VITE_FIREBASE_API_KEY || '').trim();
  const envProjectId = (import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim();
  const envAuthDomain = (import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim();
  const envStorageBucket = (import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || '').trim();
  const envMessagingSenderId = (import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim();
  const envAppId = (import.meta.env.VITE_FIREBASE_APP_ID || '').trim();
  const envDatabaseId = (import.meta.env.VITE_FIREBASE_DATABASE_ID || '').trim();

  // Nếu triển khai trên Vercel với dự án Firebase riêng (khác projectId mặc định),
  // KHÔNG trộn lẫn firestoreDatabaseId hoặc các thông số từ firebase-applet-config.json!
  const hasExternalEnvProject =
    Boolean(envApiKey || envProjectId) &&
    (!envProjectId || envProjectId !== appletFirebaseConfig.projectId);

  if (hasExternalEnvProject) {
    return {
      apiKey: envApiKey,
      authDomain: envAuthDomain || (envProjectId ? `${envProjectId}.firebaseapp.com` : ''),
      projectId: envProjectId,
      storageBucket: envStorageBucket || (envProjectId ? `${envProjectId}.firebasestorage.app` : ''),
      messagingSenderId: envMessagingSenderId,
      appId: envAppId,
      ...(envDatabaseId ? { firestoreDatabaseId: envDatabaseId } : {}),
    };
  }

  return {
    apiKey: envApiKey || appletFirebaseConfig.apiKey,
    authDomain: envAuthDomain || appletFirebaseConfig.authDomain,
    projectId: envProjectId || appletFirebaseConfig.projectId,
    storageBucket: envStorageBucket || appletFirebaseConfig.storageBucket,
    messagingSenderId: envMessagingSenderId || appletFirebaseConfig.messagingSenderId,
    appId: envAppId || appletFirebaseConfig.appId,
    firestoreDatabaseId: envDatabaseId || appletFirebaseConfig.firestoreDatabaseId || undefined,
  };
}

export function formatVercelEnvVars(cfg: FirebaseWebConfig): string {
  const lines = [
    `VITE_FIREBASE_API_KEY=${cfg.apiKey}`,
    `VITE_FIREBASE_AUTH_DOMAIN=${cfg.authDomain}`,
    `VITE_FIREBASE_PROJECT_ID=${cfg.projectId}`,
    `VITE_FIREBASE_STORAGE_BUCKET=${cfg.storageBucket || ''}`,
    `VITE_FIREBASE_MESSAGING_SENDER_ID=${cfg.messagingSenderId || ''}`,
    `VITE_FIREBASE_APP_ID=${cfg.appId || ''}`,
  ];
  if (cfg.firestoreDatabaseId) {
    lines.push(`VITE_FIREBASE_DATABASE_ID=${cfg.firestoreDatabaseId}`);
  }
  return lines.join('\n');
}

let sessionServerUnchanged = false;

function getVersionStorageKey(): string {
  return `${SERVER_VERSION_SIG_KEY_PREFIX}${firebaseConfig.projectId || 'default'}_${firebaseConfig.firestoreDatabaseId || 'default'}`;
}

export function buildSyncStatusSignature(status: SyncStatus | null | undefined): string {
  if (!status) return '';
  return `${status.source}|${status.totalRecords}|${status.lastUpdated}|${status.fileCount || 0}`;
}

export function updateLocalServerVersionSignature(
  status: SyncStatus | null | undefined,
  markUnchanged: boolean = true
): void {
  const sig = buildSyncStatusSignature(status);
  if (!sig) return;
  try {
    localStorage.setItem(getVersionStorageKey(), sig);
  } catch {
    // ignore
  }
  sessionServerUnchanged = markUnchanged;
}

export function invalidateLocalServerVersionCache(): void {
  sessionServerUnchanged = false;
  try {
    localStorage.removeItem(getVersionStorageKey());
  } catch {
    // ignore
  }
}

export function isServerDataUnchanged(): boolean {
  return sessionServerUnchanged;
}

/**
 * Khởi tạo Firestore với Offline Persistence (persistentLocalCache + IndexedDB đa tab)
 * giúp giữ dữ liệu tra cứu trên trình duyệt và giảm lượt đọc server khi dữ liệu chưa thay đổi.
 */
function initFirestoreWithPersistence(targetApp: FirebaseApp, databaseId?: string): Firestore {
  const dbIdArg = databaseId || undefined;
  try {
    return initializeFirestore(
      targetApp,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      dbIdArg
    );
  } catch {
    try {
      return initializeFirestore(
        targetApp,
        {
          localCache: persistentLocalCache({
            tabManager: persistentSingleTabManager({ forceOwnership: false }),
          }),
        },
        dbIdArg
      );
    } catch {
      return dbIdArg ? getFirestore(targetApp, dbIdArg) : getFirestore(targetApp);
    }
  }
}

export let firebaseConfig: FirebaseWebConfig = resolveInitialConfig();
export let app: FirebaseApp = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export let auth: Auth = getAuth(app);
export let db: Firestore = initFirestoreWithPersistence(app, firebaseConfig.firestoreDatabaseId);

export function getCurrentDbQuotaKey(): string {
  const todayUtc = new Date().toISOString().slice(0, 10);
  return `gdqp_quota_write_exhausted_${firebaseConfig.projectId}_${firebaseConfig.firestoreDatabaseId || 'default'}_${todayUtc}`;
}

/**
 * Chấm dứt WriteStream đang bị kẹt vòng lặp backoff (khi gặp lỗi quota) nhưng vẫn giữ nguyên Auth
 * và tạo lại instance Firestore sạch để tiếp tục đọc dữ liệu.
 */
export async function resetFirestoreWriteStream(): Promise<void> {
  try {
    await terminate(db);
  } catch (err) {
    console.warn('Không thể terminate Firestore instance cũ:', err);
  }
  db = initFirestoreWithPersistence(app, firebaseConfig.firestoreDatabaseId);
}

/**
 * Lưu cấu hình Firebase mới từ giao diện No-Code và khởi tạo lại kết nối ngay lập tức
 */
export function saveAndReconnectFirebase(config: FirebaseWebConfig): boolean {
  try {
    localStorage.setItem(CUSTOM_FIREBASE_CONFIG_KEY, JSON.stringify(config));
    firebaseConfig = config;
    sessionServerUnchanged = false;
    const customAppName = `ctu_custom_${Date.now()}`;
    app = initializeApp(config, customAppName);
    auth = getAuth(app);
    db = initFirestoreWithPersistence(app, config.firestoreDatabaseId);
    return true;
  } catch (err) {
    console.error('Lỗi khởi tạo Firebase từ cấu hình mới:', err);
    return false;
  }
}

/**
 * Khôi phục về cấu hình Firebase mặc định đã cấp sẵn cho ứng dụng
 */
export function resetToDefaultFirebaseConfig(): void {
  try {
    localStorage.removeItem(CUSTOM_FIREBASE_CONFIG_KEY);
  } catch {
    // ignore
  }
  firebaseConfig = resolveInitialConfig();
  sessionServerUnchanged = false;
  app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
  auth = getAuth(app);
  db = initFirestoreWithPersistence(app, firebaseConfig.firestoreDatabaseId);
}

/**
 * Kiểm tra chi tiết kết nối tới máy chủ Cloud Firestore và trả về thông tin chẩn đoán
 */
export async function testFirestoreConnectionDetailed(): Promise<FirestoreConnectionDiagnostics> {
  const projectId = firebaseConfig.projectId || '(chưa cấu hình)';
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

  if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
    return {
      ok: false,
      projectId,
      databaseId,
      errorCode: 'missing-config',
      errorMessage:
        'Thiếu apiKey hoặc projectId của Firebase. Hãy cấu hình biến môi trường VITE_FIREBASE_* trên Vercel hoặc dán firebaseConfig trong Cài đặt.',
    };
  }

  try {
    const snap = await getDocFromServer(doc(db, 'gdqp_meta', 'status'));
    let parsedStatus: SyncStatus | null = null;
    if (snap.exists()) {
      const raw = snap.data() as Partial<SyncStatus> & { source?: string };
      parsedStatus = {
        source: raw.source === 'demo_data' ? 'demo_data' : 'local_excel',
        totalRecords: Number(raw.totalRecords || 0),
        lastUpdated: String(raw.lastUpdated || new Date().toLocaleDateString('vi-VN')),
        fileCount: Number(raw.fileCount || 0),
        fileNames: Array.isArray(raw.fileNames) ? raw.fileNames : [],
      };
      const newSig = buildSyncStatusSignature(parsedStatus);
      let prevSig = '';
      try {
        prevSig = localStorage.getItem(getVersionStorageKey()) || '';
      } catch {
        prevSig = '';
      }
      sessionServerUnchanged = Boolean(prevSig && prevSig === newSig);
      updateLocalServerVersionSignature(parsedStatus, sessionServerUnchanged);
    }

    return {
      ok: true,
      projectId,
      databaseId,
      syncStatus: parsedStatus,
      serverUnchanged: sessionServerUnchanged,
    };
  } catch (error: unknown) {
    const code = (error as { code?: string } | null)?.code || '';
    const rawMsg = error instanceof Error ? error.message : String(error);
    const lower = `${code} ${rawMsg}`.toLowerCase();

    // Nếu mất mạng / client offline nhưng đã có cache trước đó, cho phép dùng Offline Persistence
    if (lower.includes('offline') || lower.includes('unavailable')) {
      sessionServerUnchanged = true;
    }

    let friendlyMsg = rawMsg;
    if (lower.includes('permission-denied') || lower.includes('insufficient')) {
      friendlyMsg = `Firestore Rules trên dự án [${projectId}] đang chặn quyền đọc (permission-denied). Hãy cập nhật và Publish bộ Firestore Rules chuẩn trong Hướng dẫn.`;
    } else if (lower.includes('not-found') || (lower.includes('database') && lower.includes('not found'))) {
      friendlyMsg = `Không tìm thấy Firestore Database "${databaseId}" trên dự án [${projectId}]. Nếu dùng dự án Firebase riêng, hãy xóa biến VITE_FIREBASE_DATABASE_ID (để mặc định "(default)").`;
    } else if (lower.includes('offline') || lower.includes('unavailable') || lower.includes('network')) {
      friendlyMsg = `Không thể kết nối tới Cloud Firestore [${projectId} / ${databaseId}] (đang dùng bộ nhớ đệm Offline nếu đã lưu trước đó).`;
    } else if (lower.includes('api-key') || lower.includes('invalid-argument')) {
      friendlyMsg = `Thông số firebaseConfig (${projectId}) chưa chính xác hoặc API Key bị giới hạn HTTP Referrer.`;
    }

    return {
      ok: false,
      projectId,
      databaseId,
      errorCode: code || 'connection-error',
      errorMessage: friendlyMsg,
    };
  }
}

/**
 * Kiểm tra kết nối trực tiếp tới máy chủ Cloud Firestore khi khởi động ứng dụng
 */
export async function testFirestoreConnection(): Promise<boolean> {
  const res = await testFirestoreConnectionDetailed();
  return res.ok;
}
