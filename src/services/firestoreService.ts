import {
  doc,
  getDoc,
  getDocFromCache,
  setDoc,
  deleteDoc,
  writeBatch,
  collection,
  getDocs,
  getDocsFromCache,
  getCountFromServer,
  limit,
  query,
  where,
  orderBy,
  startAfter,
  Query,
  QuerySnapshot,
  QueryDocumentSnapshot,
  DocumentData,
} from 'firebase/firestore';
import {
  db,
  auth,
  firebaseConfig,
  getCurrentDbQuotaKey,
  resetFirestoreWriteStream,
  isServerDataUnchanged,
  updateLocalServerVersionSignature,
} from './firebaseConfig';
import { CertificateRecord, SyncStatus, DataSourceType } from '../types/certificate';
import { INITIAL_DEMO_RECORDS } from './mockData';

const COLLECTION_CERTIFICATES = 'gdqp_certificates';
const COLLECTION_META = 'gdqp_meta';
const DOC_STATUS = 'status';

export const FIRESTORE_QUOTA_CONSOLE_URL =
  'https://console.firebase.google.com/project/gen-lang-client-0366484892/firestore/databases/ai-studio-tracuchngchgdqpa-66e93f04-989f-486c-ac2f-e76374fe18b0/data?openUpgradeDialog=true';

export const FIRESTORE_PRICING_URL = 'https://firebase.google.com/pricing#cloud-firestore';

const quotaListeners = new Set<(exhausted: boolean) => void>();

export function isQuotaExceededError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const code = (error as { code?: string } | null)?.code?.toLowerCase() || '';
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('free daily write units') ||
    msg.includes('__write_backoff_stalled__')
  );
}

export function hasFirestoreWriteQuotaExceeded(): boolean {
  try {
    return localStorage.getItem(getCurrentDbQuotaKey()) === '1';
  } catch {
    return false;
  }
}

export function markFirestoreWriteQuotaExceeded(): void {
  try {
    localStorage.setItem(getCurrentDbQuotaKey(), '1');
  } catch {
    // ignore
  }
  quotaListeners.forEach((cb) => cb(true));
}

export function resetFirestoreWriteQuotaFlag(): void {
  try {
    localStorage.removeItem(getCurrentDbQuotaKey());
  } catch {
    // ignore
  }
  quotaListeners.forEach((cb) => cb(false));
}

export function onFirestoreQuotaStatusChange(cb: (exhausted: boolean) => void): () => void {
  quotaListeners.add(cb);
  return () => {
    quotaListeners.delete(cb);
  };
}

export const QUOTA_EXCEEDED_VI_MESSAGE =
  'Đã vượt giới hạn lượt ghi miễn phí trong ngày (Free daily write units — Quota exceeded) của cơ sở dữ liệu Firestore mặc định. Hạn mức sẽ tự động đặt lại vào ngày mai. Bạn vẫn có thể tra cứu dữ liệu hiện có hoặc dán firebaseConfig của dự án cá nhân trong Cài đặt.';

/**
 * Chạy thao tác ghi Firestore với cơ chế phát hiện nhanh lỗi Quota / WriteStream backoff
 * và ngắt WriteStream kịp thời để không bị treo hoặc lặp log lỗi liên tục.
 */
