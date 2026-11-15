import * as XLSX from 'xlsx';
import { CertificateRecord, SearchHistoryItem } from '../types/certificate';

const HISTORY_API_BASE = '/api/history';
const LOCAL_JSON_FALLBACK_KEY = 'gdqp_server_json_fallback_v1';

function isJsonResponse(response: Response): boolean {
  const ct = response.headers.get('content-type') || '';
  return ct.toLowerCase().includes('application/json');
}

function readLocalFallbackHistory(): SearchHistoryItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_JSON_FALLBACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as SearchHistoryItem[]).sort((a, b) =>
      (b.timestamp || '').localeCompare(a.timestamp || '')
    );
  } catch {
    return [];
  }
}

function writeLocalFallbackHistory(items: SearchHistoryItem[]): void {
  try {
    localStorage.setItem(LOCAL_JSON_FALLBACK_KEY, JSON.stringify(items.slice(0, 1000)));
  } catch {
    // ignore storage quota
  }
}

function buildLocalHistoryItem(
  record: CertificateRecord | null,
  searchedMssv: string
): SearchHistoryItem {
  const cleanMssv =
    (searchedMssv || 'UNKNOWN').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') || 'UNKNOWN';
  const now = new Date();
  const timeFormatted =
    now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) +
    ' - ' +
    now.toLocaleDateString('vi-VN');
  const id = `hist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${cleanMssv}`.slice(
    0,
    128
  );

  if (record) {
    return {
      id,
      mssv: record.mssv || cleanMssv,
      hoVaTen: record.hoVaTen || 'Không rõ họ tên',
      stt: record.stt ?? '',
      ngayCap: record.ngayCap || '',
      soHieuChungChi: '',
      soVaoSoGoc: record.soVaoSoGoc || '',
      tenChungChi: record.tenChungChi || 'Chứng chỉ Giáo dục Quốc phòng và An ninh',
      donViCap: record.donViCap || 'Trung tâm GDQP&AN - Đại học Cần Thơ',
      khoaHoc: record.khoaHoc || '',
      nganhDaoTao: record.nganhDaoTao || '',
      ngaySinh: record.ngaySinh || '',
      noiSinh: record.noiSinh || '',
      gioiTinh: record.gioiTinh || '',
      danToc: record.danToc || '',
      fileName: record.fileName || '',
      timestamp: now.toISOString(),
      timeFormatted,
      daPhat: false,
      status: 'found',
    };
  }

  return {
    id,
    mssv: cleanMssv,
    hoVaTen: 'Không tìm thấy hồ sơ',
    stt: '-',
    ngayCap: '-',
    soHieuChungChi: '',
    soVaoSoGoc: '-',
    timestamp: now.toISOString(),
    timeFormatted,
    daPhat: false,
    status: 'not_found',
  };
}

/**
 * Lấy danh sách lịch sử tra cứu & phát bằng từ file JSON trên server (không gọi Firebase).
 * Tự động fallback sang JSON cục bộ khi deploy static trên Vercel/GitHub Pages.
 */
export async function fetchHistoryFromServer(): Promise<SearchHistoryItem[]> {
  try {
    const response = await fetch(HISTORY_API_BASE, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });

    if (response.ok && isJsonResponse(response)) {
      const data = (await response.json()) as { items?: SearchHistoryItem[] };
      const items = Array.isArray(data.items) ? data.items : [];
      writeLocalFallbackHistory(items);
      return items;
    }
  } catch {
    // Fallback to browser JSON storage on static hosting (Vercel)
  }

  return readLocalFallbackHistory();
}

/**
 * Ghi nhận lượt tra cứu sinh viên vào file JSON trên server (không gọi Firebase)
 */
