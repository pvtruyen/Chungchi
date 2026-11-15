import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';

interface CertificatePayload {
  id?: string;
  stt?: number | string;
  soVaoSoGoc?: string;
  tenChungChi?: string;
  hoVaTen?: string;
  mssv?: string;
  ngaySinh?: string;
  noiSinh?: string;
  gioiTinh?: string;
  danToc?: string;
  khoaHoc?: string;
  nganhDaoTao?: string;
  ngayCap?: string;
  donViCap?: string;
  fileName?: string;
}

interface ServerHistoryItem {
  id: string;
  mssv: string;
  hoVaTen: string;
  stt: number | string;
  ngayCap: string;
  soHieuChungChi: string;
  soVaoSoGoc: string;
  tenChungChi?: string;
  donViCap?: string;
  khoaHoc?: string;
  nganhDaoTao?: string;
  ngaySinh?: string;
  noiSinh?: string;
  gioiTinh?: string;
  danToc?: string;
  fileName?: string;
  timestamp: string;
  timeFormatted: string;
  daPhat: boolean;
  ngayPhat?: string;
  status: 'found' | 'not_found';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, 'data');
const HISTORY_FILE_PATH = path.join(DATA_DIR, 'issuance_history.json');
const MAX_HISTORY_ITEMS = 5000;

let writeLock: Promise<void> = Promise.resolve();

function runWithFileLock<T>(task: () => Promise<T>): Promise<T> {
  const next = writeLock.then(task, task);
  writeLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function ensureHistoryFile(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(HISTORY_FILE_PATH);
  } catch {
    await fs.writeFile(HISTORY_FILE_PATH, '[]\n', 'utf-8');
  }
}

async function readHistoryFile(): Promise<ServerHistoryItem[]> {
  await ensureHistoryFile();
  try {
    const raw = await fs.readFile(HISTORY_FILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as ServerHistoryItem[]).sort((a, b) =>
      (b.timestamp || '').localeCompare(a.timestamp || '')
    );
  } catch (err) {
    console.error('Lỗi đọc file JSON lịch sử:', err);
    return [];
  }
}

