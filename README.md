# PQQ Kiosk Điểm Danh

Hệ thống điểm danh offline-first cho võ đường **Phật Quang Quyền**: quét QR tại thiết bị kiosk, lưu cục bộ, gửi lên Google Sheets theo lô, rồi tự tổng hợp điểm chuyên cần lúc cuối ngày.

Stack: **PWA (HTML/CSS/Vanilla JS)** + **Google Apps Script** + **Google Sheets**.

## Tính năng chính

- Quét QR điểm danh **không cần mạng**; phản hồi ngay trên thiết bị
- Lưu hàng chờ trên `localStorage`, gửi theo lô khi có mạng
- Tự gửi sau **1 phút không quét** (chỉ khi trang/PWA còn mở), khi trình duyệt **online lại**, hoặc khi bấm **Gửi điểm danh**
- Chống điểm danh trùng trên cùng thiết bị: tối đa **1 lượt / võ sinh / buổi / ngày**
- Server chống trùng trên `LOG_DIEMDANH` trong cùng ngày (`id` + buổi)
- Buổi học **Sáng / Chiều / Tối** suy theo giờ máy (múi giờ `Asia/Ho_Chi_Minh`)
- PWA: cài ra màn hình chính, Service Worker cache shell để dùng offline
- **Reset thiết bị**: xóa dữ liệu local của máy đó và các dòng staging gắn `deviceId` tương ứng
- Job đêm **23:59**: archive log ngày → cộng **+1 chuyên cần** → xóa staging → báo cáo Slack
- Backend Apps Script dùng chung cho Kiosk và API Website công đức / tiến độ

## Kiến trúc tổng quan

```
Thiết bị Kiosk (PWA)
  ├─ Camera + html5-qrcode
  ├─ localStorage (hàng chờ + đã điểm danh trong ngày)
  └─ Batch HTTPS POST ──► Google Apps Script (Web App)
                              ├─ doPost → LOG_DIEMDANH (staging trong ngày)
                              └─ Trigger 23:59
                                   ├─ Archive → LuuTru_DiemDanh_YYYY
                                   ├─ +1 → date_merits (cột tháng «Tn/26 - Chuyên cần»)
                                   ├─ Clear LOG_DIEMDANH (giữ header)
                                   └─ Slack báo cáo
```

Dữ liệu nghiệp vụ nằm trên một Master Spreadsheet (các tab: `LOG_DIEMDANH`, `Master_Data`, `date_merits`, `Master_CLB`, archive năm, …).

## Luồng hoạt động Kiosk

1. **Quét QR** — Client chỉ ghi `localStorage`. Không gọi mạng tại thời điểm quét.
2. **Dedup thiết bị** — Cùng `ID` + buổi (`Sang`|`Chieu`|`Toi`) trong ngày VN chỉ chấp nhận một lần trên máy đó.
3. **Batch sync** — Khi idle **1 phút** (trang còn sống) / online lại / bấm gửi: POST một gói JSON `{ session, records: [...] }` lên Web App.
4. **Server ghi staging** — `doPost` dùng `LockService` + `setValues` ghi vào `LOG_DIEMDANH`. Trùng trong ngày → bỏ qua; thiếu CLB → giữ lại trên máy để sửa/quét lại.
5. **Retry** — Tối đa 3 lần, backoff 2s → 4s. Thất bại thì **không xóa** hàng chờ local.
6. **Job 23:59** — Archive an toàn (verify số dòng) → cộng điểm chuyên cần tháng → clear `LOG_DIEMDANH` → Slack. Chạy một lần / ngày (idempotent).

Khuyến nghị vận hành: gửi hết hàng chờ **trước 23:50** (UI cảnh báo từ 23:45 nếu còn bản ghi chưa gửi).

## Cấu trúc thư mục

```
.
├── index.html          # UI Kiosk
├── app.js              # Logic quét, localStorage, sync, reset
├── styles.css
├── sw.js               # Service Worker (offline cache)
├── manifest.json       # PWA manifest
├── vendor/             # html5-qrcode (local)
├── assets/icons/       # Icon / logo PWA
├── test-qr/            # QR mẫu để thử quét
└── apps-script/        # Backend Google Apps Script
```

## Cài đặt và chạy

### 1. Frontend (Kiosk)

Không cần build. Có thể:

- Serve tĩnh thư mục gốc (ví dụ `npx serve .`), hoặc
- Deploy GitHub Pages (xem bên dưới).

Mở trên điện thoại Chrome/Safari → cho phép Camera → quét thử với mã trong `test-qr/`.

### 2. Backend (Apps Script)

