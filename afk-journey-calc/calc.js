// AFK Journey ascension calculator — pure logic (browser + Node).
// Số liệu: bảng 'Ascension requirements' của Prydwen (đối chiếu từ ảnh chụp).
// Nếu game cập nhật, chỉ cần sửa bảng TIERS bên dưới.
(function (root) {
  const PITY = 40;               // 40 roll chắc chắn ra tướng rate-up
  const DIAMONDS_PER_PULL = 300; // 3000 kim cương / 10 roll

  // copies = số bản sao cần thêm cho bước này, acorns = Faction Acorn cần thêm.
  // Tướng nhận lần đầu ở bậc Epic (bản sao đầu tiên).
  const TIERS = {
    // Bảng "Ascension requirements" của Prydwen. Tướng mới nhận ở bậc đầu tiên (1 bản gốc).
    A: [ // A-Level: bắt đầu ở Elite
      { name: 'Elite', copies: 1, acorns: 0 },
      { name: 'Elite+', copies: 1, acorns: 0 },
      { name: 'Epic', copies: 3, acorns: 0 },
      { name: 'Epic+', copies: 4, acorns: 0 },
      { name: 'Legendary', copies: 5, acorns: 0 },
      { name: 'Legendary+', copies: 8, acorns: 0 },
      { name: 'Mythic', copies: 10, acorns: 0 },
      { name: 'Mythic+', copies: 12, acorns: 0 },
      { name: 'Supreme', copies: 0, acorns: 200 },
      { name: 'Supreme+', copies: 20, acorns: 0 },
      { name: 'Paragon 1', copies: 45, acorns: 0 },
      { name: 'Paragon 2', copies: 45, acorns: 0 },
      { name: 'Paragon 3', copies: 68, acorns: 0 },
      { name: 'Paragon 4', copies: 68, acorns: 0 },
    ],
    S: [ // S-Level: bắt đầu ở Epic
      { name: 'Epic', copies: 1, acorns: 0 },
      { name: 'Epic+', copies: 1, acorns: 0 },
      { name: 'Legendary', copies: 0, acorns: 50 },
      { name: 'Legendary+', copies: 2, acorns: 0 },
      { name: 'Mythic', copies: 0, acorns: 100 },
      { name: 'Mythic+', copies: 2, acorns: 0 },
      { name: 'Supreme', copies: 0, acorns: 200 },
      { name: 'Supreme+', copies: 2, acorns: 0 },
      { name: 'Paragon 1', copies: 6, acorns: 0 },
      { name: 'Paragon 2', copies: 6, acorns: 0 },
      { name: 'Paragon 3', copies: 9, acorns: 0 },
      { name: 'Paragon 4', copies: 9, acorns: 0 },
    ],
    CH: [ // Celestial / Hypogean: bắt đầu ở Epic, không dùng Acorn
      { name: 'Epic', copies: 1, acorns: 0 },
      { name: 'Epic+', copies: 1, acorns: 0 },
      { name: 'Legendary', copies: 1, acorns: 0 },
      { name: 'Legendary+', copies: 1, acorns: 0 },
      { name: 'Mythic', copies: 2, acorns: 0 },
      { name: 'Mythic+', copies: 2, acorns: 0 },
      { name: 'Supreme', copies: 2, acorns: 0 },
      { name: 'Supreme+', copies: 4, acorns: 0 },
      { name: 'Paragon 1', copies: 4, acorns: 0 },
      { name: 'Paragon 2', copies: 4, acorns: 0 },
      { name: 'Paragon 3', copies: 6, acorns: 0 },
      { name: 'Paragon 4', copies: 6, acorns: 0 },
    ],
  };

  const TARGETS = ['Supreme+', 'Paragon 1', 'Paragon 2', 'Paragon 3', 'Paragon 4'];

  function cumulative(type) {
    let c = 0, a = 0;
    return TIERS[type].map(t => { c += t.copies; a += t.acorns; return { name: t.name, copies: c, acorns: a, stepCopies: t.copies, stepAcorns: t.acorns }; });
  }

  // Số roll tối đa (worst case) để có k bản sao, khi đã quay `pity` roll chưa ra.
  function pullsForCopies(k, pity, per) { per = per || PITY; return k <= 0 ? 0 : Math.max(0, per * k - pity); }
  // Số bản sao chắc chắn có với n roll.
  function copiesFromPulls(n, pity, per) { per = per || PITY; return Math.floor((n + pity) / per); }

  function calculate(input) {
    const type = TIERS[input.type] ? input.type : 'S';
    const tickets = Math.max(0, Math.floor(input.tickets || 0));
    const diamonds = Math.max(0, Math.floor(input.diamonds || 0));
    const owned = Math.max(0, Math.floor(input.copies || 0));
    const per = Math.max(1, Math.floor(input.pullsPerCopy || PITY));
    const dpp = Math.max(1, Math.floor(input.diamondsPerPull || DIAMONDS_PER_PULL));
    const pity = Math.min(per - 1, Math.max(0, Math.floor(input.pity || 0)));
    const acornsOwned = type !== 'CH' ? Math.max(0, Math.floor(input.acorns || 0)) : 0;

    const pullsAvailable = tickets + Math.floor(diamonds / dpp);
    const cum = cumulative(type);

    const targets = TARGETS.map(name => {
      const t = cum.find(x => x.name === name);
      const copiesNeeded = Math.max(0, t.copies - owned);
      const pulls = pullsForCopies(copiesNeeded, pity, per);
      const ticketsUsed = Math.min(tickets, pulls);
      const diamondPulls = pulls - ticketsUsed;
      const diamondsNeeded = diamondPulls * dpp;
      const acornsNeeded = Math.max(0, t.acorns - acornsOwned);
      return {
        name, totalCopies: t.copies, copiesNeeded, pulls, ticketsUsed,
        diamondsNeeded, diamondsShort: Math.max(0, diamondsNeeded - diamonds),
        acornsTotal: t.acorns, acornsNeeded,
        enough: pulls <= pullsAvailable && acornsNeeded === 0,
      };
    });

    const guaranteed = copiesFromPulls(pullsAvailable, pity, per);
    const totalCopies = owned + guaranteed;
    let maxTier = null, maxIdx = -1;
    cum.forEach((t, i) => { if (t.copies <= totalCopies && t.acorns <= acornsOwned) { maxTier = t.name; maxIdx = i; } });
    // Bậc tối đa nếu chỉ tính bản sao (thiếu Acorn)
    let maxByCopies = null;
    cum.forEach(t => { if (t.copies <= totalCopies) maxByCopies = t.name; });
    const next = cum[maxIdx + 1] || null;
    let nextInfo = null;
    if (next) {
      const need = Math.max(0, next.copies - owned);
      const pulls = pullsForCopies(need, pity, per);
      nextInfo = {
        name: next.name,
        extraPulls: Math.max(0, pulls - pullsAvailable),
        extraAcorns: Math.max(0, next.acorns - acornsOwned),
      };
    }
    const leftoverPulls = pullsAvailable; // hiển thị tổng roll

    return {
      per, dpp, type, pity, owned, tickets, diamonds, acornsOwned, pullsAvailable: leftoverPulls,
      guaranteedCopies: guaranteed, totalCopies, maxTier, maxByCopies, next: nextInfo,
      targets, table: cum,
    };
  }

  const api = { PITY, DIAMONDS_PER_PULL, TIERS, TARGETS, cumulative, pullsForCopies, copiesFromPulls, calculate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.AFKCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