async function runWriteWithQuotaGuard<T>(
  operation: () => Promise<T>,
  timeoutMs: number = 8000
): Promise<T> {
  if (hasFirestoreWriteQuotaExceeded()) {
    throw new Error(QUOTA_EXCEEDED_VI_MESSAGE);
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error('__WRITE_BACKOFF_STALLED__'));
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([operation(), timeoutPromise]);
    return result;
  } catch (err: unknown) {
    const isStalled =
      err instanceof Error && err.message.includes('__WRITE_BACKOFF_STALLED__');
    if (isStalled || isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      await resetFirestoreWriteStream();
      throw new Error(QUOTA_EXCEEDED_VI_MESSAGE);
    }
    throw err;
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

/**
 * Chuẩn hóa đối tượng chứng chỉ trước khi ghi lên Firestore (loại bỏ undefined, khớp 100% Firestore Rules)
 */
function normalizeRecordForFirestore(record: CertificateRecord): Record<string, unknown> {
  const cleanMssv = record.mssv.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return {
    id: String(record.id || cleanMssv).slice(0, 128),
    stt: record.stt !== undefined && record.stt !== null ? record.stt : '',
    soHieuChungChi: String(record.soHieuChungChi || '').trim().slice(0, 100),
    soVaoSoGoc: String(record.soVaoSoGoc || '').trim().slice(0, 100),
    tenChungChi: String(record.tenChungChi || 'Chứng chỉ Giáo dục Quốc phòng và An ninh').slice(0, 200),
    hoVaTen: String(record.hoVaTen || '').trim().slice(0, 150),
    mssv: cleanMssv.slice(0, 64),
    ngaySinh: String(record.ngaySinh || '').trim().slice(0, 50),
    noiSinh: String(record.noiSinh || '').trim().slice(0, 150),
    gioiTinh: String(record.gioiTinh || '').trim().slice(0, 30),
    danToc: String(record.danToc || '').trim().slice(0, 50),
    khoaHoc: String(record.khoaHoc || '').trim().slice(0, 100),
    nganhDaoTao: String(record.nganhDaoTao || '').trim().slice(0, 150),
    xepLoai: String(record.xepLoai || '').trim().slice(0, 60),
    ngayCap: String(record.ngayCap || '').trim().slice(0, 60),
    donViCap: String(record.donViCap || 'Trung tâm GDQP&AN - Đại học Cần Thơ').slice(0, 200),
    fileName: String(record.fileName || '').slice(0, 255),
    updatedAt: new Date().toISOString(),
  };
}

export function formatFirestoreReadErrorVi(error: unknown): string {
  const code = ((error as { code?: string } | null)?.code || '').toLowerCase();
  const rawMsg = error instanceof Error ? error.message : String(error);
  const lower = `${code} ${rawMsg}`.toLowerCase();
  const projectId = firebaseConfig.projectId || '(chưa rõ)';
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

  if (lower.includes('permission-denied') || lower.includes('insufficient')) {
    return `Firestore Rules trên dự án [${projectId}] đang chặn quyền truy cập (permission-denied). Hãy kiểm tra và Publish lại bộ Firestore Rules chuẩn trong Hướng dẫn.`;
  }
  if (lower.includes('not-found') || (lower.includes('database') && lower.includes('not found'))) {
    return `Không tìm thấy Firestore Database "${databaseId}" trên dự án [${projectId}]. Nếu dùng dự án Firebase riêng trên Vercel, hãy xóa biến VITE_FIREBASE_DATABASE_ID để dùng "(default)".`;
  }
  if (lower.includes('offline') || lower.includes('unavailable') || lower.includes('failed-precondition')) {
    return `Không thể kết nối tới Cloud Firestore [${projectId} / ${databaseId}]. Kiểm tra kết nối mạng, API Key hoặc cấu hình biến môi trường trên Vercel.`;
  }
  if (lower.includes('invalid-argument') || lower.includes('api-key')) {
    return `Cấu hình Firebase [${projectId}] chưa hợp lệ hoặc API Key bị giới hạn tên miền (HTTP Referrers).`;
  }
  return rawMsg;
}

/**
 * Tra cứu 1 chứng chỉ từ Cloud Firestore theo MSSV kèm bộ nhớ đệm Offline Persistence
 * (Ưu tiên đọc từ cache cục bộ khi dữ liệu server chưa thay đổi để tiết kiệm lượt đọc)
 */
export async function fetchRecordFromCloudWithStatus(
  mssv: string,
  forceServer: boolean = false
): Promise<{ record: CertificateRecord | null; fromCache?: boolean; error?: string }> {
  if (!mssv) return { record: null };
  const rawUpper = mssv.trim().toUpperCase();
  const cleanMssv = rawUpper.replace(/[^A-Z0-9_-]/g, '');
  if (!cleanMssv) return { record: null };

  const primaryRef = doc(db, COLLECTION_CERTIFICATES, cleanMssv);

  // 1. Đọc từ cache cục bộ Firestore trước nếu dữ liệu server chưa thay đổi
  if (!forceServer && isServerDataUnchanged()) {
    try {
      const cachedSnap = await getDocFromCache(primaryRef);
      if (cachedSnap.exists()) {
        return { record: cachedSnap.data() as CertificateRecord, fromCache: true };
      }
      if (rawUpper && rawUpper !== cleanMssv && !rawUpper.includes('/')) {
        const altCached = await getDocFromCache(doc(db, COLLECTION_CERTIFICATES, rawUpper));
        if (altCached.exists()) {
          return { record: altCached.data() as CertificateRecord, fromCache: true };
        }
      }
    } catch {
      // Cache miss -> fallback sang getDoc bên dưới
    }
  }

  // 2. Đọc 1 lần từ server (tự lưu vào persistentLocalCache cho các lần sau)
  try {
    const snap = await getDoc(primaryRef);
    if (snap.exists()) {
      return {
        record: snap.data() as CertificateRecord,
        fromCache: snap.metadata.fromCache,
      };
    }
    if (rawUpper && rawUpper !== cleanMssv && !rawUpper.includes('/')) {
      const altSnap = await getDoc(doc(db, COLLECTION_CERTIFICATES, rawUpper));
      if (altSnap.exists()) {
        return {
          record: altSnap.data() as CertificateRecord,
          fromCache: altSnap.metadata.fromCache,
        };
      }
    }
    return { record: null };
  } catch (error) {
    console.warn(`Lỗi truy vấn Firestore cho MSSV ${cleanMssv}:`, error);
    return { record: null, error: formatFirestoreReadErrorVi(error) };
  }
}

/**
 * Tra cứu 1 chứng chỉ từ Cloud Firestore theo MSSV (Khách / Sinh viên dùng công khai)
 */
export async function fetchRecordFromCloud(mssv: string): Promise<CertificateRecord | null> {
  const res = await fetchRecordFromCloudWithStatus(mssv);
  return res.record;
}

/**
 * Đọc siêu dữ liệu đồng bộ từ Cloud Firestore kèm chẩn đoán lỗi (ưu tiên cache nếu server chưa đổi)
 */
export async function fetchCloudSyncStatusDetailed(forceServer: boolean = false): Promise<{
  status: SyncStatus | null;
  error?: string;
}> {
  const docRef = doc(db, COLLECTION_META, DOC_STATUS);

  const parseSnap = (raw: Partial<SyncStatus> & { source?: string }): SyncStatus => ({
    source: raw.source === 'demo_data' ? 'demo_data' : 'local_excel',
    totalRecords: Number(raw.totalRecords || 0),
    lastUpdated: String(raw.lastUpdated || new Date().toLocaleDateString('vi-VN')),
    fileCount: Number(raw.fileCount || 0),
    fileNames: Array.isArray(raw.fileNames) ? raw.fileNames : [],
  });

  if (!forceServer && isServerDataUnchanged()) {
    try {
      const cachedSnap = await getDocFromCache(docRef);
      if (cachedSnap.exists()) {
        return {
          status: parseSnap(cachedSnap.data() as Partial<SyncStatus> & { source?: string }),
        };
      }
    } catch {
      // Cache miss -> query below
    }
  }

  try {
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const parsed = parseSnap(snap.data() as Partial<SyncStatus> & { source?: string });
      updateLocalServerVersionSignature(parsed, true);
      return { status: parsed };
    }

    // Nếu gdqp_meta/status chưa tồn tại nhưng Cán bộ đã đăng nhập, thử đếm thực tế trên collection
    if (auth.currentUser) {
      try {
        const cloudCount = await countCertificatesOnCloud();
        if (cloudCount > 0) {
          return {
            status: {
              source: 'local_excel',
              totalRecords: cloudCount,
              lastUpdated: new Date().toLocaleDateString('vi-VN'),
              fileCount: 0,
              fileNames: [],
            },
          };
        }
      } catch {
        // ignore fallback count failure
      }
    }

    return { status: null };
  } catch (error) {
    console.warn('Lỗi đọc siêu dữ liệu từ Firestore:', error);
    return { status: null, error: formatFirestoreReadErrorVi(error) };
  }
}

/**
 * Đọc siêu dữ liệu đồng bộ từ Cloud Firestore
 */
export async function fetchCloudSyncStatus(
  forceServer: boolean = false
): Promise<SyncStatus | null> {
  const res = await fetchCloudSyncStatusDetailed(forceServer);
  return res.status;
}

/**
 * Lưu trạng thái dữ liệu lên Firestore (gdqp_meta/status)
 * để các thiết bị khác tự động nhận thống kê mới nhất khi truy cập.
 */