1. Mở Master Spreadsheet → **Extensions → Apps Script**.
2. Copy các file `.gs` cần thiết từ `apps-script/` vào project (không paste `PQQ MASTER API.gs` — file đã deprecated).
3. Dán thêm `HuongDan.html` vào cùng project.
4. **Project Settings → Script properties** (không commit giá trị thật):

   | Key | Mục đích |
   | :--- | :--- |
   | `SLACK_WEBHOOK_REPORT` | Báo cáo điểm danh cuối ngày |
   | `SLACK_WEBHOOK_ALERT` | Cảnh báo lỗi (tuỳ chọn) |
   | `SLACK_WEBHOOK_CONG_DUC` | Kênh Website công đức (nếu dùng) |
   | `SPREADSHEET_ID` | Ghi đè ID spreadsheet (tuỳ chọn) |

   Hoặc trong editor chạy `setupSlackWebhookReport('https://hooks.slack.com/...')` rồi `testSendSlackKioskReport()`.

   **Không** đặt `KIOSK_SECRET_TOKENS` khi dùng Kiosk hiện tại (client không gửi token; nếu set property này, sync sẽ bị từ chối).

5. **Deploy → New deployment → Web app**
   - Execute as: *Me*
   - Who has access: *Anyone*
6. Chạy hàm `installDailyTrigger_()` trong editor (hoặc tạo trigger time-driven cho `runDailyAttendanceJob` khoảng 23:00–00:00, múi giờ Việt Nam).
7. Dán URL `/exec` của Web App vào biến `SYNC_URL` trong `app.js` (Kiosk).

Sau mỗi lần sửa backend: **Manage deployments → Edit → New version** (giữ nguyên URL).

## Cấu hình Kiosk

1. Gán URL Web App vào `SYNC_URL` trong `app.js`.
2. Deploy / mở Kiosk trên thiết bị cố định tại CLB.
3. **Add to Home Screen** để chạy dạng standalone.
4. Cấp quyền Camera. Mở app là sẵn sàng điểm danh — không cần màn hình cấu hình riêng.

### Định dạng QR thẻ võ sinh

Khuyến nghị — JSON một dòng:

```json
{"id":"PQQ0000001","clubId":"CLB_01","name":"Nguyễn Văn A"}
```

QR chỉ chứa mã `PQQ0000001` vẫn quét được; khi sync, server sẽ tra `clubId` từ `Master_Data` nếu thiếu trên QR. Thiếu CLB trên cả QR lẫn hồ sơ → bản ghi bị giữ lại trên máy (`skippedMissingClub`).

### Buổi học (tự động)

| Buổi | Giờ VN |
| :--- | :--- |
| `Sang` | 05:00 – 10:59 |
| `Chieu` | 11:00 – 16:59 |
| `Toi` | Các giờ còn lại |

## Deploy GitHub Pages

1. Đẩy code lên nhánh mặc định (ví dụ `main`).
2. Repo **Settings → Pages**:
   - Source: Deploy from a branch
   - Branch: `main` (hoặc nhánh bạn dùng)
   - Folder: `/` (root)
3. Đợi vài phút, mở URL Pages trên điện thoại.
4. Sau khi đổi `app.js` / `sw.js`, hard-refresh hoặc đóng/mở lại PWA để nhận bản mới (Service Worker cache theo `CACHE_NAME` trong `sw.js`).

Repo riêng / path project: Service Worker đã khớp đường dẫn theo tên file, phù hợp cả site root lẫn subpath GitHub Pages.

## Lưu ý khi sử dụng

- Một thiết bị = một `deviceId` ổn định trong `localStorage`. Reset chỉ ảnh hưởng máy đang dùng.
- Trạng thái «đã điểm danh hôm nay» trên máy **giữ sau khi sync** — tránh quét trùng trong cùng buổi.
- Qua ngày mới (theo VN), danh sách đã điểm danh trên máy được làm mới; hàng chờ chưa gửi vẫn được giữ.
- Nên gửi dữ liệu trước **23:50** để kịp job đóng sổ **23:59**.
- Không commit webhook Slack, token, hay URL Web App nhạy cảm vào Git.
- Website Master API (`updateChamCongDuc` / `updateTienDo`) hiện **chưa** có lớp auth riêng trên POST.

## Giới hạn và cơ chế

| Cơ chế | Chi tiết |
| :--- | :--- |
| Offline-first | Quét không gọi mạng; chỉ sync theo batch |
| Sync tự động | Idle **1 phút khi trang sống**; sự kiện `online`; không chạy nền khi đóng tab/PWA |
| Retry sync | Tối đa 3 lần; backoff 2s → 4s; lỗi thì giữ local |
| Dedup thiết bị | 1 chấp nhận / `ID` / buổi / ngày VN |
| Dedup server | Không insert trùng `id\|session` trong batch hoặc đã có trên `LOG` hôm nay |
| Điểm chuyên cần | 1 buổi hợp lệ trong ngày → tối đa **+1** / võ sinh / ngày vào `date_merits` |
| Job đêm | Archive + verify → cộng điểm → clear LOG → đánh dấu ngày đã chạy |
| Không có trong core | Geofencing, điểm trọng số theo loại buổi, dashboard realtime quản lý |

## License / đóng góp

Repo nội bộ vận hành võ đường. Khi fork/public: thay `SYNC_URL`, Script Properties và quyền Spreadsheet bằng tài nguyên của bạn trước khi chạy production.
