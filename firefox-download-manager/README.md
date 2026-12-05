# PDM – Parallel Download Manager (Firefox extension)

Extension Firefox hoạt động giống IDM:

- **Bắt link tải**: khi Firefox bắt đầu tải một file (theo danh sách đuôi file và kích thước tối thiểu), PDM huỷ download đó và tự tải lại bằng nhiều kết nối. Có thêm menu chuột phải **“Tải bằng PDM”** cho link, video, audio, ảnh.
- **Tách part**: file được chia thành N part (mặc định 8), mỗi part tải song song bằng một kết nối riêng (`Range: bytes=start-end`).
- **Chia part động**: kết nối nào xong sớm sẽ cắt đôi phần còn lại của part lớn nhất đang tải và nhận nửa sau, nên mọi kết nối đều bận tới cuối (giống IDM).
- **Resume**: dữ liệu được ghi xuống IndexedDB theo từng khối 1 MB kèm vị trí. Có thể tạm dừng/tiếp tục, và tắt hẳn Firefox rồi mở lại vẫn tải tiếp từ chỗ dở.
- **Tự thử lại** khi rớt mạng (exponential backoff, tiếp tục đúng byte đang dở).
- **Phát hiện file đổi trên server** bằng `If-Range` (ETag/Last-Modified), để không ghép nhầm dữ liệu cũ với mới.
- Giữ **Referer** và cookie đăng nhập khi tải (nhiều host chặn nếu thiếu).
- Popup hiển thị tiến độ từng part, tốc độ, thời gian còn lại; giới hạn số file tải cùng lúc.

## Cài đặt để chạy thử

1. Mở `about:debugging#/runtime/this-firefox`
2. Bấm **Load Temporary Add-on…** → chọn file `firefox-download-manager/manifest.json`

Hoặc dùng [web-ext](https://github.com/mozilla/web-ext):

```bash
cd firefox-download-manager
```

```bash
npx web-ext run
```

Cần Firefox 142 trở lên. Muốn cài vĩnh viễn thì phải ký extension qua [addons.mozilla.org](https://addons.mozilla.org/developers/) (có thể chọn “unlisted”, không công khai). File zip để upload tạo bằng lệnh `npm run build`.

## Cách hoạt động

```
Firefox bắt đầu download ─► downloads.onCreated ─► huỷ + xoá khỏi danh sách của Firefox
                                                     │
                                                     ▼
Probe: GET Range: bytes=0-0 ──► 206 + Content-Range ─► biết kích thước, resume được
                            └─► 200                  ─► tải 1 luồng, không resume được
                                                     │
                                                     ▼
Chia N part ─► N kết nối song song ─► mỗi 1 MB ghi xuống IndexedDB {offset, blob}
                  ▲            │
                  └─ part xong sớm sẽ cắt đôi part lớn nhất còn lại
                                                     │
                                                     ▼
Ghép các khối theo offset thành 1 Blob ─► downloads.download(blob URL) ─► lưu vào thư mục Downloads
```

| File | Vai trò |
|---|---|
| `src/background/engine.js` | Lõi: probe, chia part, tải song song, chia part động, retry, resume, ghép file. Không gọi API `browser.*` nên test được bằng Node. |
| `src/background/db.js` | IndexedDB: trạng thái các download và các khối dữ liệu |
| `src/background/main.js` | Nối engine với Firefox: lưu file, chèn Referer, badge, thông báo, giao tiếp với popup |
| `src/background/capture.js` | Bắt download của Firefox và menu chuột phải |
| `src/popup/` | Giao diện quản lý download (bấm ⤢ để mở trong tab) |
| `src/options/` | Cài đặt: số part, số file cùng lúc, đuôi file cần bắt, kích thước tối thiểu… |

## Test

```bash
npm test
```

Test chạy engine thật với một HTTP server cục bộ và so sánh SHA-256 của file tải về: tải nhiều part, chia part động, pause/resume (kiểm tra không tải lại phần đã có), resume sau khi “tắt trình duyệt”, server không hỗ trợ Range, kết nối chập chờn, file bị thay đổi trên server, lỗi 404, giới hạn số file cùng lúc, file rỗng.

## Giới hạn hiện tại

- **Dung lượng tạm gấp đôi**: dữ liệu nằm trong IndexedDB cho tới khi ghép xong rồi mới ghi ra thư mục Downloads (extension không được ghi file trực tiếp xuống đĩa). Tải file 10 GB cần khoảng 20 GB trống trong lúc ghép.
- Download dạng **POST** (form submit) hoặc link dùng một lần không tải lại được. Khi đó bấm nút 🦊 để Firefox tự tải.
- Download trong **cửa sổ riêng tư** không bị bắt.
- Không bắt được video stream (HLS/DASH, `blob:`).
- Server không hỗ trợ Range thì chỉ tải được 1 luồng; tạm dừng xong sẽ phải tải lại từ đầu.