export async function saveCloudSyncStatus(
  status: SyncStatus
): Promise<{ success: boolean; needsAuth?: boolean; error?: string }> {
  if (!auth.currentUser) {
    return {
      success: false,
      needsAuth: true,
      error: 'Cần đăng nhập Google Admin (Firebase Auth) để đồng bộ cấu hình sang các máy khác.',
    };
  }

  const payload: Record<string, unknown> = {
    source: status.source === 'demo_data' ? 'demo_data' : 'local_excel',
    totalRecords: Number(status.totalRecords || 0),
    lastUpdated: String(status.lastUpdated || new Date().toLocaleString('vi-VN')).slice(0, 64),
    fileCount: Number(status.fileCount || 0),
    fileNames: Array.isArray(status.fileNames)
      ? status.fileNames.slice(0, 500).map((fn) => String(fn).slice(0, 255))
      : [],
  };

  try {
    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), payload, { merge: true }),
      8000
    );
    return { success: true };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError = rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    return {
      success: false,
      needsAuth: isPermError,
      error: isPermError
        ? 'Tài khoản hiện tại chưa được cấp quyền ghi cấu hình lên Firestore (kiểm tra email Admin hoặc Firestore Rules).'
        : rawMsg,
    };
  }
}

export interface PaginatedCertificatesResult {
  records: CertificateRecord[];
  lastCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
  fromCache: boolean;
}

/**
 * Phân trang danh sách chứng chỉ trên Cloud Firestore bằng .limit(20|50) + startAfter()
 * Sử dụng getDocs() đọc 1 lần (không dùng onSnapshot) & ưu tiên cache cục bộ khi server chưa đổi.
 */
export async function fetchCertificatesPageForAdmin(options?: {
  pageSize?: 20 | 50;
  mssvPrefix?: string;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  forceServer?: boolean;
}): Promise<PaginatedCertificatesResult> {
  const safePageSize = options?.pageSize === 50 ? 50 : 20;
  const mssvPrefix = options?.mssvPrefix || '';
  const cursor = options?.cursor || null;
  const forceServer = Boolean(options?.forceServer);

  try {
    const cleanPrefix = mssvPrefix.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const colRef = collection(db, COLLECTION_CERTIFICATES);

    const constraints = cleanPrefix
      ? [
          where('mssv', '>=', cleanPrefix),
          where('mssv', '<=', cleanPrefix + '\uf8ff'),
          orderBy('mssv'),
          ...(cursor ? [startAfter(cursor)] : []),
          limit(safePageSize + 1),
        ]
      : [
          where('mssv', '>=', ''),
          where('mssv', '<=', '\uf8ff'),
          orderBy('mssv'),
          ...(cursor ? [startAfter(cursor)] : []),
          limit(safePageSize + 1),
        ];

    const q = query(colRef, ...constraints);

    let snap: QuerySnapshot<DocumentData> | null = null;
    if (!forceServer && isServerDataUnchanged()) {
      try {
        const cached = await getDocsFromCache(q);
        if (!cached.empty) {
          snap = cached;
        }
      } catch {
        // Cache miss -> query below
      }
    }

    if (!snap) {
      snap = await getDocs(q);
    }

    const hasMore = snap.docs.length > safePageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, safePageSize) : snap.docs;
    const lastCursor = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

    return {
      records: pageDocs.map((d) => d.data() as CertificateRecord),
      lastCursor,
      hasMore,
      fromCache: snap.metadata.fromCache,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION_CERTIFICATES);
  }
}

/**
 * Lấy 1 trang chứng chỉ đầu tiên cho Cán bộ quản lý (mặc định limit 20)
 */
export async function fetchCertificatesForAdmin(
  limitCount: 20 | 50 = 20,
  mssvPrefix: string = ''
): Promise<CertificateRecord[]> {
  const res = await fetchCertificatesPageForAdmin({
    pageSize: limitCount,
    mssvPrefix,
  });
  return res.records;
}

export interface PaginatedCloudNameSearchResult {
  matches: CertificateRecord[];
  lastCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
  scannedCount: number;
}

/**
 * Tìm kiếm theo Họ tên trên Cloud bằng phân trang limit(50) + startAfter()
 * Tránh đọc toàn bộ hàng chục nghìn tài liệu chỉ trong 1 lần tìm kiếm.
 */