async function writeHistoryFile(items: ServerHistoryItem[]): Promise<void> {
  await ensureHistoryFile();
  const trimmed = items
    .slice()
    .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
    .slice(0, MAX_HISTORY_ITEMS);
  const tmpPath = `${HISTORY_FILE_PATH}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(trimmed, null, 2), 'utf-8');
  await fs.rename(tmpPath, HISTORY_FILE_PATH);
}

function sanitizeStr(val: unknown, maxLen: number, fallback: string = ''): string {
  const s = val === undefined || val === null ? '' : String(val).trim();
  return (s || fallback).slice(0, maxLen);
}

function formatViDateTime(date: Date): string {
  const timePart = date.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const datePart = date.toLocaleDateString('vi-VN');
  return `${timePart} - ${datePart}`;
}

function formatViShortDateTime(date: Date): string {
  const timePart = date.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const datePart = date.toLocaleDateString('vi-VN');
  return `${timePart} ${datePart}`;
}

function filterHistoryItems(
  items: ServerHistoryItem[],
  statusFilter: string,
  queryText: string
): ServerHistoryItem[] {
  const cleanFilter = queryText.trim().toLowerCase();
  return items.filter((item) => {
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
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  await ensureHistoryFile();

  // 1. Lấy toàn bộ lịch sử từ file JSON trên server
  app.get('/api/history', async (_req: Request, res: Response) => {
    try {
      const items = await readHistoryFile();
      res.json({ items, total: items.length });
    } catch (err) {
      console.error('GET /api/history error:', err);
      res.status(500).json({ error: 'Không thể đọc file lịch sử JSON trên máy chủ.' });
    }
  });

  // 2. Ghi nhận lượt tra cứu mới vào file JSON trên server
  app.post('/api/history', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        record?: CertificatePayload | null;
        searchedMssv?: string;
      };
      const searchedMssv = sanitizeStr(body.searchedMssv, 64, 'UNKNOWN')
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '') || 'UNKNOWN';

      const now = new Date();
      const id = `hist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${searchedMssv}`.slice(
        0,
        128
      );
      const timeFormatted = formatViDateTime(now);
      const rec = body.record;

      const newItem: ServerHistoryItem = rec
        ? {
            id,
            mssv: sanitizeStr(rec.mssv, 64, searchedMssv),
            hoVaTen: sanitizeStr(rec.hoVaTen, 150, 'Không rõ họ tên'),
            stt: rec.stt !== undefined && rec.stt !== null ? rec.stt : '',
            ngayCap: sanitizeStr(rec.ngayCap, 60, ''),
            soHieuChungChi: '',
            soVaoSoGoc: sanitizeStr(rec.soVaoSoGoc, 100, ''),
            tenChungChi: sanitizeStr(
              rec.tenChungChi,
              200,
              'Chứng chỉ Giáo dục Quốc phòng và An ninh'
            ),
            donViCap: sanitizeStr(
              rec.donViCap,
              200,
              'Trung tâm GDQP&AN - Đại học Cần Thơ'
            ),
            khoaHoc: sanitizeStr(rec.khoaHoc, 100, ''),
            nganhDaoTao: sanitizeStr(rec.nganhDaoTao, 150, ''),
            ngaySinh: sanitizeStr(rec.ngaySinh, 50, ''),
            noiSinh: sanitizeStr(rec.noiSinh, 150, ''),
            gioiTinh: sanitizeStr(rec.gioiTinh, 30, ''),
            danToc: sanitizeStr(rec.danToc, 50, ''),
            fileName: sanitizeStr(rec.fileName, 255, ''),
            timestamp: now.toISOString(),
            timeFormatted,
            daPhat: false,
            status: 'found',
          }
        : {
            id,
            mssv: searchedMssv,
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

      await runWithFileLock(async () => {
        const items = await readHistoryFile();
        items.unshift(newItem);
        await writeHistoryFile(items);
      });

      res.status(201).json({ item: newItem });
    } catch (err) {
      console.error('POST /api/history error:', err);
      res.status(500).json({ error: 'Không thể lưu lượt tra cứu vào file JSON.' });
    }
  });

  // 3. Cập nhật trạng thái Đã Phát Bằng / Chờ Phát Bằng
  app.patch('/api/history/:id', async (req: Request, res: Response) => {
    try {
      const targetId = sanitizeStr(req.params.id, 128);
      if (!targetId) {
        res.status(400).json({ error: 'ID bản ghi không hợp lệ.' });
        return;
      }

      const body = (req.body || {}) as { daPhat?: unknown };
      let updatedItem: ServerHistoryItem | null = null;

      await runWithFileLock(async () => {
        const items = await readHistoryFile();
        const idx = items.findIndex((item) => item.id === targetId);
        if (idx === -1) return;

        const current = items[idx];
        const nextStatus =
          typeof body.daPhat === 'boolean' ? body.daPhat : !current.daPhat;
        const nextNgayPhat = nextStatus ? formatViShortDateTime(new Date()) : undefined;

        updatedItem = {
          ...current,
          daPhat: nextStatus,
          ngayPhat: nextNgayPhat,
        };
        items[idx] = updatedItem;
        await writeHistoryFile(items);
      });

      if (!updatedItem) {
        res.status(404).json({ error: 'Không tìm thấy mục lịch sử cần cập nhật.' });
        return;
      }

      res.json({ item: updatedItem });
    } catch (err) {
      console.error('PATCH /api/history/:id error:', err);
      res.status(500).json({ error: 'Không thể cập nhật trạng thái phát bằng.' });
    }
  });

  // 4. Xóa 01 dòng lịch sử khỏi file JSON
  app.delete('/api/history/:id', async (req: Request, res: Response) => {
    try {
      const targetId = sanitizeStr(req.params.id, 128);
      if (!targetId) {
        res.status(400).json({ error: 'ID bản ghi không hợp lệ.' });
        return;
      }

      let removed = false;
      await runWithFileLock(async () => {
        const items = await readHistoryFile();
        const nextItems = items.filter((item) => item.id !== targetId);
        removed = nextItems.length !== items.length;
        if (removed) {
          await writeHistoryFile(nextItems);
        }
      });

      res.json({ success: true, removed, id: targetId });
    } catch (err) {
      console.error('DELETE /api/history/:id error:', err);
      res.status(500).json({ error: 'Không thể xóa mục lịch sử khỏi file JSON.' });
    }
  });

  // 5. Xóa toàn bộ (hoặc theo trạng thái) lịch sử trong file JSON
  app.delete('/api/history', async (req: Request, res: Response) => {
    try {
      const mode = sanitizeStr(req.query.mode, 32, 'all');
      await runWithFileLock(async () => {
        if (mode === 'issued') {
          const items = await readHistoryFile();
          await writeHistoryFile(items.filter((i) => !i.daPhat));
        } else if (mode === 'pending') {
          const items = await readHistoryFile();
          await writeHistoryFile(items.filter((i) => i.daPhat || i.status !== 'found'));
        } else {
          await writeHistoryFile([]);
        }
      });

      res.json({ success: true, mode });
    } catch (err) {
      console.error('DELETE /api/history error:', err);
      res.status(500).json({ error: 'Không thể xóa lịch sử trên file JSON máy chủ.' });
    }
  });

  // 6. Xuất trực tiếp file Excel (.xlsx) từ file JSON trên server (không gọi Firebase)
  app.get('/api/history/export', async (req: Request, res: Response) => {
    try {
      const statusFilter = sanitizeStr(req.query.status, 32, 'all');
      const queryText = sanitizeStr(req.query.q, 120, '');
      const items = filterHistoryItems(await readHistoryFile(), statusFilter, queryText);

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
      const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

      const today = new Date().toISOString().split('T')[0];
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Lich_Su_Cap_Phat_GDQP_${today}.xlsx"`
      );
      res.send(buffer);
    } catch (err) {
      console.error('GET /api/history/export error:', err);
      res.status(500).json({ error: 'Không thể xuất file Excel từ dữ liệu JSON.' });
    }
  });

  // 7. Tải file JSON gốc từ server (sao lưu/đối chiếu)
  app.get('/api/history/json', async (_req: Request, res: Response) => {
    try {
      const items = await readHistoryFile();
      const today = new Date().toISOString().split('T')[0];
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="issuance_history_${today}.json"`
      );
      res.send(JSON.stringify(items, null, 2));
    } catch (err) {
      console.error('GET /api/history/json error:', err);
      res.status(500).json({ error: 'Không thể tải file JSON lịch sử.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
