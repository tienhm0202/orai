# AFK Journey Ascension Calculator

Static web tool (HTML + JS, no build step). Nhập vé banner, kim cương, số bản sao đang có, pity, Acorn → tính tài nguyên cần để lên **Supreme+ (S+)**, **Paragon 2**, **Paragon 4**, hoặc bậc tối đa đạt được với tài nguyên hiện có.

- Pity rate-up: 40 roll = 1 bản sao; 40 vé = 3000 kim cương (75/roll). Tính theo worst case.
- Bảng chi phí nằm trong `calc.js` (`TIERS`).

## Deploy lên Vercel
1. Import repo trên vercel.com → **Root Directory**: `afk-journey-calc`.
2. Framework Preset: **Other**, không cần build command / output directory.
3. Deploy.

Hoặc CLI: `cd afk-journey-calc && npx vercel --prod`.

## Chạy local
Mở `index.html` trực tiếp trong trình duyệt, hoặc `npx serve .`