export async function searchCertificatesByNameOnCloud(
  nameQuery: string,
  options?: {
    maxMatches?: number;
    maxPages?: number;
    cursor?: QueryDocumentSnapshot<DocumentData> | null;
    forceServer?: boolean;
  }
): Promise<PaginatedCloudNameSearchResult> {
  if (!auth.currentUser || !nameQuery.trim()) {
    return { matches: [], lastCursor: null, hasMore: false, scannedCount: 0 };
  }
  const maxMatches = options?.maxMatches ?? 20;
  const maxPages = options?.maxPages ?? 4; // Tối đa 4 x 50 = 200 hồ sơ mỗi lần bấm tìm
  const forceServer = Boolean(options?.forceServer);

  const norm = (s: string) =>
    String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

  const target = norm(nameQuery);
  if (!target) {
    return { matches: [], lastCursor: null, hasMore: false, scannedCount: 0 };
  }

  const matches: CertificateRecord[] = [];
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = options?.cursor || null;
  const PAGE_SIZE = 50;
  let pages = 0;
  let scannedCount = 0;
  let reachedEnd = false;

  while (pages < maxPages && matches.length < maxMatches) {
    const q: Query<DocumentData> = lastDoc
      ? query(
          collection(db, COLLECTION_CERTIFICATES),
          where('mssv', '>=', ''),
          where('mssv', '<=', '\uf8ff'),
          orderBy('mssv'),
          startAfter(lastDoc),
          limit(PAGE_SIZE)
        )
      : query(
          collection(db, COLLECTION_CERTIFICATES),
          where('mssv', '>=', ''),
          where('mssv', '<=', '\uf8ff'),
          orderBy('mssv'),
          limit(PAGE_SIZE)
        );

    let snap: QuerySnapshot<DocumentData> | null = null;
    if (!forceServer && isServerDataUnchanged()) {
      try {
        const cached = await getDocsFromCache(q);
        if (!cached.empty) {
          snap = cached;
        }
      } catch {
        // Cache miss
      }
    }
    if (!snap) {
      snap = await getDocs(q);
    }

    if (snap.empty) {
      reachedEnd = true;
      break;
    }

    scannedCount += snap.docs.length;
    for (const d of snap.docs) {
      const rec = d.data() as CertificateRecord;
      if (norm(rec.hoVaTen || '').includes(target) || norm(rec.mssv || '').includes(target)) {
        matches.push(rec);
        if (matches.length >= maxMatches) break;
      }
    }

    lastDoc = snap.docs[snap.docs.length - 1];
    pages++;
    if (snap.docs.length < PAGE_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  return {
    matches,
    lastCursor: lastDoc,
    hasMore: !reachedEnd && lastDoc !== null,
    scannedCount,
  };
}

/**
 * Đếm tổng số chứng chỉ hiện có trên Cloud bằng aggregation server (cực nhanh)
 */
async function countCertificatesOnCloud(): Promise<number> {
  const q = query(
    collection(db, COLLECTION_CERTIFICATES),
    where('mssv', '>=', ''),
    where('mssv', '<=', '\uf8ff')
  );
  const snap = await getCountFromServer(q);
  return snap.data().count;
}

/**
 * Ghi song song nhiều lô Batch (tối đa 450 bản ghi/lô, chạy 4 lô cùng lúc)
 */
async function commitBatchesWithConcurrency(
  records: CertificateRecord[],
  prefixMessage: string,
  onProgress?: (message: string, percent: number) => void
): Promise<number> {
  const BATCH_SIZE = 450;
  const CONCURRENCY = 4;

  // Khử trùng MSSV ngay trong tập dữ liệu đầu vào trước khi gửi batch
  const dedupMap = new Map<string, CertificateRecord>();
  for (const r of records) {
    if (!r.mssv) continue;
    const clean = r.mssv.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (clean) {
      dedupMap.set(clean, { ...r, mssv: clean });
    }
  }
  const uniqueRecords = Array.from(dedupMap.values());
  const total = uniqueRecords.length;
  if (total === 0) return 0;

  const batches: { batch: ReturnType<typeof writeBatch>; count: number }[] = [];
  for (let i = 0; i < total; i += BATCH_SIZE) {
    const chunk = uniqueRecords.slice(i, i + BATCH_SIZE);
    const batch = writeBatch(db);

    for (const record of chunk) {
      const normalized = normalizeRecordForFirestore(record);
      const docRef = doc(db, COLLECTION_CERTIFICATES, normalized.mssv as string);
      batch.set(docRef, normalized, { merge: true });
    }
    batches.push({ batch, count: chunk.length });
  }

  if (hasFirestoreWriteQuotaExceeded()) {
    throw new Error(QUOTA_EXCEEDED_VI_MESSAGE);
  }

  let uploaded = 0;
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const group = batches.slice(i, i + CONCURRENCY);
    await runWriteWithQuotaGuard(
      () => Promise.all(group.map((g) => g.batch.commit())),
      15000
    );
    uploaded += group.reduce((sum, g) => sum + g.count, 0);

    const pct = Math.min(95, Math.round((uploaded / total) * 90));
    if (onProgress) {
      onProgress(
        `${prefixMessage}: ${uploaded.toLocaleString('vi-VN')}/${total.toLocaleString('vi-VN')} chứng chỉ...`,
        pct
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return uploaded;
}

/**
 * Lưu mảng chứng chỉ lên Cloud Firestore
 */
export async function saveRecordsToCloud(
  records: CertificateRecord[],
  source: DataSourceType,
  fileNames: string[],
  onProgress?: (message: string, percent: number) => void
): Promise<{ success: boolean; totalUploaded: number; error?: string }> {
  if (!records || records.length === 0) {
    return { success: false, totalUploaded: 0, error: 'Không có dữ liệu chứng chỉ để lưu.' };
  }

  try {
    const uploaded = await commitBatchesWithConcurrency(records, 'Đang lưu lên đám mây', onProgress);

    let totalInCloud = uploaded;
    try {
      totalInCloud = await countCertificatesOnCloud();
    } catch {
      totalInCloud = uploaded;
    }

    const statusData: SyncStatus = {
      source,
      totalRecords: totalInCloud,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: fileNames.length,
      fileNames: fileNames.slice(0, 500),
    };

    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), statusData, { merge: true }),
      8000
    );
    updateLocalServerVersionSignature(statusData, false);

    if (onProgress) {
      onProgress(`Đã lưu trữ vĩnh viễn ${uploaded.toLocaleString('vi-VN')} chứng chỉ lên đám mây!`, 100);
    }

    return { success: true, totalUploaded: uploaded };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, totalUploaded: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    try {
      handleFirestoreError(err, OperationType.WRITE, COLLECTION_CERTIFICATES);
    } catch (formattedErr: unknown) {
      const msg = formattedErr instanceof Error ? formattedErr.message : 'Lỗi không xác định khi lưu Firestore';
      return { success: false, totalUploaded: 0, error: msg };
    }
  }
}

/**
 * Cộng dồn (Append) dữ liệu từ file Excel mới vào Cloud Firestore mà không ghi đè dữ liệu cũ.
 * Thống kê chính xác số lượng bản ghi thêm mới vs cập nhật trùng MSSV.
 */
export async function appendRecordsToCloud(
  records: CertificateRecord[],
  source: DataSourceType,
  fileName: string,
  onProgress?: (message: string, percent: number) => void
): Promise<{
  success: boolean;
  totalUploaded: number;
  newlyAddedCount: number;
  updatedDuplicateCount: number;
  totalInCloud: number;
  error?: string;
}> {
  if (!records || records.length === 0) {
    return {
      success: false,
      totalUploaded: 0,
      newlyAddedCount: 0,
      updatedDuplicateCount: 0,
      totalInCloud: 0,
      error: 'Không có dữ liệu chứng chỉ để lưu.',
    };
  }

  try {
    let countBefore = 0;
    try {
      countBefore = await countCertificatesOnCloud();
    } catch {
      const meta = await fetchCloudSyncStatus();
      countBefore = meta?.totalRecords || 0;
    }

    const uploaded = await commitBatchesWithConcurrency(
      records,
      `Đang nạp file [${fileName}]`,
      onProgress
    );

    const existingMeta = await fetchCloudSyncStatus();
    const existingFiles =
      existingMeta && Array.isArray(existingMeta.fileNames) ? existingMeta.fileNames : [];
    const updatedFiles = (existingFiles.includes(fileName)
      ? existingFiles
      : [...existingFiles, fileName]
    ).slice(0, 500);

    let totalInCloud = countBefore + uploaded;
    try {
      totalInCloud = await countCertificatesOnCloud();
    } catch {
      totalInCloud = countBefore + uploaded;
    }

    const newlyAddedCount = Math.max(0, totalInCloud - countBefore);
    const updatedDuplicateCount = Math.max(0, uploaded - newlyAddedCount);

    const statusData: SyncStatus = {
      source,
      totalRecords: totalInCloud,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: updatedFiles.length,
      fileNames: updatedFiles,
    };

    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), statusData, { merge: true }),
      8000
    );
    updateLocalServerVersionSignature(statusData, false);

    if (onProgress) {
      onProgress(
        `Đã nạp ${uploaded.toLocaleString('vi-VN')} chứng chỉ từ [${fileName}] (Thêm mới: ${newlyAddedCount}, Cập nhật trùng: ${updatedDuplicateCount})!`,
        100
      );
    }

    return {
      success: true,
      totalUploaded: uploaded,
      newlyAddedCount,
      updatedDuplicateCount,
      totalInCloud,
    };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return {
        success: false,
        totalUploaded: 0,
        newlyAddedCount: 0,
        updatedDuplicateCount: 0,
        totalInCloud: 0,
        error: QUOTA_EXCEEDED_VI_MESSAGE,
      };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError = rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    const friendlyError = isPermError
      ? 'Chưa đủ quyền ghi lên Firestore. Vui lòng đăng nhập tài khoản Cán bộ Quản trị (Firebase Auth) để thực hiện thao tác này.'
      : rawMsg;
    console.error('Lỗi nạp file vào Firestore:', err);
    return {
      success: false,
      totalUploaded: 0,
      newlyAddedCount: 0,
      updatedDuplicateCount: 0,
      totalInCloud: 0,
      error: friendlyError,
    };
  }
}

