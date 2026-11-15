import { CertificateRecord, SearchHistoryItem } from '../types/certificate';

const HISTORY_API_BASE = '/api/history';

/**
 * Lấy danh sách lịch sử tra cứu & phát bằng từ file JSON trên server (không gọi Firebase)
 */
export async function fetchHistoryFromServer(): Promise<SearchHistoryItem[]> {
  const response = await fetch(HISTORY_API_BASE, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`Lỗi máy chủ (${response.status}) khi tải file JSON lịch sử.`);
  }

  const data = (await response.json()) as { items?: SearchHistoryItem[] };
  return Array.isArray(data.items) ? data.items : [];
}

/**
 * Ghi nhận lượt tra cứu sinh viên vào file JSON trên server (không gọi Firebase)
 */
export async function recordSearchEventToServer(
  record: CertificateRecord | null,
  searchedMssv: string
): Promise<SearchHistoryItem | null> {
  try {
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

    const response = await fetch(HISTORY_API_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: safeRecord,
        searchedMssv,
      }),
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as { item?: SearchHistoryItem };
    return data.item || null;
  } catch (err) {
    console.warn('Không thể ghi lịch sử tra cứu vào file JSON máy chủ:', err);
    return null;
  }
}

/**
 * Cập nhật trạng thái Đã Phát Bằng / Chờ Phát Bằng trên file JSON của server
 */
export async function toggleHistoryStatusOnServer(
  historyId: string,
  nextDaPhat: boolean
): Promise<SearchHistoryItem> {
  const response = await fetch(`${HISTORY_API_BASE}/${encodeURIComponent(historyId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ daPhat: nextDaPhat }),
  });

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Không thể cập nhật trạng thái (${response.status}).`);
  }

  const data = (await response.json()) as { item: SearchHistoryItem };
  return data.item;
}

/**
 * Xóa 01 dòng lịch sử khỏi file JSON trên server
 */
export async function deleteHistoryItemOnServer(historyId: string): Promise<void> {
  const response = await fetch(`${HISTORY_API_BASE}/${encodeURIComponent(historyId)}`, {
    method: 'DELETE',
  });

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Không thể xóa mục lịch sử (${response.status}).`);
  }
}

/**
 * Xóa toàn bộ lịch sử trong file JSON trên server
 */
export async function clearAllHistoryOnServer(
  mode: 'all' | 'issued' | 'pending' = 'all'
): Promise<void> {
  const response = await fetch(`${HISTORY_API_BASE}?mode=${encodeURIComponent(mode)}`, {
    method: 'DELETE',
  });

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Không thể xóa lịch sử (${response.status}).`);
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
 * Xuất trực tiếp file Excel (.xlsx) từ API máy chủ đọc file JSON (không gọi Firebase)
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
  const response = await fetch(url, { method: 'GET', cache: 'no-store' });

  if (!response.ok) {
    throw new Error(`Không thể xuất file Excel (${response.status}).`);
  }

  const blob = await response.blob();
  const today = new Date().toISOString().split('T')[0];
  triggerBlobDownload(blob, `Lich_Su_Cap_Phat_GDQP_${today}.xlsx`);
}

/**
 * Tải trực tiếp file JSON sao lưu từ server
 */
export async function downloadHistoryJsonFromServer(): Promise<void> {
  const response = await fetch(`${HISTORY_API_BASE}/json`, {
    method: 'GET',
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`Không thể tải file JSON (${response.status}).`);
  }

  const blob = await response.blob();
  const today = new Date().toISOString().split('T')[0];
  triggerBlobDownload(blob, `issuance_history_${today}.json`);
}