export async function recordSearchEventToServer(
  record: CertificateRecord | null,
  searchedMssv: string
): Promise<SearchHistoryItem | null> {
  const safeRecord = record
    ? {
        id: record.id,
        stt: record.stt,
        soVaoSoGoc: record.soVaoSoGoc,
        tenChungChi: record.tenChungChi,
        hoVaTen: record.hoVaTen,
        mssv: record.mssv,
        ngaySinh: record.ngaySinh,
        noiSinh: record.noiSinh,
        gioiTinh: record.gioiTinh,
        danToc: record.danToc,
        khoaHoc: record.khoaHoc,
        nganhDaoTao: record.nganhDaoTao,
        ngayCap: record.ngayCap,
        donViCap: record.donViCap,
        fileName: record.fileName,
      }
    : null;

  try {
    const response = await fetch(HISTORY_API_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: safeRecord,
        searchedMssv,
      }),
    });

    if (response.ok && isJsonResponse(response)) {
      const data = (await response.json()) as { item?: SearchHistoryItem };
      return data.item || null;
    }
  } catch {
    // static host fallback
  }

  const fallbackItem = buildLocalHistoryItem(record, searchedMssv);
  const current = readLocalFallbackHistory();
  writeLocalFallbackHistory([fallbackItem, ...current]);
  return fallbackItem;
}

/**
 * Cập nhật trạng thái Đã Phát Bằng / Chờ Phát Bằng trên file JSON của server
 */
export async function toggleHistoryStatusOnServer(
  historyId: string,
  nextDaPhat: boolean
): Promise<SearchHistoryItem> {
  try {
    const response = await fetch(`${HISTORY_API_BASE}/${encodeURIComponent(historyId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ daPhat: nextDaPhat }),
    });

    if (response.ok && isJsonResponse(response)) {
      const data = (await response.json()) as { item: SearchHistoryItem };
      return data.item;
    }
    if (response.status !== 404 && isJsonResponse(response)) {
      const errBody = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Không thể cập nhật trạng thái (${response.status}).`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('Không thể cập nhật trạng thái')) {
      throw err;
    }
  }

  // Static hosting fallback (Vercel)
  const nowStr =
    new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) +
    ' ' +
    new Date().toLocaleDateString('vi-VN');
  const current = readLocalFallbackHistory();
  let updatedItem: SearchHistoryItem | null = null;
  const nextList = current.map((item) => {
    if (item.id === historyId) {
      updatedItem = {
        ...item,
        daPhat: nextDaPhat,
        ngayPhat: nextDaPhat ? nowStr : undefined,
      };
      return updatedItem;
    }
    return item;
  });
  writeLocalFallbackHistory(nextList);
  if (!updatedItem) {
    throw new Error('Không tìm thấy mục lịch sử cần cập nhật.');
  }
  return updatedItem;
}

/**
 * Xóa 01 dòng lịch sử khỏi file JSON trên server
 */
export async function deleteHistoryItemOnServer(historyId: string): Promise<void> {
  try {
    const response = await fetch(`${HISTORY_API_BASE}/${encodeURIComponent(historyId)}`, {
      method: 'DELETE',
    });

    if (response.ok && isJsonResponse(response)) {
      return;
    }
  } catch {
    // static fallback
  }

  const current = readLocalFallbackHistory();
  writeLocalFallbackHistory(current.filter((item) => item.id !== historyId));
}

/**
 * Xóa toàn bộ lịch sử trong file JSON trên server
 */