/**
 * Xóa 01 dòng chứng chỉ cụ thể trên Cloud Firestore (Yêu cầu quyền Cán bộ Admin)
 */
export async function deleteRecordFromCloud(mssv: string): Promise<{ success: boolean; totalInCloud: number; error?: string }> {
  const cleanMssv = mssv.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!cleanMssv) {
    return { success: false, totalInCloud: 0, error: 'MSSV không hợp lệ.' };
  }

  try {
    await runWriteWithQuotaGuard(
      () => deleteDoc(doc(db, COLLECTION_CERTIFICATES, cleanMssv)),
      8000
    );

    const existingMeta = await fetchCloudSyncStatus();
    let totalInCloud = Math.max(0, (existingMeta?.totalRecords || 1) - 1);
    try {
      totalInCloud = await countCertificatesOnCloud();
    } catch {
      // keep fallback count
    }

    const updatedStatus: SyncStatus = {
      source: existingMeta?.source || 'local_excel',
      totalRecords: totalInCloud,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: existingMeta?.fileCount || 0,
      fileNames: existingMeta?.fileNames || [],
    };
    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), updatedStatus, { merge: true }),
      8000
    );
    updateLocalServerVersionSignature(updatedStatus, false);

    return { success: true, totalInCloud };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, totalInCloud: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError = rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    return {
      success: false,
      totalInCloud: 0,
      error: isPermError
        ? 'Bạn cần đăng nhập tài khoản Cán bộ Quản trị (Firebase Auth) để xóa dữ liệu trên Cloud.'
        : rawMsg,
    };
  }
}

/**
 * Xóa toàn bộ dữ liệu chứng chỉ đang lưu trên Cloud Firestore (Yêu cầu quyền Cán bộ Admin)
 */
export async function clearAllCertificatesFromCloud(
  onProgress?: (message: string, percent: number) => void
): Promise<{ success: boolean; error?: string }> {
  if (hasFirestoreWriteQuotaExceeded()) {
    return { success: false, error: QUOTA_EXCEEDED_VI_MESSAGE };
  }
  try {
    if (onProgress) onProgress('Đang đếm và xóa phân trang dữ liệu trên Cloud...', 5);

    let estimatedTotal = 0;
    try {
      estimatedTotal = await countCertificatesOnCloud();
    } catch {
      estimatedTotal = 0;
    }

    const PAGE_DELETE_SIZE = 400;
    let deleted = 0;

    while (true) {
      const pageSnap = await getDocs(
        query(
          collection(db, COLLECTION_CERTIFICATES),
          where('mssv', '>=', ''),
          where('mssv', '<=', '\uf8ff'),
          orderBy('mssv'),
          limit(PAGE_DELETE_SIZE)
        )
      );
      if (pageSnap.empty) break;

      const batch = writeBatch(db);
      for (const docSnap of pageSnap.docs) {
        batch.delete(docSnap.ref);
      }
      await runWriteWithQuotaGuard(() => batch.commit(), 15000);
      deleted += pageSnap.docs.length;

      const pct =
        estimatedTotal > 0
          ? Math.min(95, 5 + Math.round((deleted / estimatedTotal) * 88))
          : 50;
      if (onProgress) {
        onProgress(
          `Đang xóa phân trang: ${deleted.toLocaleString('vi-VN')}${
            estimatedTotal > 0 ? `/${estimatedTotal.toLocaleString('vi-VN')}` : ''
          } chứng chỉ...`,
          pct
        );
      }
      if (pageSnap.docs.length < PAGE_DELETE_SIZE) break;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const emptyStatus: SyncStatus = {
      source: 'local_excel',
      totalRecords: 0,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: 0,
      fileNames: [],
    };
    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), emptyStatus),
      8000
    );
    updateLocalServerVersionSignature(emptyStatus, false);

    if (onProgress) onProgress('Đã xóa sạch toàn bộ danh sách chứng chỉ trên Cloud Firebase!', 100);
    return { success: true };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError = rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    console.error('Lỗi xóa Firestore:', err);
    return {
      success: false,
      error: isPermError
        ? 'Không đủ quyền xóa dữ liệu. Vui lòng đăng nhập tài khoản Cán bộ Quản trị (Firebase Auth).'
        : rawMsg,
    };
  }
}

/**
 * Đếm số lượng chứng chỉ trên Cloud theo từng tên file đã nạp cộng dồn
 */
export async function fetchFileCountsFromCloud(
  fileNames: string[]
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (!fileNames || fileNames.length === 0 || !auth.currentUser) {
    return counts;
  }

  const uniqueFiles = Array.from(new Set(fileNames.map((f) => f.trim()).filter(Boolean)));
  const CONCURRENCY = 5;

  for (let i = 0; i < uniqueFiles.length; i += CONCURRENCY) {
    const chunk = uniqueFiles.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (fn) => {
        try {
          const q = query(collection(db, COLLECTION_CERTIFICATES), where('fileName', '==', fn));
          const snap = await getCountFromServer(q);
          counts[fn] = snap.data().count;
        } catch {
          counts[fn] = -1;
        }
      })
    );
  }

  return counts;
}

/**
 * Xóa toàn bộ chứng chỉ thuộc một file Excel đã upload cộng dồn khỏi Cloud Firestore
 */
