# Zalo Web Chat

Trang chat Zalo chạy localhost dùng [`zca-js`](https://github.com/RFS-ADRENO/zca-js)
(API Zalo Web **không chính thức**). Đăng nhập QR, nghe tin nhắn realtime,
lưu lịch sử vào SQLite, avatar + thời gian + phân cách ngày.

## Chạy

```powershell
cd zalo-web
npm install
npm start
# Mở: http://127.0.0.1:3789
```

- Cần **Node.js >= 18** (đã test trên Node 24).
- Lần đầu: bấm **LOGIN** → quét QR bằng app Zalo trên điện thoại.
- Lần sau: tự đăng nhập lại bằng `data/credentials.json`, không cần quét QR.

## Cấu trúc

```
zalo-web/
├── server.js                 # Express + Socket.IO + REST + auto login + findFreePort
├── lib/
│   ├── zalo-service.js       # Zalo instance, login QR/cookie, listener, persist, emit
│   ├── db.js                 # SQLite (node:sqlite) — threads/messages CRUD
│   ├── credentials.js        # load/save data/credentials.json
│   ├── message-utils.js      # extractMessageText, normalizeIncomingMessage
│   ├── thread-meta.js        # resolveThreadMeta/SenderAvatar, syncThreadCatalog, enrich
│   └── chat-history.js       # storeMessagesBatch, group history, old_messages debounce
├── public/                   # index.html, style.css, app.js
└── data/                     # credentials.json + zalo.db (gitignored, tạo lúc chạy)
```

## Khác biệt so với spec gốc (và lý do)

| Spec gốc | Bản này | Lý do |
|----------|---------|-------|
| `sqlite3` (npm, native) | `node:sqlite` (built-in Node 24) | `sqlite3` không có prebuilt cho Node 24 trên Windows → phải compile bằng Visual Studio Build Tools. `node:sqlite` không cần build. Toàn bộ SQL nằm gọn trong `lib/db.js` nên phần còn lại y hệt spec. |
| `"start": "PORT=3789 node server.js"` | `"start": "node --use-system-ca server.js"`, port 3789 mặc định trong code | Cú pháp `PORT=...` không chạy trên Windows. Port ưu tiên 3789 set thẳng trong `server.js` (env `PORT` vẫn override). `--use-system-ca` để Node tin CA của hệ thống khi zca-js gọi HTTPS tới Zalo. |
| `checkUpdate: true` | `checkUpdate: false` | Tránh gọi mạng kiểm tra cập nhật lúc khởi động (ổn định hơn trên máy có vấn đề TLS). |

> Nếu máy bạn TLS bình thường, `--use-system-ca` cũng vô hại. Nếu vẫn lỗi
> `UNABLE_TO_VERIFY_LEAF_SIGNATURE` khi gọi Zalo, đảm bảo chạy bằng `npm start`
> (script đã kèm cờ này).

## Kiểm tra DB

```powershell
# Đếm tin nhắn / số cuộc đã có tin
node -e "const{initDb,countMessages,listThreads}=await import('./lib/db.js');initDb();console.log('messages',countMessages());console.log('threads',listThreads({recentOnly:true}).length)" --input-type=module
```

## Cloudflare Tunnel (Settings → tab "Cloudflare Tunnel")

Mở app ra Internet để truy cập từ xa (vd điện thoại 4G) qua **Cloudflare Quick Tunnel**.

```powershell
# Cài cloudflared trước (chọn 1):
winget install --id Cloudflare.cloudflared
# hoặc macOS: brew install cloudflared
# hoặc tải binary: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
```

- Vào **⚙ → Cloudflare Tunnel** → nhập **UID Zalo** nhận thông báo → **Bật tunnel**.
- Sau vài giây URL `https://<random>.trycloudflare.com` hiện ra; nick Zalo đã cấu hình nhận tin nhắn chứa URL.
- App **không** tự bật tunnel khi restart (an toàn) — phải bật tay lại.

> ⚠️ **CẢNH BÁO BẢO MẬT:** URL tunnel là công khai trên Internet. **Bất kỳ ai có URL đều truy cập được app** (chỉ chặn ở lớp đăng nhập admin). Vì app tự gửi URL cho nick Zalo đã cấu hình → **nick lạ nhận URL = nick lạ có thể vào app**. Chỉ dùng cho demo/dev cá nhân, gửi URL cho người tin tưởng, và đặt mật khẩu admin mạnh. Tắt tunnel khi không dùng.

## Cảnh báo

- `zca-js` là API **không chính thức** → có rủi ro khóa tài khoản. Nên dùng tài khoản phụ.
- Một tài khoản chỉ nên **một** listener. Mở Zalo Web trên trình duyệt song song có thể ngắt kết nối.
- Lịch sử chat **1-1** không sync đủ 100% (zca-js không có API history per-thread cho DM);
  **nhóm** sync tốt hơn qua `getGroupChatHistory`. Tin chỉ lưu khi server đang chạy và
  listener nhận được (hoặc khi mở nhóm và sync history).
- Không chạy nhiều tiến trình `node server.js` cùng lúc (xung đột listener/port).