export async function clearAllHistoryOnServer(
  mode: 'all' | 'issued' | 'pending' = 'all'
): Promise<void> {
  try {
    const response = await fetch(`${HISTORY_API_BASE}?mode=${encodeURIComponent(mode)}`, {
      method: 'DELETE',
    });

    if (response.ok && isJsonResponse(response)) {
      return;
    }
  } catch {
    // static fallback
  }

  if (mode === 'issued') {
    writeLocalFallbackHistory(readLocalFallbackHistory().filter((i) => !i.daPhat));
  } else if (mode === 'pending') {
    writeLocalFallbackHistory(
      readLocalFallbackHistory().filter((i) => i.daPhat || i.status !== 'found')
    );
  } else {
    writeLocalFallbackHistory([]);
  }
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Xuất trực tiếp file Excel (.xlsx) từ API máy chủ đọc file JSON (không gọi Firebase).
 * Tự fallback xuất Excel trực tiếp bằng XLSX khi chạy static trên Vercel.
 */
export async function downloadHistoryExcelFromServer(
  statusFilter: 'all' | 'pending' | 'issued' = 'all',
  queryText: string = ''
): Promise<void> {
  const params = new URLSearchParams();
  if (statusFilter !== 'all') params.set('status', statusFilter);
  if (queryText.trim()) params.set('q', queryText.trim());

  const queryStr = params.toString();
  const url = `${HISTORY_API_BASE}/export${queryStr ? `?${queryStr}` : ''}`;

  try {
    const response = await fetch(url, { method: 'GET', cache: 'no-store' });
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (response.ok && ct.includes('spreadsheetml')) {
      const blob = await response.blob();
      const today = new Date().toISOString().split('T')[0];
      triggerBlobDownload(blob, `Lich_Su_Cap_Phat_GDQP_${today}.xlsx`);
      return;
    }
  } catch {
    // static fallback
  }

  const cleanFilter = queryText.trim().toLowerCase();
  const items = readLocalFallbackHistory().filter((item) => {
    const matchText =
      !cleanFilter ||
      (item.mssv || '').toLowerCase().includes(cleanFilter) ||
      (item.hoVaTen || '').toLowerCase().includes(cleanFilter) ||
      String(item.stt ?? '').toLowerCase().includes(cleanFilter) ||
      (item.soVaoSoGoc || '').toLowerCase().includes(cleanFilter);
    if (!matchText) return false;
    if (statusFilter === 'pending') return !item.daPhat && item.status === 'found';
    if (statusFilter === 'issued') return Boolean(item.daPhat);
    return true;
  });

  const exportRows = items.map((item) => ({
    STT_CapPhat: item.stt,
    MSSV: item.mssv,
    HoVaTen: item.hoVaTen,
    NgaySinh: item.ngaySinh || '',
    NoiSinh: item.noiSinh || '',
    GioiTinh: item.gioiTinh || '',
    DanToc: item.danToc || '',
    Khoa: item.khoaHoc || '',
    NganhDaoTao: item.nganhDaoTao || '',
    SoLuuVaoSoGoc: item.soVaoSoGoc,
    NgayCap_DotHoc: item.ngayCap,
    TenChungChi: item.tenChungChi || 'Chứng chỉ Giáo dục Quốc phòng và An ninh',
    DonViCap: item.donViCap || 'Trung tâm GDQP&AN - Đại học Cần Thơ',
    ThoiGianTraCuu: item.timeFormatted,
    TrangThaiPhat: item.daPhat ? `ĐÃ PHÁT (${item.ngayPhat || ''})` : 'CHƯA PHÁT',
  }));

  const worksheet = XLSX.utils.json_to_sheet(exportRows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'LichSuCapPhat');
  const today = new Date().toISOString().split('T')[0];
  XLSX.writeFile(workbook, `Lich_Su_Cap_Phat_GDQP_${today}.xlsx`);
}

/**
 * Tải trực tiếp file JSON sao lưu từ server (hoặc JSON cục bộ trên static host)
 */
export async function downloadHistoryJsonFromServer(): Promise<void> {
  try {
    const response = await fetch(`${HISTORY_API_BASE}/json`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (response.ok && isJsonResponse(response)) {
      const blob = await response.blob();
      const today = new Date().toISOString().split('T')[0];
      triggerBlobDownload(blob, `issuance_history_${today}.json`);
      return;
    }
  } catch {
    // static fallback
  }

  const items = readLocalFallbackHistory();
  const blob = new Blob([JSON.stringify(items, null, 2)], {
    type: 'application/json; charset=utf-8',
  });
  const today = new Date().toISOString().split('T')[0];
  triggerBlobDownload(blob, `issuance_history_${today}.json`);
}