export async function deleteRecordsByFileNameFromCloud(
  fileName: string,
  onProgress?: (message: string, percent: number) => void
): Promise<{ success: boolean; deletedCount: number; totalInCloud: number; error?: string }> {
  const targetFile = fileName.trim();
  if (!targetFile) {
    return { success: false, deletedCount: 0, totalInCloud: 0, error: 'Tên file không hợp lệ.' };
  }
  if (hasFirestoreWriteQuotaExceeded()) {
    return { success: false, deletedCount: 0, totalInCloud: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
  }

  try {
    if (onProgress) {
      onProgress(`Đang tìm hồ sơ thuộc file [${targetFile}] trên Cloud...`, 10);
    }

    const PAGE_DELETE_SIZE = 400;
    let deletedTotal = 0;
    let useMssvScanFallback = false;

    while (true) {
      try {
        const snap = await getDocs(
          query(
            collection(db, COLLECTION_CERTIFICATES),
            where('fileName', '==', targetFile),
            limit(PAGE_DELETE_SIZE)
          )
        );
        if (snap.empty) break;

        const batch = writeBatch(db);
        for (const d of snap.docs) {
          batch.delete(d.ref);
        }
        await runWriteWithQuotaGuard(() => batch.commit(), 15000);
        deletedTotal += snap.docs.length;
        if (onProgress) {
          onProgress(
            `Đang xóa dữ liệu [${targetFile}]: ${deletedTotal.toLocaleString('vi-VN')} hồ sơ...`,
            Math.min(88, 15 + Math.round(deletedTotal / 20))
          );
        }
        if (snap.docs.length < PAGE_DELETE_SIZE) break;
        await new Promise((resolve) => setTimeout(resolve, 0));
      } catch (queryErr: unknown) {
        const errMsg = (queryErr instanceof Error ? queryErr.message : String(queryErr)).toLowerCase();
        if (!errMsg.includes('permission') && !errMsg.includes('insufficient')) {
          throw queryErr;
        }
        useMssvScanFallback = true;
        break;
      }
    }

    if (useMssvScanFallback) {
      let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
      let scanned = 0;
      const SCAN_PAGE_SIZE = 50;
      let pendingToDelete: QueryDocumentSnapshot<DocumentData>[] = [];

      while (true) {
        const pageQuery: Query<DocumentData> = lastDoc
          ? query(
              collection(db, COLLECTION_CERTIFICATES),
              where('mssv', '>=', ''),
              where('mssv', '<=', '\uf8ff'),
              orderBy('mssv'),
              startAfter(lastDoc),
              limit(SCAN_PAGE_SIZE)
            )
          : query(
              collection(db, COLLECTION_CERTIFICATES),
              where('mssv', '>=', ''),
              where('mssv', '<=', '\uf8ff'),
              orderBy('mssv'),
              limit(SCAN_PAGE_SIZE)
            );
        const pageSnap: QuerySnapshot<DocumentData> = await getDocs(pageQuery);
        if (pageSnap.empty) break;

        for (const d of pageSnap.docs) {
          const fn = String((d.data() as Partial<CertificateRecord>).fileName || '').trim();
          if (fn === targetFile) {
            pendingToDelete.push(d);
          }
        }
        scanned += pageSnap.docs.length;
        if (pendingToDelete.length >= 400) {
          const batch = writeBatch(db);
          for (const d of pendingToDelete.splice(0, 400)) {
            batch.delete(d.ref);
            deletedTotal++;
          }
          await runWriteWithQuotaGuard(() => batch.commit(), 15000);
        }
        if (onProgress) {
          onProgress(
            `Đang quét tìm hồ sơ [${targetFile}]: ${scanned.toLocaleString('vi-VN')} (đã xóa ${deletedTotal})...`,
            50
          );
        }
        lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
        if (pageSnap.docs.length < SCAN_PAGE_SIZE) break;
      }

      if (pendingToDelete.length > 0) {
        const batch = writeBatch(db);
        for (const d of pendingToDelete) {
          batch.delete(d.ref);
          deletedTotal++;
        }
        await runWriteWithQuotaGuard(() => batch.commit(), 15000);
      }
    }

    const totalToDelete = deletedTotal;

    const existingMeta = await fetchCloudSyncStatus(true);
    let totalInCloud = Math.max(0, (existingMeta?.totalRecords || 0) - totalToDelete);
    try {
      totalInCloud = await countCertificatesOnCloud();
    } catch {
      // keep fallback count
    }

    const remainingFiles = (existingMeta?.fileNames || []).filter(
      (fn) => fn.trim() !== targetFile
    );

    const updatedStatus: SyncStatus = {
      source: existingMeta?.source || 'local_excel',
      totalRecords: totalInCloud,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: remainingFiles.length,
      fileNames: remainingFiles,
    };

    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), updatedStatus, { merge: true }),
      8000
    );
    updateLocalServerVersionSignature(updatedStatus, false);

    if (onProgress) {
      onProgress(
        `Đã xóa ${totalToDelete.toLocaleString('vi-VN')} hồ sơ thuộc file [${targetFile}]!`,
        100
      );
    }

    return { success: true, deletedCount: totalToDelete, totalInCloud };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, deletedCount: 0, totalInCloud: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError =
      rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    return {
      success: false,
      deletedCount: 0,
      totalInCloud: 0,
      error: isPermError
        ? 'Không đủ quyền xóa dữ liệu theo file. Vui lòng đăng nhập Google Admin và đảm bảo đã cập nhật Firestore Rules.'
        : rawMsg,
    };
  }
}

export type DuplicateReason =
  | 'so_vao_so'
  | 'ho_ten_ngay_sinh'
  | 'so_hieu_noi_bo'
  | 'mssv_trung';

export interface CloudCertificateEntry {
  docId: string;
  record: CertificateRecord;
  updatedAt?: string;
}

export interface DuplicateGroup {
  groupId: string;
  reasons: string[];
  matchSummary: string;
  recommendedKeepDocId: string;
  entries: CloudCertificateEntry[];
}

function normalizeDuplicateText(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDuplicateDate(value: string): string {
  const cleaned = String(value || '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '—') return '';
  const digitsMatch = cleaned.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (digitsMatch) {
    const d = digitsMatch[1].padStart(2, '0');
    const m = digitsMatch[2].padStart(2, '0');
    const y = digitsMatch[3].length === 2 ? `20${digitsMatch[3]}` : digitsMatch[3];
    return `${d}/${m}/${y}`;
  }
  return normalizeDuplicateText(cleaned);
}

function scoreRecordCompleteness(entry: CloudCertificateEntry): number {
  const r = entry.record;
  let score = 0;
  if (r.hoVaTen && !normalizeDuplicateText(r.hoVaTen).startsWith('SINH VIEN ')) score += 3;
  if (r.ngaySinh && r.ngaySinh !== '—' && r.ngaySinh !== '-') score += 2;
  if (r.noiSinh && r.noiSinh !== '—' && r.noiSinh !== '-') score += 1;
  if (r.nganhDaoTao && r.nganhDaoTao !== '—') score += 2;
  if (r.khoaHoc && r.khoaHoc !== '—') score += 1;
  if (r.soVaoSoGoc && r.soVaoSoGoc !== '—' && r.soVaoSoGoc !== '-') score += 3;
  if (r.soHieuChungChi && r.soHieuChungChi !== '—' && r.soHieuChungChi !== '-') score += 2;
  if (r.ngayCap && r.ngayCap !== '—' && r.ngayCap !== '-') score += 1;
  if (r.fileName) score += 1;
  return score;
}

/**
 * Quét toàn bộ dữ liệu trên Cloud Firestore (phân trang) để phát hiện hồ sơ trùng lặp
 */
export async function scanCloudDuplicates(
  onProgress?: (message: string, percent: number) => void
): Promise<{
  success: boolean;
  totalScanned: number;
  groups: DuplicateGroup[];
  error?: string;
}> {
  if (!auth.currentUser) {
    return {
      success: false,
      totalScanned: 0,
      groups: [],
      error: 'Vui lòng đăng nhập Google Admin để thực hiện quét dữ liệu trùng lặp.',
    };
  }

  try {
    let estimatedTotal = 0;
    try {
      estimatedTotal = await countCertificatesOnCloud();
    } catch {
      const meta = await fetchCloudSyncStatus();
      estimatedTotal = meta?.totalRecords || 0;
    }

    if (onProgress) {
      onProgress('Đang tải dữ liệu chứng chỉ từ Cloud Firestore để kiểm tra trùng...', 5);
    }

    const entries: CloudCertificateEntry[] = [];
    let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
    const PAGE_SIZE = 50;

    while (true) {
      const pageQuery: Query<DocumentData> = lastDoc
        ? query(
            collection(db, COLLECTION_CERTIFICATES),
            where('mssv', '>=', ''),
            where('mssv', '<=', '\uf8ff'),
            orderBy('mssv'),
            startAfter(lastDoc),
            limit(PAGE_SIZE)
          )
        : query(
            collection(db, COLLECTION_CERTIFICATES),
            where('mssv', '>=', ''),
            where('mssv', '<=', '\uf8ff'),
            orderBy('mssv'),
            limit(PAGE_SIZE)
          );

      let snap: QuerySnapshot<DocumentData> | null = null;
      if (isServerDataUnchanged()) {
        try {
          const cached = await getDocsFromCache(pageQuery);
          if (!cached.empty) {
            snap = cached;
          }
        } catch {
          // Cache miss -> query below
        }
      }
      if (!snap) {
        snap = await getDocs(pageQuery);
      }
      if (snap.empty) break;

      for (const docSnap of snap.docs) {
        const data = docSnap.data() as CertificateRecord & { updatedAt?: string };
        entries.push({
          docId: docSnap.id,
          record: data,
          updatedAt: data.updatedAt,
        });
      }

      const pct =
        estimatedTotal > 0
          ? Math.min(82, Math.round((entries.length / estimatedTotal) * 80))
          : 45;
      if (onProgress) {
        onProgress(
          `Đang tải dữ liệu kiểm tra trùng: ${entries.length.toLocaleString('vi-VN')}${
            estimatedTotal > 0 ? `/${estimatedTotal.toLocaleString('vi-VN')}` : ''
          } hồ sơ...`,
          pct
        );
      }

      lastDoc = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < PAGE_SIZE) break;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    if (onProgress) {
      onProgress('Đang phân tích và đối chiếu dữ liệu trùng lặp...', 90);
    }

    const bySoVaoSo = new Map<string, CloudCertificateEntry[]>();
    const byNameDob = new Map<string, CloudCertificateEntry[]>();
    const bySoHieuNoiBo = new Map<string, CloudCertificateEntry[]>();
    const byMssv = new Map<string, CloudCertificateEntry[]>();

    const invalidTokens = new Set(['', '-', '—', 'N/A', 'NA', 'NULL', 'NONE']);

    for (const entry of entries) {
      const r = entry.record;

      const soVaoSoKey = normalizeDuplicateText(r.soVaoSoGoc || '');
      if (!invalidTokens.has(soVaoSoKey)) {
        const list = bySoVaoSo.get(soVaoSoKey) || [];
        list.push(entry);
        bySoVaoSo.set(soVaoSoKey, list);
      }

      const nameKey = normalizeDuplicateText(r.hoVaTen || '');
      const dobKey = normalizeDuplicateDate(r.ngaySinh || '');
      if (
        nameKey &&
        !nameKey.startsWith('SINH VIEN ') &&
        !invalidTokens.has(dobKey)
      ) {
        const combinedKey = `${nameKey}|${dobKey}`;
        const list = byNameDob.get(combinedKey) || [];
        list.push(entry);
        byNameDob.set(combinedKey, list);
      }

      const soHieuKey = normalizeDuplicateText(r.soHieuChungChi || '');
      if (!invalidTokens.has(soHieuKey)) {
        const list = bySoHieuNoiBo.get(soHieuKey) || [];
        list.push(entry);
        bySoHieuNoiBo.set(soHieuKey, list);
      }

      const mssvKey = normalizeDuplicateText(r.mssv || '');
      if (!invalidTokens.has(mssvKey)) {
        const list = byMssv.get(mssvKey) || [];
        list.push(entry);
        byMssv.set(mssvKey, list);
      }
    }

    // Gom nhóm trùng theo tập docIds giống nhau để gộp các lý do trùng cho gọn
    const mergedByDocSet = new Map<
      string,
      {
        reasons: Set<string>;
        summaries: Set<string>;
        entries: CloudCertificateEntry[];
      }
    >();

    const registerBucket = (
      bucket: Map<string, CloudCertificateEntry[]>,
      reasonLabel: string,
      summaryBuilder: (key: string, groupEntries: CloudCertificateEntry[]) => string
    ) => {
      for (const [key, list] of bucket.entries()) {
        if (list.length < 2) continue;
        const uniqueEntriesMap = new Map<string, CloudCertificateEntry>();
        for (const item of list) {
          uniqueEntriesMap.set(item.docId, item);
        }
        const uniqueEntries = Array.from(uniqueEntriesMap.values());
        if (uniqueEntries.length < 2) continue;

        const signature = uniqueEntries
          .map((e) => e.docId)
          .sort()
          .join('|');
        const existing = mergedByDocSet.get(signature);
        const summary = summaryBuilder(key, uniqueEntries);
        if (existing) {
          existing.reasons.add(reasonLabel);
          existing.summaries.add(summary);
        } else {
          mergedByDocSet.set(signature, {
            reasons: new Set([reasonLabel]),
            summaries: new Set([summary]),
            entries: uniqueEntries,
          });
        }
      }
    };

    registerBucket(
      bySoVaoSo,
      'Trùng Số lưu vào sổ gốc',
      (_k, groupEntries) => `Số vào sổ gốc: ${groupEntries[0].record.soVaoSoGoc}`
    );
    registerBucket(
      byNameDob,
      'Trùng Họ tên & Ngày sinh',
      (_k, groupEntries) =>
        `${groupEntries[0].record.hoVaTen} (${groupEntries[0].record.ngaySinh})`
    );
    registerBucket(
      bySoHieuNoiBo,
      'Trùng mã văn bằng nội bộ',
      () => 'Cùng mã định danh văn bằng nội bộ'
    );
    registerBucket(
      byMssv,
      'Trùng MSSV',
      (_k, groupEntries) => `MSSV: ${groupEntries[0].record.mssv}`
    );

    const groups: DuplicateGroup[] = [];
    let idx = 0;
    for (const [signature, item] of mergedByDocSet.entries()) {
      const sortedEntries = [...item.entries].sort((a, b) => {
        const diff = scoreRecordCompleteness(b) - scoreRecordCompleteness(a);
        if (diff !== 0) return diff;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });

      groups.push({
        groupId: `dup_${idx++}_${signature.slice(0, 24)}`,
        reasons: Array.from(item.reasons),
        matchSummary: Array.from(item.summaries).join(' • '),
        recommendedKeepDocId: sortedEntries[0].docId,
        entries: sortedEntries,
      });
    }

    if (onProgress) {
      onProgress(
        `Hoàn tất quét ${entries.length.toLocaleString('vi-VN')} hồ sơ — Phát hiện ${groups.length} nhóm trùng.`,
        100
      );
    }

    return {
      success: true,
      totalScanned: entries.length,
      groups,
    };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError =
      rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    return {
      success: false,
      totalScanned: 0,
      groups: [],
      error: isPermError
        ? 'Tài khoản Firebase chưa có quyền đọc danh sách để kiểm tra trùng. Vui lòng đăng nhập Google Admin.'
        : rawMsg,
    };
  }
}

/**
 * Xóa hàng loạt nhiều chứng chỉ trùng lặp theo danh sách docId trên Cloud Firestore
 */
export async function deleteMultipleCertificatesFromCloud(
  docIds: string[],
  onProgress?: (message: string, percent: number) => void
): Promise<{ success: boolean; deletedCount: number; totalInCloud: number; error?: string }> {
  const uniqueDocIds = Array.from(new Set(docIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueDocIds.length === 0) {
    return { success: false, deletedCount: 0, totalInCloud: 0, error: 'Chưa chọn bản ghi nào để xóa.' };
  }
  if (hasFirestoreWriteQuotaExceeded()) {
    return { success: false, deletedCount: 0, totalInCloud: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
  }

  try {
    const BATCH_SIZE = 450;
    const CONCURRENCY = 4;
    const batches: { batch: ReturnType<typeof writeBatch>; count: number }[] = [];

    for (let i = 0; i < uniqueDocIds.length; i += BATCH_SIZE) {
      const chunk = uniqueDocIds.slice(i, i + BATCH_SIZE);
      const batch = writeBatch(db);
      for (const id of chunk) {
        batch.delete(doc(db, COLLECTION_CERTIFICATES, id));
      }
      batches.push({ batch, count: chunk.length });
    }

    let deleted = 0;
    for (let i = 0; i < batches.length; i += CONCURRENCY) {
      const group = batches.slice(i, i + CONCURRENCY);
      await runWriteWithQuotaGuard(
        () => Promise.all(group.map((g) => g.batch.commit())),
        15000
      );
      deleted += group.reduce((sum, g) => sum + g.count, 0);
      const pct = Math.min(92, Math.round((deleted / uniqueDocIds.length) * 90));
      if (onProgress) {
        onProgress(
          `Đang xóa bản ghi trùng: ${deleted.toLocaleString('vi-VN')}/${uniqueDocIds.length.toLocaleString('vi-VN')}...`,
          pct
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const existingMeta = await fetchCloudSyncStatus();
    let totalInCloud = Math.max(0, (existingMeta?.totalRecords || 0) - deleted);
    try {
      totalInCloud = await countCertificatesOnCloud();
    } catch {
      // keep fallback count
    }

    const updatedStatus: SyncStatus = {
      source: existingMeta?.source || 'local_excel',
      totalRecords: totalInCloud,
      lastUpdated: new Date().toLocaleString('vi-VN'),
      fileCount: existingMeta?.fileCount || 0,
      fileNames: existingMeta?.fileNames || [],
    };
    await runWriteWithQuotaGuard(
      () => setDoc(doc(db, COLLECTION_META, DOC_STATUS), updatedStatus, { merge: true }),
      8000
    );
    updateLocalServerVersionSignature(updatedStatus, false);

    if (onProgress) {
      onProgress(`Đã xóa ${deleted.toLocaleString('vi-VN')} bản ghi trùng lặp khỏi Cloud!`, 100);
    }

    return { success: true, deletedCount: deleted, totalInCloud };
  } catch (err: unknown) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExceeded();
      return { success: false, deletedCount: 0, totalInCloud: 0, error: QUOTA_EXCEEDED_VI_MESSAGE };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isPermError =
      rawMsg.toLowerCase().includes('permission') || rawMsg.toLowerCase().includes('insufficient');
    return {
      success: false,
      deletedCount: 0,
      totalInCloud: 0,
      error: isPermError
        ? 'Bạn cần đăng nhập tài khoản Cán bộ Quản trị (Firebase Auth) để xóa dữ liệu trên Cloud.'
        : rawMsg,
    };
  }
}

/**
 * Khởi tạo dữ liệu mẫu lên Cloud (chỉ gọi khi Cán bộ Admin yêu cầu hoặc collection rỗng)
 */
export async function seedCloudIfEmpty(): Promise<boolean> {
  if (!auth.currentUser || hasFirestoreWriteQuotaExceeded()) return false;
  try {
    const q = query(
      collection(db, COLLECTION_CERTIFICATES),
      where('mssv', '>=', ''),
      where('mssv', '<=', '\uf8ff'),
      limit(1)
    );
    const snap = await getDocs(q);

    if (snap.empty) {
      await saveRecordsToCloud(
        INITIAL_DEMO_RECORDS,
        'demo_data',
        ['So_hoa_GDQP_K47_Dot1.xlsx', 'So_hoa_GDQP_K48_Dot2.xlsx']
      );
      return true;
    }
    return false;
  } catch (e) {
    console.warn('Lỗi kiểm tra seed Firestore:', e);
    return false;
  }
}


