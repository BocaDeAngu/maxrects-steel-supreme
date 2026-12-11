/**
 * MaxRects Bin Packing — with 3-region split, BRS heuristic, look-ahead,
 * and configurable strategy (estrategia) that tunes sort, scoring tiers,
 * split bias, and placement direction for 4 distinct packing patterns.
 *
 * Algorithm:
 *  1. Maintain a list of free rectangles (freeRects).
 *  2. For each piece, evaluate every (freeRect × orientation) candidate.
 *  3. Score each candidate via BRS (Best Remaining Space):
 *       - Simulate split and measure the largest resulting free rect.
 *       - Bonus: check whether look-ahead pieces fit afterward.
 *  4. Place the piece at the highest-scoring position and split the rect.
 *  5. Merge adjacent free rects to reduce fragmentation.
 *  6. Prune any rect fully contained within another.
 *
 * Reference: https://github.com/juj/RectangleBinPack (original MaxRects)
 */

// ═══════════════════════════════════════════════════════════
//  Strategy configuration
// ═══════════════════════════════════════════════════════════

// Comparadores de ordem canônicos — usados pelo sortMode (opts), pela
// estratégia e pela variação de ordem por chapa (Fase 2.1).
const SORT_FNS = {
  'area-desc': (a, b) => (b.w * b.h) - (a.w * a.h),
  'width-desc': (a, b) => b.w - a.w || (b.w * b.h) - (a.w * a.h),
  'height-desc': (a, b) => b.h - a.h || (b.w * b.h) - (a.w * a.h)
};

/**
 * Maps estrategia (0|1|2|3) to a full algorithm configuration:
 *   direcao, sort order, lookAhead, split bias, and per-tier weights.
 *
 * Each tier has a `weight` multiplier and optional `mode` string.
 *
 * Tiers (applied in _scoreCandidate):
 *   Tier 1 — look-ahead future-fit count
 *   Tier 2 — spatial scoring (BRS classic, SRS directional, or none)
 *   Tier 3 — alignment bonus (how well piece fills the dimension)
 *   Tier 4 — waste penalty (large free rect eaten by small piece)
 *   Tier 5 — squareness bonus (prefer splits leaving near-square rects)
 *   Tiebreaker — direcao-based position preference
 *
 * @param {number} estrategia — 0=Vertical, 1=Horizontal, 2=Supreme, 3=Guilhotina
 * @returns {object} config
 */
const DEFAULT_TIERS = {
  tier1: {},
  tier2: { weight: 1.0, mode: 'brs' },
  tier3: { weight: 0 },
  tier4: { weight: 0.05 },
  tier5: { weight: 0.02 },
  tiebreaker: { weight: 0 }
};

function _strategyConfig(estrategia) {
  const e = [0, 1, 2, 3].includes(estrategia) ? estrategia : 0;

  switch (e) {
    // ═══ Vertical (0) — pure vertical columns ═══
    // BRS + mode 'direcao' + fit-only rotation.
    // mode='direcao': cand.py × binArea/binH → prefere BOTTOM → colunas consomem Y.
    // fit-only: não rotaciona a menos que a orientação original não caiba.
    case 0:
      return {
        label: 'Vertical',
        direcao: 'vertical',
        sortComparator:
          (a, b) => b.w - a.w || (b.w * b.h) - (a.w * a.h),
        lookAhead: 0,
        splitBias: 40,
        zonaPct: 1,
        rotationMode: 'fit-only',
        tiers: {
          tier2: { weight: 1.0, mode: 'direcao' },
          tier3: { weight: 0 },
          tier4: { weight: 0 },
          tier5: { weight: 0 },
          tiebreaker: { weight: 0 }
        }
      };

    // ═══ Horizontal (1) — pure horizontal rows ═══
    // mode='direcao': cand.px × binArea/binW → prefere RIGHT → fileiras consomem X.
    // fit-only: só rotaciona se necessário.
    case 1:
      return {
        label: 'Horizontal',
        direcao: 'horizontal',
        sortComparator:
          (a, b) => b.h - a.h || (b.w * b.h) - (a.w * a.h),
        lookAhead: 0,
        splitBias: 60,
        zonaPct: 1,
        rotationMode: 'fit-only',
        tiers: {
          tier2: { weight: 1.0, mode: 'direcao' },
          tier3: { weight: 0 },
          tier4: { weight: 0 },
          tier5: { weight: 0 },
          tiebreaker: { weight: 0 }
        }
      };

    // ═══ Supreme (2) — rectangular block + zones + adaptive split ═══
    // BAF (Best Area Fit): large piece→large space, small piece→small space.
    // Otimizado via random search (N=500, 2026-07-15) c/ filtro material+espessura.
    case 2:
      return {
        label: 'Supreme',
        direcao: '',
        sortComparator: (a, b) => (b.w * b.h) - (a.w * a.h),
        lookAhead: 0,
        splitBias: 38,
        // zonaPct>0 mantém a política Y-first: enquanto a coluna atual
        // comporta a peça, o Supreme não abre uma nova coluna em X.
        zonaPct: 1,
        beamWidth: 35,
        tiers: {
          tier2: { weight: 4.76, mode: 'baf' },
          tier3: { weight: 0 },
          tier4: { weight: 0 },
          tier5: { weight: 4.75 },
          tiebreaker: { weight: 0 }
        },
        scoreLayoutWeights: { compactness: 0.69, avgFit: 0.95, brsNorm: 0.17 },
        adaptiveSplit: 0.5,
        zoneThreshold: 0.99,
        zonePenalty: 5.0,
        zoneSpanWeight: 0.5
      };

    // ═══ Guilhotina (3) — shelf NFDH + h* ═══
    // Cortável por construção: fileiras edge-to-edge (cortes H entre
    // fileiras + cortes V dentro de cada fileira). beamWidth=0 → o _run
    // segue o caminho shelf (nunca beam/greedy). h* (fileiras uniformes)
    // minimiza os vãos internos (perda).
    case 3:
      return {
        label: 'Guilhotina',
        direcao: '',
        sortComparator: (a, b) => b.h - a.h || b.w - a.w, // NFDH clássico (altura desc)
        lookAhead: 0,
        splitBias: 50,
        zonaPct: 0,
        beamWidth: 0,
        tiers: {
          tier2: { weight: 0 },
          tier3: { weight: 0 },
          tier4: { weight: 0 },
          tier5: { weight: 0 },
          tiebreaker: { weight: 0 }
        },
        scoreLayoutWeights: { compactness: 0, avgFit: 0, brsNorm: 0 }
      };
  }
}

// ────────────────────────────────────────────────────────────
//  MaxRectsBin
// ────────────────────────────────────────────────────────────

class MaxRectsBin {
  /**
   * @param {number} width  - Sheet width in mm
   * @param {number} height - Sheet height in mm
   * @param {object} [opts] - Configuration object
   * @param {number} [opts.margin=0]     - Gap between pieces
   * @param {string} [opts.direcao='']   - 'vertical'|'horizontal'|''
   * @param {number} [opts.estrategia=0]  - 0=Vertical, 1=Horizontal, 2=Supreme, 3=Guilhotina
   * @param {object} [opts.tiers]        - Override tiers for the strategy
   * @param {string} [opts.sortMode]     - Override sort mode
   * @param {number} [opts.splitBias]    - Override split bias
   * @param {number} [opts.lookAheadOverride] - Override look-ahead depth
   * @param {object} [opts.scoreLayoutWeights] - Override _scoreLayout weights { compactness, avgFit, brsNorm }
   */
  constructor(width, height, opts = {}) {
    this.binW = width;
    this.binH = height;
    this.margin = opts.margin || 0;
    this.direcao = opts.direcao || '';
    // NOVO: freeRects opcional (polígono). Quando omitido, 1 ret = chapa inteira.
    this.freeRects = opts.freeRects
      ? opts.freeRects.map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h }))
      : [{ x: 0, y: 0, w: width, h: height }];
    // NOVO: áreas não-usáveis dentro do bounding box do polígono
    this.voidRects = opts.voidRects
      ? opts.voidRects.map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h }))
      : [];
    // NOVO: snapshot dos retângulos originais — usado no merge check
    this.sheetRects = this.freeRects.map(r => ({ ...r }));
    this.placed = [];

    // estrategia -1 = backward compat (classic direcao mode, no overrides)
    const est = [0, 1, 2, 3].includes(opts.estrategia) ? opts.estrategia : -1;
    this.estrategia = est;
    if (est >= 0) {
      const cfg = _strategyConfig(est);
      this._strategy = cfg;
      this.direcao = cfg.direcao; // strategy direcao overrides passed direcao

      // Aplica overrides externos (disputa de agents)
      if (opts.tiers) {
        this._strategy.tiers = opts.tiers;
      }
      if (opts.sortMode) {
        if (SORT_FNS[opts.sortMode]) {
          this._strategy.sortComparator = SORT_FNS[opts.sortMode];
        }
      }
      if (opts.splitBias !== undefined) {
        this._strategy.splitBias = opts.splitBias;
      }
      if (opts.lookAheadOverride !== undefined) {
        this._strategy.lookAhead = opts.lookAheadOverride;
      }
      // zonaPct: 0 = desligado, >0 = ligado (fator de comprimento).
      // null/NaN (ex: coluna zona_pct NULL no banco, convertida em 0 pelo
      // wrapper) = não configurado → usa o default da estratégia (0).
      const zp = opts.zonaPct != null && !isNaN(opts.zonaPct) ? Number(opts.zonaPct) : (cfg.zonaPct ?? 0);
      this._strategy.zonaPct = zp;
      // scoreLayoutWeights, com override externo se explícito
      if (opts.scoreLayoutWeights) {
        this._strategy.scoreLayoutWeights = opts.scoreLayoutWeights;
      }
      // Parâmetros de zoneamento, com override externo
      if (opts.zoneThreshold !== undefined) {
        this._strategy.zoneThreshold = opts.zoneThreshold;
      }
      if (opts.zonePenalty !== undefined) {
        this._strategy.zonePenalty = opts.zonePenalty;
      }
      if (opts.adaptiveSplit !== undefined) {
        this._strategy.adaptiveSplit = opts.adaptiveSplit;
      }
      if (opts.zoneSpanWeight !== undefined) {
        this._strategy.zoneSpanWeight = opts.zoneSpanWeight;
      }
    } else {
      this._strategy = null;
    }

    this._lastPx = -1;
    this._lastPy = -1;
    this._bboxMinX = Infinity;
    this._bboxMinY = Infinity;
    this._bboxMaxX = -Infinity;
    this._bboxMaxY = -Infinity;
    this._placedArea = 0;     // soma das áreas das peças colocadas (para density scoring)
    this._zonaX = null;       // linha virtual da zona (borda direita da coluna atual)
    this._zonaColMaxY = 0;    // maior Y ocupado na coluna atual (espaço vertical restante)
    this._zonaFactor = 1;     // fator de penalidade de ultrapassagem (1 = sem punição)
    this._alignAxis = null;   // 'x' (horizontal row) or 'y' (vertical column)
    this._alignW = 0;         // piece width  that triggered alignment
    this._alignH = 0;         // piece height that triggered alignment
    this._alignAnchorPos = -1; // py (alignAxis='x') ou px (alignAxis='y')
    this._hStar = opts.hStar || null; // altura de fileira ótima do pool (null = livre)
  }

  /**
   * Deep clone this bin — usado pelo Beam Search para bifurcar caminhos.
   */
  clone() {
    const c = Object.create(MaxRectsBin.prototype);
    c.binW = this.binW;
    c.binH = this.binH;
    c.margin = this.margin;
    c.direcao = this.direcao;
    c.estrategia = this.estrategia;
    c.freeRects = this.freeRects.slice();
    // Objetos placed são imutáveis durante o beam (só o compact final muta x/y do vencedor);
    // compartilhar referências elimina O(placed) cópias de objeto por candidato.
    // freeRects/voidRects/sheetRects: mesmo princípio — o beam só faz splice/push
    // (nunca muta objeto); o merge dos vencedores copia antes de mutar (copy-on-write).
    c.placed = this.placed.slice();
    c._placedArea = this._placedArea;
    c._zonaX = this._zonaX;
    c._zonaColMaxY = this._zonaColMaxY;
    c._zonaFactor = this._zonaFactor;
    c._bboxMinX = this._bboxMinX;
    c._bboxMinY = this._bboxMinY;
    c._bboxMaxX = this._bboxMaxX;
    c._bboxMaxY = this._bboxMaxY;
    c._lastPx = this._lastPx;
    c._lastPy = this._lastPy;
    c._alignAxis = this._alignAxis;
    c._alignW = this._alignW;
    c._alignH = this._alignH;
    c._alignAnchorPos = this._alignAnchorPos;
    c._hStar = this._hStar;
    c._strategy = this._strategy; // read-only após o constructor — clone JSON era desperdício
    c.voidRects = this.voidRects.slice();
    c.sheetRects = this.sheetRects.slice();
    return c;
  }

  /**
   * Place a single piece (w × h) into the bin.
   *
   * @param {number} w - Piece width
   * @param {number} h - Piece height
   * @param {object} [opts]
   * @param {number} [opts.lookAhead]   - Override strategy lookAhead (optional)
   * @param {Array}  [opts.remaining=[]] - Remaining pieces for look-ahead
   * @param {boolean|string} [opts.rotation=true] - Allow 90° rotation. Pass 'fit-only' to only rotate when original orientation doesn't fit anywhere
   * @returns {object|null} Placed rect { x, y, width, height, rotated } or null
   */
  insert(w, h, opts = {}) {
    // lookAhead from strategy config unless explicitly overridden
    const lookAhead = opts.lookAhead != null ? opts.lookAhead : (this._strategy?.lookAhead ?? 1);
    const { remaining = [], rotation = true } = opts;
    // Encaixe com transbordo de margin permitido SÓ na borda do bin:
    // a peça REAL precisa caber no free rect; a faixa de margin pode
    // transbordar quando o fr encosta na borda do bin (peça↔borda é
    // responsabilidade do border do sheet, não da margin).
    const cab = (ww, hh, fr) => _cabeComMargem(fr, ww, hh, this.binW, this.binH, this.margin);

    // ── rotationMode: 'fit-only' tenta sem rotação primeiro ──
    // Só rotaciona se a orientação original não couber em nenhum free rect.
    let candidates = [];

    // Pass 1: orientação original
    for (let i = 0; i < this.freeRects.length; i++) {
      const fr = this.freeRects[i];
      const c = cab(w, h, fr);
      if (c) {
        candidates.push({
          frIdx: i, px: fr.x, py: fr.y,
          pw: c.pw, ph: c.ph,
          rotated: false
        });
      }
    }

    // Pass 2: se nada coube sem rotação, tenta com rotação
    // rotation='fit-only' OU rotation=true (classic-greedy): rotaciona
    // apenas como fallback — se a orientação original couber em algum
    // free rect, ela vence (candidatos do Pass 1 ficam).
    if (candidates.length === 0 && rotation) {
      for (let i = 0; i < this.freeRects.length; i++) {
        const fr = this.freeRects[i];
        const c = cab(h, w, fr);
        if (c) {
          candidates.push({
            frIdx: i, px: fr.x, py: fr.y,
            pw: c.pw, ph: c.ph,
            rotated: true
          });
        }
      }
    }

    // Pass 3: Supreme normal — preserva candidatos naturais e acrescenta
    // rotações, mesmo quando a orientação natural já cabe em outro espaço.
    // As estratégias direcionais usam fit-only e não entram neste caminho.
    if (this.estrategia === 2 && rotation && rotation !== 'fit-only') {
      const addNatural = candidates.length === 0;
      for (let i = 0; i < this.freeRects.length; i++) {
        const fr = this.freeRects[i];
        if (addNatural) {
          const c = cab(w, h, fr);
          if (c) {
            candidates.push({
              frIdx: i, px: fr.x, py: fr.y,
              pw: c.pw, ph: c.ph,
              rotated: false
            });
          }
        }
        const c = cab(h, w, fr);
        if (c) {
          candidates.push({
            frIdx: i, px: fr.x, py: fr.y,
            pw: c.pw, ph: c.ph,
            rotated: true
          });
        }
      }
    }

    if (candidates.length === 0) return null;

    // Supreme: consome Y antes de abrir coluna em X quando há uma
    // alternativa real dentro da coluna atual. A zona é uma preferência
    // do Supreme; Vertical/Horizontal mantêm seus eixos explícitos.
    if (this.estrategia === 2 && this._strategy?.zonaPct > 0 &&
        this._zonaX !== null && this._zonaX !== undefined) {
      const fitsCurrentColumn = candidates.some(c => c.px + c.pw <= this._zonaX);
      if (fitsCurrentColumn) {
        candidates = candidates.filter(c => c.px + c.pw <= this._zonaX);
      }
    }

    // ── Score each candidate ────────────────────────────────
    let best = null;
    let bestScore = -Infinity;

    for (const cand of candidates) {
      const score = this._scoreCandidate(cand, { lookAhead, remaining, rotation });
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    // ── Place the piece ─────────────────────────────────────
    // IMPORTANTE: quando rotacionado, o espaço ocupado tem dimensões TROCADAS
    // (largura = altura original, altura = largura original).
    // O split (pw/ph) já usa as dimensões da orientação escolhida,
    // então o placedRect precisa refletir o espaço REALMENTE ocupado
    // para que os free rects não sobreponham a peça.
    const placedRect = {
      x: best.px, y: best.py,
      width: best.rotated ? h : w,
      height: best.rotated ? w : h,
      rotated: best.rotated
    };
    this.placed.push(placedRect);
    this._placedArea += placedRect.width * placedRect.height;
    this._splitRect(best.frIdx, best.px, best.py, best.pw, best.ph);

    if (this.estrategia === 2 && this._strategy?.zonaPct > 0) {
      const br = best.px + best.pw;
      const bb = best.py + best.ph;
      if (this._zonaX === null || this._zonaX === undefined || br > this._zonaX) {
        this._zonaX = br;
        this._zonaColMaxY = bb;
      } else if (bb > this._zonaColMaxY) {
        this._zonaColMaxY = bb;
      }
    }

    // ── Clip free rects that overlap the newly placed piece ──
    // _splitRect only acts on the free rect where the piece was placed.
    // Other free rects (from previous splits elsewhere) may overlap the
    // new piece — clip them to prevent future placements from colliding.
    const cx = best.px, cy = best.py, cw = best.pw, ch = best.ph;
    for (let fi = this.freeRects.length - 1; fi >= 0; fi--) {
      const fr = this.freeRects[fi];
      if (fr.x >= cx + cw || fr.x + fr.w <= cx ||
          fr.y >= cy + ch || fr.y + fr.h <= cy) continue; // no overlap

      // Clip: split overlapping free rect into up to 4 non-overlapping pieces
      const clipped = [];
      // Left strip (x < cx)
      if (fr.x < cx) clipped.push({ x: fr.x, y: fr.y, w: cx - fr.x, h: fr.h });
      // Right strip (x > cx + cw)
      if (fr.x + fr.w > cx + cw) clipped.push({ x: cx + cw, y: fr.y, w: fr.x + fr.w - (cx + cw), h: fr.h });
      // Top strip (y < cy) — overlaps only in the X range of the clip rect
      if (fr.y < cy) {
        const nx = Math.max(fr.x, cx);
        const nw = Math.min(fr.x + fr.w, cx + cw) - nx;
        if (nw > 0) clipped.push({ x: nx, y: fr.y, w: nw, h: cy - fr.y });
      }
      // Bottom strip (y > cy + ch)
      if (fr.y + fr.h > cy + ch) {
        const nx = Math.max(fr.x, cx);
        const nw = Math.min(fr.x + fr.w, cx + cw) - nx;
        if (nw > 0) clipped.push({ x: nx, y: cy + ch, w: nw, h: fr.y + fr.h - (cy + ch) });
      }

      this.freeRects.splice(fi, 1);
      for (const c of clipped) {
        if (c.w > 0 && c.h > 0) this.freeRects.push(c);
      }
    }

    // NOVO: clip também contra voidRects (polígono)
    for (let fi = this.freeRects.length - 1; fi >= 0; fi--) {
      const fr = this.freeRects[fi];
      for (const vr of this.voidRects) {
        if (fr.x >= vr.x + vr.w || fr.x + fr.w <= vr.x ||
            fr.y >= vr.y + vr.h || fr.y + fr.h <= vr.y) continue;
        // Clip: subtrai void rect do free rect
        const clipped = [];
        if (fr.x < vr.x) clipped.push({ x: fr.x, y: fr.y, w: vr.x - fr.x, h: fr.h });
        if (fr.x + fr.w > vr.x + vr.w) clipped.push({ x: vr.x + vr.w, y: fr.y, w: fr.x + fr.w - (vr.x + vr.w), h: fr.h });
        if (fr.y < vr.y) {
          const nx = Math.max(fr.x, vr.x);
          const nw = Math.min(fr.x + fr.w, vr.x + vr.w) - nx;
          if (nw > 0) clipped.push({ x: nx, y: fr.y, w: nw, h: vr.y - fr.y });
        }
        if (fr.y + fr.h > vr.y + vr.h) {
          const nx = Math.max(fr.x, vr.x);
          const nw = Math.min(fr.x + fr.w, vr.x + vr.w) - nx;
          if (nw > 0) clipped.push({ x: nx, y: vr.y + vr.h, w: nw, h: fr.y + fr.h - (vr.y + vr.h) });
        }
        this.freeRects.splice(fi, 1);
        for (const c of clipped) {
          if (c.w > 0 && c.h > 0) this.freeRects.push(c);
        }
        break; // fr alterado, próximo fi
      }
    }

    this._lastPx = best.px;
    this._lastPy = best.py;
    if (best.px < this._bboxMinX) this._bboxMinX = best.px;
    if (best.py < this._bboxMinY) this._bboxMinY = best.py;
    const br = best.px + best.pw;
    const bb = best.py + best.ph;
    if (br > this._bboxMaxX) this._bboxMaxX = br;
    if (bb > this._bboxMaxY) this._bboxMaxY = bb;

    // Square mode: ancora posição da 1ª peça do lote
    if (this._alignAxis && this._alignAnchorPos < 0) {
      this._alignAnchorPos = (this._alignAxis === 'x') ? best.py : best.px;
    }

    return placedRect;
  }

  // ──────────────────────────────────────────────────────────
  //  Scoring: BRS + Look-ahead (multi-tier, strategy-configurable)
  // ──────────────────────────────────────────────────────────

  /**
   * Score one candidate placement using tiered BRS + look-ahead.
   *
   * Each tier's weight is read from `this._strategy.tiers`, allowing
   * each estrategia to tune the scoring independently.
   *
   * Tier 1 — look-ahead future-fit count (dominant: binArea × 2 per piece).
   * Tier 2 — spatial score: BRS (largest remaining rect) or direcao-directional.
   * Tier 3 — alignment bonus (piece fills the target dimension).
   * Tier 4 — waste penalty (large free rect consumed by small piece).
   * Tier 5 — squareness bonus (prefer splits leaving near-square rects).
   * Tiebreaker — direcao position preference (tiny weight, only breaks ties).
   */
  _scoreCandidate(cand, { lookAhead, remaining, rotation }) {
    const fr = this.freeRects[cand.frIdx];
    const vSplits = this._genSplitV(fr, cand.px, cand.py, cand.pw, cand.ph);
    const hSplits = this._genSplitH(fr, cand.px, cand.py, cand.pw, cand.ph);

    // Pick the better split (com bias direcional do splitBias da estratégia)
    // Usa splitBias para alinhar com _splitRect — se sem estratégia, fallback 5x.
    let maxV = vSplits.reduce((m, r) => Math.max(m, r.w * r.h), 0);
    let maxH = hSplits.reduce((m, r) => Math.max(m, r.w * r.h), 0);

    const sb = this._strategy?.splitBias ?? 0;
    if (sb > 0) {
      if (this.direcao === 'vertical') {
        maxV *= sb;
      } else if (this.direcao === 'horizontal') {
        maxH *= sb;
      }
    } else {
      // Fallback clássico — bias suave 5x para direção sem estratégia
      if (this.direcao === 'vertical') {
        maxV *= 5;
      } else if (this.direcao === 'horizontal') {
        maxH *= 5;
      }
    }

    const splits = maxV <= maxH ? vSplits : hSplits;
    const binArea = this.binW * this.binH;
    const T = this._strategy?.tiers || DEFAULT_TIERS;

    // ── Tier 1: look-ahead (always active, high weight) ──
    let futureFitCount = 0;
    if (lookAhead > 0 && remaining.length > 0 && splits.length > 0) {
      const depth = Math.min(lookAhead, remaining.length);
      for (const sr of splits) {
        let fitsInRect = 0;
        for (let d = 0; d < depth; d++) {
          const p = remaining[d];
          // Mesmo critério do insert: peça real no fr + transbordo de
          // margin permitido só na borda do bin (senão o edge-fit
          // seria subestimado no score).
          if (_cabeComMargem(sr, p.w, p.h, this.binW, this.binH, this.margin) ||
              (rotation && _cabeComMargem(sr, p.h, p.w, this.binW, this.binH, this.margin))) {
            fitsInRect++;
          }
        }
        futureFitCount += fitsInRect;
      }
    }
    const tier1 = futureFitCount * binArea * 2;

    // ── Tier 2: spatial score ───────────────────────────
    let tier2 = 0;
    if (splits.length > 0) {
      const t2 = T.tier2;
      if (t2?.mode === 'direcao' && this.direcao === 'vertical') {
        tier2 = cand.py * binArea / this.binH;
      } else if (t2?.mode === 'direcao' && this.direcao === 'horizontal') {
        tier2 = cand.px * binArea / this.binW;
      } else if (t2?.mode === 'square') {
        // ── Heurística de direção do bloco ─────────────────
        // Antes da 1ª peça pequena, decide direção comparando
        // o bloco total (count * peça) contra a maior dimensão
        // já distribuída (anchor). Escolhe a direção cuja soma
        // mais se aproxima da dimensão do anchor.
        if (this._alignAxis === null && this._lastPx >= 0 && remaining.length > 0) {
          const count = remaining.length + 1;  // +1 p/ peça atual
          const repW = remaining[0].w;
          const repH = remaining[0].h;
          const totalRow = count * repW;   // largura se fileira
          const totalCol = count * repH;   // altura se coluna
          const anchorDim = Math.max(
            this._bboxMaxX - this._bboxMinX,
            this._bboxMaxY - this._bboxMinY
          );
          this._alignAxis = Math.abs(totalRow - anchorDim) <= Math.abs(totalCol - anchorDim)
            ? 'x' : 'y';
          this._alignW = repW;
          this._alignH = repH;
        }

        // Squareness do bounding box após colocar esta peça.
        const newMinX = Math.min(this._bboxMinX, cand.px);
        const newMinY = Math.min(this._bboxMinY, cand.py);
        const newMaxX = Math.max(this._bboxMaxX, cand.px + cand.pw);
        const newMaxY = Math.max(this._bboxMaxY, cand.py + cand.ph);
        const bw = Math.max(1, newMaxX - newMinX);
        const bh = Math.max(1, newMaxY - newMinY);
        tier2 = (Math.min(bw, bh) / Math.max(bw, bh)) * binArea;

        // Penalidade por rotação: quando a peça faz parte de um lote
        // alinhado, rotacionar aumenta a dimensão errada.
        if (this._alignAxis && cand.rotated) {
          tier2 -= binArea * 0.08;
        }

        // Bônus de alinhamento: se a peça tem mesma dimensão do
        // bloco, prefere continuar na mesma fileira (alignAxis='x')
        // ou coluna (alignAxis='y').
        if (this._alignAxis && this._lastPx >= 0) {
          const candW = cand.rotated ? cand.ph - this.margin : cand.pw - this.margin;
          const candH = cand.rotated ? cand.pw - this.margin : cand.ph - this.margin;
          if (candW === this._alignW && candH === this._alignH) {
            // Posição esperada do lote:
            //   'x' = abaixo do anchor (py ≈ bboxMaxY)
            //   'y' = à direita do anchor (px ≈ bboxMaxX)
            // Na 1ª peça, usa o bbox; nas seguintes, usa _alignAnchorPos
            if (this._alignAxis === 'x') {
              const expectedY = this._alignAnchorPos >= 0
                ? this._alignAnchorPos
                : this._bboxMaxY;
              if (Math.abs(cand.py - expectedY) <= this.margin) {
                tier2 += binArea * 0.5;
              }
            } else {
              const expectedX = this._alignAnchorPos >= 0
                ? this._alignAnchorPos
                : this._bboxMaxX;
              if (Math.abs(cand.px - expectedX) <= this.margin) {
                tier2 += binArea * 0.5;
              }
            }
          }
        }
      } else if (t2?.mode === 'density') {
        // ── Densidade do bounding box ──────────────────────
        // Score = (área total colocada) / (área do bbox resultante).
        // Quanto mais compacto o agrupamento, maior o score.
        // Isso penaliza espalhamento desnecessário dentro da chapa.
        const newMinX = Math.min(this._bboxMinX, cand.px);
        const newMinY = Math.min(this._bboxMinY, cand.py);
        const newMaxX = Math.max(this._bboxMaxX, cand.px + cand.pw);
        const newMaxY = Math.max(this._bboxMaxY, cand.py + cand.ph);
        const bboxW = Math.max(1, newMaxX - newMinX);
        const bboxH = Math.max(1, newMaxY - newMinY);
        const totalArea = this._placedArea + cand.pw * cand.ph;
        tier2 = (totalArea / (bboxW * bboxH)) * binArea;
      } else if (t2?.mode === 'baf') {
        // ── Best Area Fit (BAF) normalizado ────────────────
        // Prefere colocação onde a peça preenche a maior proporção
        // do retângulo livre. pieceArea/freeArea = 1 = perfeito.
        // Normalizado por binArea para escala comparável com outros tiers.
        const freeArea = Math.max(1, fr.w * fr.h);
        const pieceArea = cand.pw * cand.ph;
        const fitRatio = pieceArea / freeArea; // 0..1, maior = melhor
        tier2 = fitRatio * binArea;
      } else {
        // BRS clássico
        tier2 = splits.reduce((max, r) => Math.max(max, r.w * r.h), 0);
      }
      tier2 *= (t2?.weight ?? 1.0);
    }

    // ── Tier 3: alignment bonus ─────────────────────────
    let tier3 = 0;
    const t3 = T.tier3;
    if (t3?.mode === 'direcao' && t3.weight > 0) {
      if (this.direcao === 'vertical') {
        // Vertical = colunas → consumir Y → recompensa preencher altura (ph / fr.h)
        tier3 = (cand.ph / fr.h) * binArea * t3.weight;
      } else if (this.direcao === 'horizontal') {
        // Horizontal = fileiras → consumir X → recompensa preencher largura (pw / fr.w)
        tier3 = (cand.pw / fr.w) * binArea * t3.weight;
      }
    }

    // ── Tier 4: waste penalty ───────────────────────────
    // Penaliza colocação que deixa retângulo livre muito maior que a peça
    // (anti-spread: log10 da razão entre maior leftover e 10× área da peça)
    let tier4 = 0;
    const t4 = T.tier4;
    if (t4?.weight && splits.length > 0) {
      const maxResultArea = splits.reduce((max, r) => Math.max(max, r.w * r.h), 0);
      const candArea = cand.pw * cand.ph;
      const ratio = maxResultArea / Math.max(1, candArea * 10);
      tier4 = -Math.log10(Math.max(1, ratio)) * binArea * t4.weight;
    }

    // ── Tier 5: squareness bonus + anti-gap ─────────────
    // Squareness: prefere splits que deixam retângulos aproximadamente
    // quadrados (aspect ratio ~1.0). Penaliza splits que criam "tiras"
    // (aspect ratio extremo < 1:4 ou > 4:1), que geram espaço inútil
    // dentro do bbox da distribuição.
    let tier5 = 0;
    const t5 = T.tier5;
    if (t5?.weight && splits.length > 0) {
      let sqSum = 0;
      let stripCount = 0;
      for (const s of splits) {
        const aspect = Math.min(s.w, s.h) / Math.max(s.w, s.h);
        sqSum += aspect * aspect;
        // Anti-gap: conta quantos splits são "tiras" (aspect < 1:4)
        if (aspect < 0.25) stripCount++;
      }
      const avgSquare = sqSum / splits.length;
      // Cada tira reduz 25% do bonus (max 100%)
      const stripPenalty = Math.min(1, stripCount * 0.25);
      tier5 = avgSquare * (1 - stripPenalty) * binArea * t5.weight;
    }

    // ── Tiebreaker ──────────────────────────────────────
    let tiebreaker = 0;
    const tb = T.tiebreaker;
    if (tb?.weight && tb?.mode === 'direcao') {
      if (this.direcao === 'vertical') {
        tiebreaker = -cand.py * tb.weight;
      } else if (this.direcao === 'horizontal') {
        tiebreaker = -cand.px * tb.weight;
      }
    }

    return tier1 + tier2 + tier3 + tier4 + tier5 + tiebreaker;
  }

  // ──────────────────────────────────────────────────────────
  //  Split — standard MaxRects (vertical-first vs horizontal-first)
  // ──────────────────────────────────────────────────────────

  _splitRect(idx, px, py, pw, ph, skipMaintain, minW) {
    const fr = this.freeRects[idx];
    this.freeRects.splice(idx, 1);

    // Try both split strategies and pick the one with
    // the smaller maximum individual rect (less fragmentation).
    // direcao bias tilts the choice when the sizes are close.
    const vFirst = this._genSplitV(fr, px, py, pw, ph);
    const hFirst = this._genSplitH(fr, px, py, pw, ph);

    let maxV = vFirst.reduce((m, r) => Math.max(m, r.w * r.h), 0);
    let maxH = hFirst.reduce((m, r) => Math.max(m, r.w * r.h), 0);

    // splitBias (from strategy config): strong multiplier on the
    // DIS-favoured split orientation so the other is chosen.
    //   largura  → inflate V → hFirst chosen (fills X = CNC width)
    //   comprimento → inflate H → vFirst chosen (fills Y = CNC length)
    //   neutral (0) → pure geometric BRS decides
    const sb = this._strategy?.splitBias ?? 0;
    if (sb > 0) {
      if (this.direcao === 'vertical') {
        maxV *= sb;
      } else if (this.direcao === 'horizontal') {
        maxH *= sb;
      }
    }

    // ── Adaptive split (lightmap-inspired) ──────────────
    // Quando a peça preenche >60% de uma dimensão, favorece
    // o split que empilha na outra dimensão.
    //   Peça larga (fillW > adaptThreshold) → inflate maxV → hFirst
    //   Peça alta  (fillH > adaptThreshold) → inflate maxH → vFirst
    const adaptThreshold = this._strategy?.adaptiveSplit ?? 0;
    if (adaptThreshold > 0) {
      const fillW = pw / fr.w;
      const fillH = ph / fr.h;
      if (fillW > adaptThreshold && fillH < adaptThreshold) {
        maxV *= 2; // wide piece → prefer horizontal split (stack Y)
      } else if (fillH > adaptThreshold && fillW < adaptThreshold) {
        maxH *= 2; // tall piece → prefer vertical split (extend X)
      }
    }

    const chosen = maxV <= maxH ? vFirst : hFirst;

    // minW (opcional): descarta pedaços menores que a menor peça restante —
    // nenhuma peça futura os usaria. Só o beam passa (greedy mantém tudo).
    for (const r of chosen) {
      if (r.w > 0 && r.h > 0 && (!minW || (r.w >= minW && r.h >= minW))) this.freeRects.push(r);
    }

    // Merge/prune são O(fr² × placed) — no beam isso roda por CANDIDATO.
    // O beam faz merge/prune uma vez nos vencedores (top-K) por peça.
    if (!skipMaintain) {
      this._mergeFreeRects();
      this._prune();
    }
  }

  /**
   * Vertical-first split:
   *   RIGHT:  piece height × remainder width
   *   BOTTOM: full width  × remainder height
   */
  _genSplitV(fr, px, py, pw, ph) {
    const r = [];
    if (pw < fr.w) r.push({ x: px + pw, y: fr.y, w: fr.w - pw, h: ph });
    if (ph < fr.h) r.push({ x: fr.x, y: py + ph, w: fr.w, h: fr.h - ph });
    return r;
  }

  /**
   * Horizontal-first split:
   *   BOTTOM: full width  × remainder height
   *   RIGHT:  remainder width × full height
   */
  _genSplitH(fr, px, py, pw, ph) {
    const r = [];
    if (ph < fr.h) r.push({ x: fr.x, y: py + ph, w: fr.w, h: fr.h - ph });
    if (pw < fr.w) r.push({ x: px + pw, y: fr.y, w: fr.w - pw, h: fr.h });
    return r;
  }

  // ──────────────────────────────────────────────────────────
  //  Merge + Prune
  // ──────────────────────────────────────────────────────────

  /**
   * Merge adjacent free rectangles — standard + agressivo.
   *
   * Passo 1 (standard): mesma y/mesma altura (horizontal) ou
   * mesma x/mesma largura (vertical), bordas encostando.
   *
   * Passo 2 (agressivo): retângulos com sobreposição parcial
   * num eixo e adjacentes no outro → união (bbox) se a área
   * extra não contiver peças colocadas.
   *
   * Repete até não haver mais merges.
   */
  _mergeFreeRects() {
    let dirty = true;
    while (dirty) {
      dirty = false;
      const list = this.freeRects;
      for (let i = list.length - 1; i >= 0; i--) {
        for (let j = i - 1; j >= 0; j--) {
          const a = list[i];
          const b = list[j];

          // ── Standard: mesma fileira ──
          if (a.y === b.y && a.h === b.h) {
            if (a.x + a.w === b.x) {
              list[j] = { ...b, x: a.x, w: a.w + b.w };
              list.splice(i, 1); dirty = true; break;
            }
            if (b.x + b.w === a.x) {
              list[j] = { ...b, w: a.w + b.w };
              list.splice(i, 1); dirty = true; break;
            }
          }

          // ── Standard: mesma coluna ──
          if (a.x === b.x && a.w === b.w) {
            if (a.y + a.h === b.y) {
              list[j] = { ...b, y: a.y, h: a.h + b.h };
              list.splice(i, 1); dirty = true; break;
            }
            if (b.y + b.h === a.y) {
              list[j] = { ...b, h: a.h + b.h };
              list.splice(i, 1); dirty = true; break;
            }
          }

          // ── Agressivo: sobreposição parcial + adjacente ──
          // Horizontal overlap + vertical adjacency
          if (a.x < b.x + b.w && b.x < a.x + a.w) {
            const adjacent = (a.y + a.h === b.y) || (b.y + b.h === a.y);
            if (adjacent) {
              const ux = Math.min(a.x, b.x);
              const uy = Math.min(a.y, b.y);
              const uw = Math.max(a.x + a.w, b.x + b.w) - ux;
              const uh = Math.max(a.y + a.h, b.y + b.h) - uy;
              // NOVO: não mergear se união extrapola sheetRect original (polígono)
              if (this.sheetRects.length > 0 && !_rectContainedInAny(ux, uy, uw, uh, this.sheetRects)) {
                continue;
              }
              if (!_rectOverlapsAny(ux, uy, uw, uh, this.placed, this.margin)) {
                list[i] = { ...a, x: ux, y: uy, w: uw, h: uh };
                list.splice(j, 1); dirty = true; break;
              }
            }
          }

          // Vertical overlap + horizontal adjacency
          if (!dirty && a.y < b.y + b.h && b.y < a.y + a.h) {
            const adjacent = (a.x + a.w === b.x) || (b.x + b.w === a.x);
            if (adjacent) {
              const ux = Math.min(a.x, b.x);
              const uy = Math.min(a.y, b.y);
              const uw = Math.max(a.x + a.w, b.x + b.w) - ux;
              const uh = Math.max(a.y + a.h, b.y + b.h) - uy;
              // NOVO: não mergear se união extrapola sheetRect original (polígono)
              if (this.sheetRects.length > 0 && !_rectContainedInAny(ux, uy, uw, uh, this.sheetRects)) {
                continue;
              }
              if (!_rectOverlapsAny(ux, uy, uw, uh, this.placed, this.margin)) {
                list[i] = { ...a, x: ux, y: uy, w: uw, h: uh };
                list.splice(j, 1); dirty = true; break;
              }
            }
          }
        }
        if (dirty) break;
      }
    }
  }

  /**
   * Remove free rectangles fully contained within another.
   */
  _prune() {
    const list = this.freeRects;
    for (let i = list.length - 1; i >= 0; i--) {
      for (let j = list.length - 1; j >= 0; j--) {
        if (i !== j && _contains(list[j], list[i])) {
          list.splice(i, 1);
          break;
        }
      }
    }
  }

  // ──────────────────────────────────────────────────────────
  //  Pós-compactação (tightening)
  // ──────────────────────────────────────────────────────────

  /**
   * Compacta o layout movendo cada peça o máximo possível para a
   * origem (esquerda + baixo), reduzindo a Dimensão Distrib.
   *
   * Algoritmo: ordena peças por distância da origem, depois para
   * cada peça tenta deslocar X→0 e Y→0 em steps de 5mm, verificando
   * colisão com as demais. Approach incremental com refinamento:
   * tenta steps grandes (step=16) depois refina (step=5).
   *
   * @param {Array} placed - Array de peças colocadas { x, y, width, height }
   * @param {number} margin - Margem entre peças em mm
   */
}

/**
 * Compactação pós-posicionamento: move cada peça o máximo possível
 * em direção à origem (0,0) sem colidir com as demais.
 * Reduz a Dimensão da Distribuição (bbox) sem alterar a alocação.
 *
 * Usada tanto no greedy path quanto no Beam Search.
 *
 * @param {Array} placed - Array de peças { x, y, width, height, ... }
 * @param {number} margin - Margem entre peças em mm
 */
function _compactLayout(placed, margin) {
  if (placed.length < 2) return;
  const m = Math.max(0, margin || 0);

  // Ordena por distância da origem (mais próximo primeiro)
  const sorted = [...placed].sort((a, b) => (a.x + a.y) - (b.x + b.y));

  for (const piece of sorted) {
    // 1. Tentar mover para esquerda (diminuir X)
    // Step grosso primeiro, depois refina
    const coarse = [16, 8, 5, 1];
    let bestX = piece.x;
    for (const step of coarse) {
      for (let tx = bestX - step; tx >= 0 && tx < piece.x; tx -= step) {
        if (!_rectCollides(tx, piece.y, piece.width, piece.height, piece, placed, m)) {
          bestX = tx;
        } else break;
      }
    }
    piece.x = bestX;

    // 2. Tentar mover para baixo (diminuir Y)
    let bestY = piece.y;
    for (const step of coarse) {
      for (let ty = bestY - step; ty >= 0 && ty < piece.y; ty -= step) {
        if (!_rectCollides(piece.x, ty, piece.width, piece.height, piece, placed, m)) {
          bestY = ty;
        } else break;
      }
    }
    piece.y = bestY;
  }
}

/** Verifica se um retângulo colide com alguma peça (excluindo self) */
function _rectCollides(x, y, w, h, self, all, margin) {
  for (const other of all) {
    if (other === self) continue;
    if (x < other.x + other.width + margin &&
        x + w + margin > other.x &&
        y < other.y + other.height + margin &&
        y + h + margin > other.y) {
      return true;
    }
  }
  return false;
}

/** True if rect `a` fully contains rect `b` */
function _contains(a, b) {
  return a.x <= b.x &&
         a.y <= b.y &&
         a.x + a.w >= b.x + b.w &&
         a.y + a.h >= b.y + b.h;
}

/** True if rect (x,y,w,h) overlaps any placed piece (considering margin) */
function _rectOverlapsAny(x, y, w, h, placed, margin) {
  const m = Math.max(0, margin || 0);
  for (const p of placed) {
    if (x < p.x + p.width + m &&
        x + w + m > p.x &&
        y < p.y + p.height + m &&
        y + h + m > p.y) {
      return true;
    }
  }
  return false;
}

/** True if rect (x,y,w,h) is fully contained in ANY of the given rects */
function _rectContainedInAny(x, y, w, h, rects) {
  for (const r of rects) {
    if (x >= r.x && y >= r.y &&
        x + w <= r.x + r.w &&
        y + h <= r.y + r.h) {
      return true;
    }
  }
  return false;
}

/**
 * Calcula voidRects (áreas não-usáveis) dados freeRects e bounding box.
 * Algoritmo: começa com bounding box, subtrai cada free rect, gera N retângulos.
 */
function _calcVoidRects(freeRects, bbW, bbH) {
  if (freeRects.length <= 1) return [];
  let remaining = [{ x: 0, y: 0, w: bbW, h: bbH }];
  for (const fr of freeRects) {
    const next = [];
    for (const r of remaining) {
      // Subtrai fr de r: até 4 retângulos
      if (fr.x > r.x) next.push({ x: r.x, y: r.y, w: fr.x - r.x, h: r.h });
      if (fr.x + fr.w < r.x + r.w) next.push({ x: fr.x + fr.w, y: r.y, w: r.x + r.w - (fr.x + fr.w), h: r.h });
      if (fr.y > r.y) {
        const ol = Math.max(r.x, fr.x);
        const or = Math.min(r.x + r.w, fr.x + fr.w);
        if (ol < or) next.push({ x: ol, y: r.y, w: or - ol, h: fr.y - r.y });
      }
      if (fr.y + fr.h < r.y + r.h) {
        const ol = Math.max(r.x, fr.x);
        const or = Math.min(r.x + r.w, fr.x + fr.w);
        if (ol < or) next.push({ x: ol, y: fr.y + fr.h, w: or - ol, h: r.y + r.h - (fr.y + fr.h) });
      }
    }
    remaining = next.filter(rr => rr.w > 0 && rr.h > 0);
  }
  return remaining;
}

// ═══════════════════════════════════════════════════════════
//  Nest — high-level orchestrator
// ═══════════════════════════════════════════════════════════

/**
 * Run MaxRects nesting for a set of pieces across one or more sheets.
 *
 * Two calling conventions:
 *
 * 1. Multi-sheet (new):  nest(pieces, sheetsArray, opts)
 *    @param {Array}  sheetsArray - [{ width, height, count?, prioridade? }, ...]
 *      Sheets are processed by `prioridade` first (1-10, lower = earlier;
 *      missing = 5 = neutral), then by `sheetOrder` (default area-ascending =
 *      smallest first). Neutro total = área asc = comportamento histórico.
 *      `count` is the number of physical sheets of this size (0 = unlimited).
 *      Pieces allocated in earlier sheet groups are removed from later ones.
 *      Pieces incompatible with a group's espessura/material filter are DEFERRED
 *      (kept for later groups), never discarded.
 *
 * 2. Single-sheet (legacy):  nest(pieces, sheetW, sheetH, opts)
 *    Backward-compatible.
 *
 * @param {Array} pieces - [{ w, h, label?, quantity?, espessura_mm? }]
 * @param {number|Array} sheetW - Sheet width (mm) or array of sheet descriptors
 * @param {number|object} [sheetH] - Sheet height (mm) or options object (when sheetW is array)
 * @param {object} [opts]
 * @param {boolean} [opts.rotation=true]     - Allow 90° rotation
 * @param {string}  [opts.sheetOrder='asc-area'] - Area tie-break direction: 'asc-area' (smaller/cheaper first, default) | 'desc-area'. Only breaks prioridade ties.
 * @param {number}  [opts.margin=0]          - Gap between pieces in mm
 * @param {number}  [opts.lookAhead=1]       - Look-ahead depth (0 = greedy)
 * @param {number}  [opts.maxSheets=0]       - Max sheets in legacy mode (0 = unlimited). Ignored in multi-sheet mode.
 * @param {number}  [opts.borda_mm=0]        - Sheet border deducted from each edge (mm)
 * @param {number}  [opts.densidade=0]       - Material density g/cm³ (0 = skip). Steel ≈ 7.85
 * @param {number}  [opts.velocidadeCorte=0] - Cutting constant mm²/min (0 = skip). Formula: perim / (K / esp)
 * @param {number}  [opts.minDimensaoRetalho=0] - Min scrap dimension in mm (0 = skip retalhos). Retalho aproveitável se min(largura, altura) ≥ valor.
 * @param {string}  [opts.direcao='']        - Nesting sense: '' (auto), 'vertical' (prefer width), 'horizontal' (prefer height)
 * @param {number}  [opts.estrategia=-1]     - 0=Vertical (colunas), 1=Horizontal (fileiras), 2=Supreme (BRS+waste+adaptive), 3=Guilhotina (shelf+h*). Overrides direcao when set (0-3). -1=disabled.
 *
 * @returns {{ sheets: Array, stats: object, unplaced: number }}
 */
function nest(pieces, sheetW, sheetH, opts = {}) {
  // New: nest(pieces, [{ width, height, count? }], opts)
  if (Array.isArray(sheetW)) {
    return _run(pieces, sheetW, sheetH || {});
  }

  // Legacy: nest(pieces, width, height, opts)
  const result = _run(pieces, [{ width: sheetW, height: sheetH, count: opts.maxSheets || 0 }], opts);

  return result;
}

/**
 * Internal runner — shared by legacy and multi-sheet entry points.
 */
function _run(pieces, sheetDescriptors, opts) {
  const rotation = opts.rotation === 'fit-only' ? 'fit-only' : opts.rotation !== false;
  const margin = Math.max(0, opts.margin || 0);
  const bordaMm = Math.max(0, opts.borda_mm || 0);
  const densidade = parseFloat(opts.densidade) || 0;
  const velocidadeCorte = parseFloat(opts.velocidadeCorte) || 0;
  const minDimensaoRetalho = Math.max(0, parseInt(opts.minDimensaoRetalho, 10) || 0);
  const direcao = ['vertical', 'horizontal'].includes(opts.direcao) ? opts.direcao : '';
  const estrategia = [0, 1, 2, 3].includes(Number(opts.estrategia)) ? Number(opts.estrategia) : -1;

  // When estrategia is set (0-3), load its config and override direcao
  const strategyCfg = estrategia >= 0 ? _strategyConfig(estrategia) : null;

  // External override: opts.tiers substitui os tiers da estratégia
  // (usado pela disputa de agents para testar variações sem modificar o código)
  if (strategyCfg && opts.tiers) {
    strategyCfg.tiers = opts.tiers;
  }
  if (strategyCfg && opts.sortMode) {
    if (SORT_FNS[opts.sortMode]) {
      strategyCfg.sortComparator = SORT_FNS[opts.sortMode];
    }
  }
  if (strategyCfg && opts.splitBias !== undefined) {
    strategyCfg.splitBias = opts.splitBias;
  }
  if (strategyCfg && opts.lookAheadOverride !== undefined) {
    strategyCfg.lookAhead = opts.lookAheadOverride;
  }
  if (strategyCfg && opts.scoreLayoutWeights !== undefined) {
    strategyCfg.scoreLayoutWeights = opts.scoreLayoutWeights;
  }
  if (strategyCfg && opts.zoneThreshold !== undefined) {
    strategyCfg.zoneThreshold = opts.zoneThreshold;
  }
  if (strategyCfg && opts.zonePenalty !== undefined) {
    strategyCfg.zonePenalty = opts.zonePenalty;
  }
  if (strategyCfg && opts.zoneSpanWeight !== undefined) {
    strategyCfg.zoneSpanWeight = opts.zoneSpanWeight;
  }
  if (strategyCfg && opts.adaptiveSplit !== undefined) {
    strategyCfg.adaptiveSplit = opts.adaptiveSplit;
  }

  // rotationMode da estratégia: 'fit-only' → só rotaciona se original não couber
  const effectiveRotation = strategyCfg?.rotationMode && opts.rotation !== false
    ? strategyCfg.rotationMode
    : rotation;

  // Estrategia define lookAhead greedy (0) vs BRS (10); opts.lookAhead sobrepõe
  const lookAhead = opts.lookAhead !== undefined ? opts.lookAhead : (strategyCfg?.lookAhead ?? 1);

  const { sortByAreaDesc } = require('./sort');

  // Expand quantities, carrying extra fields
  const expanded = [];
  for (const p of pieces) {
    const w = Number(p.w);
    const h = Number(p.h);
    if (w <= 0 || h <= 0) continue;
    const qty = Math.max(1, Math.floor(Number(p.quantity)) || 1);
    for (let i = 0; i < qty; i++) {
      expanded.push({
        w, h,
        label: p.label || '',
        material: p.material || '',
        espessura_mm: p.espessura_mm || 0,
        origem_id: p.origem_id
      });
    }
  }

  // Sort: estrategia provides its own sort comparator;
  // fallback to direcao-based sorting for backward compat.
  let sorted;
  if (strategyCfg?.sortComparator) {
    sorted = [...expanded].sort(strategyCfg.sortComparator);
  } else if (direcao === 'vertical') {
    sorted = [...expanded].sort((a, b) => (b.w * b.h) - (a.w * a.h) || a.h - b.h);
  } else if (direcao === 'horizontal') {
    sorted = [...expanded].sort((a, b) => (b.w * b.h) - (a.w * a.h) || a.w - b.w);
  } else {
    sorted = sortByAreaDesc(expanded);
  }

  if (sorted.length === 0) {
    return {
      sheets: [],
      stats: { totalSheets: 0, totalPieces: 0, totalArea: 0, avgUtilization: 0 },
      unplaced: 0
    };
  }

  // ── Sort sheets by prioridade, then area — default ASCENDING (smallest/cheapest first) ──
  // prioridade: 1-10 escolhida pelo usuário (menor = consome antes), ausente = 5
  // (neutro → empate total = área asc = comportamento histórico). sheetOrder:
  // 'asc-area' (padrão) | 'desc-area' decide só o desempate por área.
  const sheetOrder = opts.sheetOrder === 'desc-area' ? -1 : 1;
  const sortedSheets = [...sheetDescriptors].sort((a, b) => {
    const pa = (a.prioridade ?? 5) - (b.prioridade ?? 5);
    if (pa !== 0) return pa;
    const aa = (a.boundingWidth || a.width) * (a.boundingHeight || a.height);
    const bb = (b.boundingWidth || b.width) * (b.boundingHeight || b.height);
    return (aa - bb) * sheetOrder;
  });

  const allSheets = [];
  let remaining = [...sorted];
  let totalUnplaced = 0;

  for (const grp of sortedSheets) {
    if (remaining.length === 0) break;

    // NOVO: sheet descriptor retangular vs polígono
    const sheetW = grp.boundingWidth || grp.width;
    const sheetH = grp.boundingHeight || grp.height;
    const maxSheets = grp.count || 0;

    const effW = sheetW - 2 * bordaMm;
    const effH = sheetH - 2 * bordaMm;
    if (effW <= 0 || effH <= 0) continue;

    const sheetArea = effW * effH;

    // ── Filtro opcional por espessura/material ─────────────
    // Peças incompatíveis com o grupo NÃO são descartadas: ficam em
    // `deferred` e voltam ao pool para grupos posteriores.
    // (Antes o filter permanente perdia peças de outros grupos — data loss.)
    // Quando chapa não tem espessura (grpEsp=0), infere da primeira peça disponível.
    let deferred = [];
    if (opts.filterEspessura && remaining.length > 0) {
      const grpEsp = parseFloat(String(grp.espessura_mm != null ? grp.espessura_mm : opts.sheetEspessura).replace(',', '.')) || 0;
      const effectiveEsp = (grpEsp > 0) ? grpEsp : (parseFloat(remaining[0].espessura_mm) || 0);
      if (effectiveEsp > 0) {
        const matchEsp = p => {
          const pe = parseFloat(p.espessura_mm) || 0;
          return pe > 0 && Math.abs(pe - effectiveEsp) < 0.01;
        };
        deferred = remaining.filter(p => !matchEsp(p));
        remaining = remaining.filter(matchEsp);
      }
    }
    if (opts.filterMaterial && remaining.length > 0) {
      const grpMat = grp.material || opts.sheetMaterial || '';
      if (grpMat) {
        const matchMat = p => p.material && p.material === grpMat;
        deferred = deferred.concat(remaining.filter(p => !matchMat(p)));
        remaining = remaining.filter(matchMat);
      }
    }
    if (remaining.length === 0) {
      // Nenhuma peça compatível com este grupo — devolve tudo ao pool
      remaining = deferred;
      continue;
    }
    const groupSheets = [];

    // NOVO: prepara freeRects/voidRects para polígono
    const grpFreeRects = grp.freeRects;
    const grpVoidRects = grp.voidRects || (grpFreeRects ? _calcVoidRects(grpFreeRects, effW, effH) : null);

    // ── Run MaxRects for this sheet group ──────────────────
    let _loopGuard = 0;

    // Separa peças que excedem a chapa — o algoritmo não as trata e pode entrar em loop infinito (Beam Search)
    // Peça REAL (sem margin): margin é só entre peças; peça↔borda da área útil é o border da chapa.
    // Considera rotação (se ativa): a peça cabe em qualquer orientação
    const tooLarge = remaining.filter(p => {
      const fitsNormal = p.w <= effW && p.h <= effH;
      const fitsRotated = rotation && p.h <= effW && p.w <= effH;
      return !fitsNormal && !fitsRotated;
    });
    if (tooLarge.length > 0) {
      const fitSet = new Set(tooLarge);
      remaining = remaining.filter(p => !fitSet.has(p));
      if (remaining.length === 0) {
        // Todas as peças são maiores que a chapa — pula grupo
        remaining.push(...tooLarge, ...deferred);
        continue;
      }
    }

    // maxSheets = limite superior de chapas deste grupo.
    // NÃO reutilizar/reciclar peças para "encher" maxSheets.
    // maxSheets diz "não use mais que N", não "use exatamente N".
    // Quando peças acabam (remaining.length===0), PARA — as chapas
    // restantes do pool simplesmente não são usadas.
    while (maxSheets === 0 || groupSheets.length < maxSheets) {
      if (++_loopGuard > 10000) throw new Error('Infinite loop detected in sheet generation');
      if (remaining.length === 0) break;

      // ── Guilhotina (3) — shelf NFDH + h* ─────────────────
      // Cortável por construção. Caminho próprio (nunca beam/greedy).
      if (estrategia === 3) {
        const shelfResult = _shelfNest(remaining, effW, effH, {
          margin,
          rotation,
          hStar: _computeHStar(remaining, effH)
        });

        if (shelfResult.placed.length === 0) break;

        const usedArea = shelfResult.placed.reduce((s, p) => s + p.area, 0);
        groupSheets.push({
          pieces: shelfResult.placed,
          usedArea,
          utilization: Math.round((usedArea / sheetArea) * 10000) / 100,
          sheetWidth: sheetW,
          sheetHeight: sheetH
        });

        remaining.length = 0;
        remaining.push(...shelfResult.stillRemaining);
        continue;
      }

      // ── Beam Search (quando beamWidth > 0) ────────────────
      const beamW = opts.beamWidth !== undefined && opts.beamWidth !== null
        ? opts.beamWidth
        : (strategyCfg?.beamWidth || 0);
      if (beamW > 0) {
        const beamOpts = {
          margin, rotation, direcao, estrategia,
          beamWidth: beamW,
          tiers: opts.tiers,
          sortMode: opts.sortMode,
          splitBias: opts.splitBias,
          lookAheadOverride: opts.lookAheadOverride,
          zonaPct: opts.zonaPct,
          scoreLayoutWeights: strategyCfg?.scoreLayoutWeights,
          zoneThreshold: strategyCfg?.zoneThreshold,
          zonePenalty: strategyCfg?.zonePenalty,
          zoneSpanWeight: strategyCfg?.zoneSpanWeight,
          adaptiveSplit: strategyCfg?.adaptiveSplit,
          // NOVO: polígono
          freeRects: grpFreeRects,
          voidRects: grpVoidRects
        };

        // ── Fase 2.1: variação de ordem por chapa (M5) ──────
        // O score do beam não decide QUANTAS peças entram na chapa —
        // decide o arranjo. Quem decide é a ORDEM das peças. Testa as
        // 3 ordens canônicas com K reduzido e usa a de menor leftover
        // (length, desempate por área total) para o nest definitivo.
        // Custo ~3×K_probe por chapa.
        let ordemFinal = 'area-desc';
        if (remaining.length > 1) {
          // Ordens colapsam quando a altura (ou largura) é uniforme:
          // width-desc ≡ area-desc ≡ height-desc (desempate por área).
          // Pular o probe evita 3× o mesmo trabalho (ex: proj 37 esp2.25,
          // 663 peças todas de altura 292).
          let hUniforme = true, wUniforme = true;
          const h0 = remaining[0].h, w0 = remaining[0].w;
          for (const p of remaining) {
            if (p.h !== h0) hUniforme = false;
            if (p.w !== w0) wUniforme = false;
            if (!hUniforme && !wUniforme) break;
          }
          if (!hUniforme && !wUniforme) {
            const PROBE_K = 10;
            let melhorLeftover = Infinity;
            let melhorArea = Infinity;
            for (const nome of Object.keys(SORT_FNS)) {
              const ordenada = [...remaining].sort(SORT_FNS[nome]);
              const probe = _beamNest(ordenada, effW, effH, { ...beamOpts, beamWidth: PROBE_K });
              const areaLeft = probe.stillRemaining.reduce((s, p) => s + p.w * p.h, 0);
              if (probe.stillRemaining.length < melhorLeftover ||
                  (probe.stillRemaining.length === melhorLeftover && areaLeft < melhorArea)) {
                melhorLeftover = probe.stillRemaining.length;
                melhorArea = areaLeft;
                ordemFinal = nome;
              }
            }
          }
        }

        const beamResult = _beamNest([...remaining].sort(SORT_FNS[ordemFinal]), effW, effH, beamOpts);

        if (beamResult.placed.length === 0) break;

        const usedArea = beamResult.placed.reduce((s, p) => s + p.area, 0);
        groupSheets.push({
          pieces: beamResult.placed,
          usedArea,
          utilization: Math.round((usedArea / sheetArea) * 10000) / 100,
          sheetWidth: sheetW,
          sheetHeight: sheetH
        });

        const stillRemaining = beamResult.stillRemaining;
        remaining.length = 0;
        remaining.push(...stillRemaining);
        continue;
      }

      const binOpts = {
        margin, direcao, estrategia,
        tiers: opts.tiers,
        sortMode: opts.sortMode,
        splitBias: opts.splitBias,
        lookAheadOverride: opts.lookAheadOverride,
        zonaPct: opts.zonaPct,
        scoreLayoutWeights: strategyCfg?.scoreLayoutWeights,
        zoneThreshold: strategyCfg?.zoneThreshold,
        zonePenalty: strategyCfg?.zonePenalty,
        zoneSpanWeight: strategyCfg?.zoneSpanWeight,
        adaptiveSplit: strategyCfg?.adaptiveSplit
      };
      // NOVO: polígono
      if (grpFreeRects) {
        binOpts.freeRects = grpFreeRects;
        binOpts.voidRects = grpVoidRects;
      }
      const bin = new MaxRectsBin(effW, effH, binOpts);
      const placed = [];
      const stillRemaining = [];

      for (let i = 0; i < remaining.length; i++) {
        const piece = remaining[i];
        const pos = bin.insert(piece.w, piece.h, {
          lookAhead,
          remaining: remaining.slice(i + 1),
          rotation: effectiveRotation
        });

        if (pos) {
          pos.label = piece.label;
          pos.material = piece.material || '';
          pos.espessura_mm = piece.espessura_mm || 0;
          pos.origem_id = piece.origem_id;
          pos.area = piece.w * piece.h;
          placed.push(pos);
        } else {
          stillRemaining.push(piece);
        }
      }

      // ── Gap-fill: tenta colocar peças restantes em espaços vazios ──
      // Após o loop principal, algumas peças podem não ter encaixado
      // por causa da ordenação (ex: peça grande bloqueou). Mas pode
      // haver free rects grandes o suficiente para as peças menores.
      // Ordena por área crescente (menores primeiro) e tenta colocar
      // em QUALQUER free rect disponível, sem look-ahead.
      if (stillRemaining.length > 0 && placed.length > 0) {
        const gapCandidates = [...stillRemaining].sort((a, b) => (a.w * a.h) - (b.w * b.h));
        const newStillRemaining = [];
        for (const piece of gapCandidates) {
          const pos = bin.insert(piece.w, piece.h, {
            lookAhead: 0,
            remaining: [],
            rotation: effectiveRotation
          });
          if (pos) {
            pos.label = piece.label;
            pos.material = piece.material || '';
            pos.espessura_mm = piece.espessura_mm || 0;
            pos.origem_id = piece.origem_id;
            pos.area = piece.w * piece.h;
            placed.push(pos);
          } else {
            newStillRemaining.push(piece);
          }
        }
        stillRemaining.length = 0;
        stillRemaining.push(...newStillRemaining);
      }

      if (placed.length === 0) break;

      // ── Pós-compactação: reduz Dimensão Distrib. ─────────
      // Move cada peça o máximo possível para a origem sem colidir,
      // eliminando gaps e tiras inúteis dentro do bbox.
      _compactLayout(placed, margin);

      const usedArea = placed.reduce((s, p) => s + p.area, 0);
      groupSheets.push({
        pieces: placed,
        usedArea,
        utilization: Math.round((usedArea / sheetArea) * 10000) / 100,
        sheetWidth: sheetW,
        sheetHeight: sheetH
      });

      remaining.length = 0;
      remaining.push(...stillRemaining);
    }

    // ════════════════════════════════════════════════════════
    //  Output model: collapsed + real qtd_copias
    //
    //  When repeticoes=1 identical layouts are DEDUPED into a
    //  single entry with `qtd_copias` reflecting total physical
    //  copies needed. When repeticoes=0 (default), each sheet
    //  is returned individually with qtd_copias=1.
    //
    //  `qtd_copias` means "this G-code program runs N times
    //  on N identical sheets." The caller is responsible for
    //  expanding downstream if needed.
    // ════════════════════════════════════════════════════════
    if (opts.repeticoes) {
      const fpMap = new Map();
      const deduped = [];
      for (const sheet of groupSheets) {
        const fp = sheet.pieces
          .slice()
          .sort((a, b) => a.x - b.x || a.y - b.y)
          .map(p => `${p.x},${p.y},${p.width},${p.height},${p.rotated?1:0},${p.label}`)
          .join('|');
        if (fpMap.has(fp)) {
          deduped[fpMap.get(fp)].qtd_copias++;
        } else {
          fpMap.set(fp, deduped.length);
          sheet.qtd_copias = 1;
          deduped.push(sheet);
        }
      }
      groupSheets.length = 0;
      groupSheets.push(...deduped);
    } else {
      for (const sheet of groupSheets) {
        sheet.qtd_copias = 1;
      }
    }

    // ── Pass through extra metadata from descriptor ─────────
    for (const s of groupSheets) {
      for (const key of Object.keys(grp)) {
        if (key !== 'width' && key !== 'height' && key !== 'count') {
          s[key] = grp[key];
        }
      }
    }

    // Reintegra peças que excediam esta chapa — podem caber em grupos com chapas maiores
    if (tooLarge.length > 0) {
      remaining.push(...tooLarge);
    }

    // Reintegra peças incompatíveis com este grupo (filtro espessura/material)
    // — poupadas, não descartadas; podem caber em grupos posteriores.
    if (deferred.length > 0) {
      remaining.push(...deferred);
    }

    allSheets.push(...groupSheets);
  }

  // ── Stats ────────────────────────────────────────────────
  totalUnplaced = remaining.length;
  const totalPiecesPlaced = sorted.length - totalUnplaced;
  const totalAreaSq = sorted.reduce((s, p) => s + p.w * p.h, 0);
  const totalEffSheetArea = allSheets.reduce((s, sh) => {
    return s + (sh.sheetWidth - 2 * bordaMm) * (sh.sheetHeight - 2 * bordaMm);
  }, 0);

  // ── Post-process: border offset, weight, time, retalhos ──
  let pesoTotal = 0;
  let tempoTotal = 0;

  for (const sheet of allSheets) {
    let sheetPeso = 0;
    let sheetTempo = 0;

    // Retalhos — computa em coordenadas efetivas (peças ainda SEM offset de borda)
    if (minDimensaoRetalho > 0) {
      const effWr = sheet.sheetWidth - 2 * bordaMm;
      const effHr = sheet.sheetHeight - 2 * bordaMm;
      sheet.retalhos = _calcScrap(sheet.pieces, effWr, effHr, minDimensaoRetalho, margin);
    }

    for (const p of sheet.pieces) {
      // Border offset
      if (bordaMm > 0) {
        p.x += bordaMm;
        p.y += bordaMm;
      }

      // Perimeter
      const perim = (p.width + p.height) * 2;
      p.perimetro_mm = perim;

      // Weight
      const esp = p.espessura_mm || 0;
      if (densidade > 0 && esp > 0) {
        const peso = Math.round(esp * p.width * p.height * densidade / 1000000 * 1000) / 1000;
        p.peso_kg = peso;
        sheetPeso += peso;
      }

      // Cutting time
      if (velocidadeCorte > 0 && esp > 0) {
        const vel = velocidadeCorte / esp;
        const tempo = Math.round(perim / vel * 100) / 100;
        p.tempo_corte_min = tempo;
        sheetTempo += tempo;
      }
    }

    if (densidade > 0) {
      sheet.peso_total_kg = Math.round(sheetPeso * 1000) / 1000;
      pesoTotal += sheetPeso;
    }
    if (velocidadeCorte > 0) {
      sheet.tempo_corte_min = Math.round(sheetTempo * 100) / 100;
      tempoTotal += sheetTempo;
    }

    // Retalhos acompanham o offset de borda aplicado nas peças
    if (bordaMm > 0 && sheet.retalhos) {
      for (const r of sheet.retalhos) { r.x += bordaMm; r.y += bordaMm; }
    }
  }

  // ── Build stats ─────────────────────────────────────────
  const stats = {
    totalSheets: allSheets.length,
    totalPieces: totalPiecesPlaced,
    totalArea: totalAreaSq,
    avgUtilization: totalEffSheetArea > 0
      ? Math.round((totalAreaSq / totalEffSheetArea) * 10000) / 100
      : 0
  };

  if (densidade > 0) {
    stats.peso_total_kg = Math.round(pesoTotal * 1000) / 1000;
  }
  if (velocidadeCorte > 0) {
    stats.tempo_corte_total_min = Math.round(tempoTotal * 100) / 100;
  }
  if (minDimensaoRetalho > 0) {
    stats.retalhosAproveitaveis = allSheets.reduce((s, sh) => s + (sh.retalhos || []).length, 0);
  }

  return { sheets: allSheets, stats, unplaced: totalUnplaced };
}

// ────────────────────────────────────────────────────────────
//  Encaixe com transbordo de margin na borda do bin
// ────────────────────────────────────────────────────────────

const EPS = 1e-6;

/**
 * Decide se a peça (w × h) cabe no free rect `fr`.
 *
 * Semântica alvo: margin = distância entre PEÇAS; peça↔borda da área útil
 * é responsabilidade do border do sheet. A peça REAL precisa caber no fr;
 * a faixa de margin (w+margin, h+margin) pode transbordar o fr SOMENTE
 * quando o fr encosta na borda do bin no eixo transbordado (buraco interno
 * entre peças JAMAIS aceita transbordo).
 *
 * @returns {null|{pw:number, ph:number}} box (peça + margin) CLAMPADO ao
 *   bin — `_bboxMaxX/Y`, splits e scores nunca passam da borda.
 */
function _cabeComMargem(fr, w, h, binW, binH, margin) {
  if (w > fr.w + EPS || h > fr.h + EPS) return null; // peça real não cabe no fr
  const boxX = fr.x + w + margin;
  const boxY = fr.y + h + margin;
  const dx = fr.x + fr.w >= binW - EPS ? 0 : Math.max(0, boxX - (fr.x + fr.w));
  const dy = fr.y + fr.h >= binH - EPS ? 0 : Math.max(0, boxY - (fr.y + fr.h));
  if (dx > EPS || dy > EPS) return null; // transbordou E não é borda do bin
  return {
    pw: Math.min(w + margin, binW - fr.x),
    ph: Math.min(h + margin, binH - fr.y)
  };
}

// ────────────────────────────────────────────────────────────
//  Shelf FFDH (Guilhotina) — cortável por construção
// ────────────────────────────────────────────────────────────

/**
 * Shelf FFDH (First Fit Decreasing Height) com h* — estratégia 3.
 *
 * Cortável por construção: cortes H entre fileiras (edge-to-edge da
 * chapa) + cortes V dentro de cada fileira (edge-to-edge da fileira,
 * que já é um retângulo independente após o corte H). A árvore de
 * cortes SEMPRE existe — não é armazenada (ordem de corte não importa).
 *
 * First-fit (não next-fit): cada peça preenche a PRIMEIRA fileira aberta
 * onde cabe (altura e sobra de X) antes de abrir fileira nova — sem isso,
 * peças largas (>metade da chapa) deixam ~40% da largura vazia por fileira
 * (proj 37: 1771×292, 1671×292 → densidade 88% → 77%). Fileiras abertas
 * só crescem em Y (base = fim da última) — cortes H seguem edge-to-edge.
 *
 * Peças lane (adotam h*) são reorientadas para h* no Y — MUTA o objeto
 * de `sortedPieces`: o h* é estável entre folhas e o stillRemaining
 * segue orientado para a próxima folha. Peça já deitada (h === hStar)
 * ou quadrada (w === h === hStar) não muda. Peças sem h* mantêm a
 * orientação natural e só rotacionam se necessário para caber.
 *
 * @returns {{ placed: Array, stillRemaining: Array }} — placed no mesmo
 *   formato do beam: { x, y, width, height, rotated, label, material,
 *   espessura_mm, origem_id, area } em coordenadas efetivas (sem borda).
 */
function _shelfNest(sortedPieces, sheetW, sheetH, opts) {
  const margin = Math.max(0, opts.margin || 0);
  const rotation = opts.rotation === 'fit-only' ? 'fit-only' : opts.rotation !== false;
  const hStar = opts.hStar || null;

  const pieces = [...sortedPieces];
  if (hStar) {
    for (const p of pieces) {
      if (p.w === hStar && p.h !== hStar) {
        const tmp = p.w; p.w = p.h; p.h = tmp;
      }
    }
  }
  // FFDH clássico: altura desc (desempate por largura desc)
  pieces.sort((a, b) => b.h - a.h || b.w - a.w);

  const placed = [];
  const stillRemaining = [];
  const shelves = []; // { y, h, x } — fileiras abertas (first-fit)

  const pushPiece = (piece, x, y, rotated) => {
    placed.push({
      x, y,
      width: rotated ? piece.h : piece.w,
      height: rotated ? piece.w : piece.h,
      rotated,
      label: piece.label || '',
      material: piece.material || '',
      espessura_mm: piece.espessura_mm || 0,
      origem_id: piece.origem_id,
      area: piece.w * piece.h
    });
  };

  const abreFileira = (h) => {
    const y = shelves.length === 0 ? 0 : shelves[shelves.length - 1].y + shelves[shelves.length - 1].h;
    // Última fileira: a peça REAL pode encostar no fundo — só a faixa de
    // margin transborda (y + h - margin = Y da peça real).
    if (y + h - margin > sheetH + 1e-9) return -1;
    shelves.push({ y, h, x: 0 });
    return shelves.length - 1;
  };

  for (const piece of pieces) {
    const lane = hStar && piece.h === hStar;
    const pw = piece.w + margin, ph = piece.h + margin;
    const rw = piece.h + margin, rh = piece.w + margin;

    // First-fit: primeira fileira aberta onde a PEÇA REAL cabe (largura
    // real ≤ sheetW; a faixa de margin pode transbordar a borda direita
    // em até margin — pw = piece.w + margin garante o limite).
    let idx = -1;
    for (let i = 0; i < shelves.length; i++) {
      if (ph <= shelves[i].h + 1e-9 && shelves[i].x + piece.w <= sheetW + 1e-9) { idx = i; break; }
    }
    if (idx === -1) idx = abreFileira(ph);
    if (idx >= 0) {
      pushPiece(piece, shelves[idx].x, shelves[idx].y, false);
      shelves[idx].x += pw;
      continue;
    }
    // Só cabe rotacionada — peças lane não precisam (quebraria a fileira uniforme)
    if (rotation && !lane) {
      let ridx = -1;
      for (let i = 0; i < shelves.length; i++) {
        if (rh <= shelves[i].h + 1e-9 && shelves[i].x + piece.h <= sheetW + 1e-9) { ridx = i; break; }
      }
      if (ridx === -1) ridx = abreFileira(rh);
      if (ridx >= 0) {
        pushPiece(piece, shelves[ridx].x, shelves[ridx].y, true);
        shelves[ridx].x += rw;
        continue;
      }
    }
    stillRemaining.push(piece);
  }

  return { placed, stillRemaining };
}

// ────────────────────────────────────────────────────────────
//  Scrap (waste) calculation
// ────────────────────────────────────────────────────────────

/**
 * Scan placed pieces and find rectangular gaps (scrap / waste).
 *
 * Divides the sheet into horizontal strips at each piece's top and bottom
 * edges (plus sheet bounds 0..sheetH), then finds empty runs within each strip.
 *
 * A gap is reported as retalho (reusable scrap) only when BOTH dimensions
 * minus the cutting margin reach the minimum useful dimension:
 *   min(gapW, stripH) - margin >= minDim
 * Axis does not matter. Everything below the threshold is loss (perda).
 */
function _calcScrap(pieces, sheetW, sheetH, minDim, margin) {
  if (!pieces || pieces.length === 0) return [];

  const occupied = pieces.map(p => ({ x: p.x, y: p.y, w: p.width, h: p.height }));

  const ySet = new Set();
  for (const o of occupied) { ySet.add(o.y); ySet.add(o.y + o.h); }
  ySet.add(0);      // faixa inicial — espaço livre abaixo da 1ª peça
  ySet.add(sheetH); // faixa final — espaço livre acima da última peça
  const yPoints = [...ySet].sort((a, b) => a - b);

  // Gaps por faixa horizontal (sem filtro de minDim — aplicado após merge)
  const strips = [];
  for (let yi = 0; yi < yPoints.length - 1; yi++) {
    const y0 = yPoints[yi];
    const y1 = yPoints[yi + 1];
    const stripH = y1 - y0;
    if (stripH < 1) continue;

    // Get occupiers that intersect this strip
    const occ = occupied
      .filter(o => o.y < y1 && o.y + o.h > y0)
      .sort((a, b) => a.x - b.x);

    const gaps = [];
    let cursorX = 0;
    for (const o of occ) {
      if (o.x > cursorX + 1) gaps.push({ x0: cursorX, x1: o.x });
      if (o.x + o.w > cursorX) cursorX = o.x + o.w;
    }
    // Gap at right edge
    if (sheetW > cursorX + 1) gaps.push({ x0: cursorX, x1: sheetW });

    strips.push({ y0, y1, gaps });
  }

  // Merge vertical: gaps com range X COBERTO por faixas contíguas formam
  // um retalho único. Antes, a sobra contígua à direita de colunas de
  // peças (ex: 480×1970) era fragmentada pelas faixas de 10mm entre
  // linhas (gap de largura total) e pelas linhas parciais — a sobra
  // aproveitável sumia do relatório.
  const ativos = []; // { x0, x1, y0, y1 }
  for (const s of strips) {
    for (const g of s.gaps) {
      // 1) Estende TODOS os ativos contíguos cobertos pelo gap (find com 1
      // resultado roubava a extensão: o gap de 10mm entre colunas crescia
      // e impedia o gap à direita de atravessar as faixas entre linhas).
      // Duas situações:
      //  - mesma largura do gap: atravessa sempre (sobra contígua).
      //  - gap mais largo (ex: faixa de margem entre peças empilhadas, de
      //    largura total) só atravessa se a faixa NÃO é o fundo da chapa
      //    (y1 < sheetH = há peças abaixo — margem/entre linhas). O fundo
      //    vira retalho próprio — estender por ele vazava o ativo estreito
      //    para baixo e criava retalhos sobrepostos (folha 52: faixa direita
      //    2994×1506 + faixa inferior 5996×762 se cruzando no canto).
      for (const a of ativos) {
        if (a.y1 !== s.y0) continue;
        if (g.x0 === a.x0 && g.x1 === a.x1) a.y1 = s.y1;
        else if (g.x0 <= a.x0 && g.x1 >= a.x1 && s.y1 < sheetH) a.y1 = s.y1;
      }
      // 2) Também cria/estende um ativo com o range EXATO do gap — sem isso,
      // a sobra de largura total abaixo de um bloco (ex: 1190×790) era
      // consumida estendendo os gaps estreitos entre colunas e sumia.
      const exato = ativos.find(a => a.x0 === g.x0 && a.x1 === g.x1 && a.y1 === s.y0);
      if (exato) exato.y1 = s.y1;
      else ativos.push({ x0: g.x0, x1: g.x1, y0: s.y0, y1: s.y1 });
    }
  }

  const retalhos = [];
  for (const a of ativos) {
    const gapW = a.x1 - a.x0;
    const stripH = a.y1 - a.y0;
    const utilW = gapW - margin;
    const utilH = stripH - margin;
    if (utilW >= minDim && utilH >= minDim) {
      retalhos.push({
        x: Math.round(a.x0 * 10) / 10,
        y: Math.round(a.y0 * 10) / 10,
        width: Math.round(gapW * 10) / 10,
        height: Math.round(stripH * 10) / 10,
        area: Math.round(gapW * stripH * 100) / 100
      });
    }
  }

  // Merge adjacent in same row
  if (retalhos.length > 1) {
    retalhos.sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 0; i < retalhos.length - 1; i++) {
      const r1 = retalhos[i];
      const r2 = retalhos[i + 1];
      if (r1.y === r2.y && r1.height === r2.height && r1.x + r1.width === r2.x) {
        r1.width += r2.width;
        r1.area += r2.area;
        retalhos.splice(i + 1, 1);
        i--;
      }
    }
  }

  // Remove sobreposição por RECORTE: a interseção pertence ao retalho já
  // mantido (o maior); o sobreposto é recortado em partes disjuntas,
  // reavaliadas contra o mínimo. Antes, o retalho menor era descartado
  // INTEIRO — a parte única (não sobreposta) virava perda indevida (ex:
  // folha 52: faixa direita 2994×744 era descartada e contada como perda).
  if (retalhos.length > 1) {
    retalhos.sort((a, b) => b.area - a.area);
    const mantidos = [];
    for (const r of retalhos) {
      let pedacos = [{ x: r.x, y: r.y, w: r.width, h: r.height }];
      for (const m of mantidos) {
        const prox = [];
        for (const p of pedacos) {
          if (!(p.x < m.x + m.width && p.x + p.w > m.x &&
                p.y < m.y + m.height && p.y + p.h > m.y)) {
            prox.push(p);
            continue;
          }
          // acima de m
          if (m.y > p.y && m.y - p.y >= minDim) prox.push({ x: p.x, y: p.y, w: p.w, h: m.y - p.y });
          // abaixo de m
          const abaixoH = p.y + p.h - (m.y + m.height);
          if (abaixoH >= minDim) prox.push({ x: p.x, y: m.y + m.height, w: p.w, h: abaixoH });
          // faixa vertical à esquerda de m (só na altura da interseção)
          const yCruz = Math.min(p.y + p.h, m.y + m.height) - Math.max(p.y, m.y);
          if (m.x > p.x && m.x - p.x >= minDim && yCruz >= minDim) {
            prox.push({ x: p.x, y: Math.max(p.y, m.y), w: m.x - p.x, h: yCruz });
          }
          // faixa vertical à direita de m
          if (p.x + p.w > m.x + m.width && (p.x + p.w) - (m.x + m.width) >= minDim && yCruz >= minDim) {
            prox.push({ x: m.x + m.width, y: Math.max(p.y, m.y), w: p.x + p.w - (m.x + m.width), h: yCruz });
          }
        }
        pedacos = prox;
      }
      for (const p of pedacos) {
        if (p.w >= minDim && p.h >= minDim) {
          mantidos.push({ x: p.x, y: p.y, width: p.w, height: p.h, area: p.w * p.h });
        }
      }
    }
    retalhos.length = 0;
    retalhos.push(...mantidos);
  }

  return retalhos;
}

// ═══════════════════════════════════════════════════════════════
//  Beam Search + Retalho-aware Scoring
// ═══════════════════════════════════════════════════════════════

/**
 * Score um layout parcial medindo a QUALIDADE DOS RETALHOS para
 * as peças restantes.
 *
 * Para cada free rect:
 *   1. Fit ratio: a maior peça restante que cabe ocupa % da área?
 *   2. Aspect fit: retalho estreito prefere peças estreitas
 *   3. BRS: maior freeRect contíguo
 *   4. Bbox compactness: densidade do bbox
 *
 * Retorna score normalizado (0..1).
 *
 * NOTA (M7): o score é calculado ANTES do _compactLayout — o sheet relatado
 * é pós-compactação, o score foi pré. Impacto no nº de chapas é pequeno;
 * mantido assim para não custar O(placed) extra por candidato no beam.
 */
function _scoreLayout(bin, remaining, rotation) {
  const fr = bin.freeRects;
  if (fr.length === 0) return 0;

  // Look-ahead limitado: varrer TODAS as peças restantes é O(n) por candidato
  // → O(n²) no beam com muitas peças (ex: 1000 peças ≈ 77s). As peças chegam
  // ordenadas (maiores/mais restritivas primeiro); as M maiores + a menor
  // cobrem o essencial do look-ahead sem o custo quadrático.
  const MAX_LOOKAHEAD = 20;
  let lookahead = remaining;
  if (remaining.length > MAX_LOOKAHEAD) {
    lookahead = remaining.slice(0, MAX_LOOKAHEAD - 1);
    lookahead.push(remaining[remaining.length - 1]);
  }
  // Dedup por dimensão: peças idênticas produzem o mesmo fit (max sobre
  // valores iguais = mesmo valor) — evita avaliar 20 peças repetidas.
  const seen = new Set();
  const uniq = [];
  for (const p of lookahead) {
    const key = Math.min(p.w, p.h) + 'x' + Math.max(p.w, p.h);
    if (!seen.has(key)) { seen.add(key); uniq.push(p); }
  }
  lookahead = uniq;

  // Bbox compactness — campos incrementais mantidos pelo insert/clone (loop O(placed) era redundante)
  const bboxW = Math.max(1, bin._bboxMaxX - bin._bboxMinX);
  const bboxH = Math.max(1, bin._bboxMaxY - bin._bboxMinY);
  const bboxArea = bboxW * bboxH;
  const placedArea = bin._placedArea;
  const compactness = bboxArea > 0 ? placedArea / bboxArea : 0;

  // Maior free rect (BRS)
  const largestFree = fr.reduce((max, r) => Math.max(max, r.w * r.h), 1);

  // Pontua cada free rect pela compatibilidade com peças restantes
  let fitScore = 0;
  const margin = bin.margin || 0;
  // Menor peça do look-ahead: free rect que não a comporta tem bestFit=0
  // garantido — skip do loop O(lookahead). (Sem margin: a faixa de margin
  // pode transbordar na borda do bin — fr real de dimensão minW ainda
  // acomoda a menor peça.)
  let minW = 0;
  for (const p of lookahead) {
    const d = Math.min(p.w, p.h);
    if (minW === 0 || d < minW) minW = d;
  }

  for (const rect of fr) {
    if (lookahead.length === 0) break;
    if (rect.w < minW || rect.h < minW) continue;

    // Encontra a peça restante que MELHOR se encaixa neste retalho
    let bestFit = 0;
    const rectAsp = Math.min(rect.w, rect.h) / Math.max(rect.w, rect.h);
    const rectArea = rect.w * rect.h;
    for (const p of lookahead) {
      const rw = p.w + margin;
      const rh = p.h + margin;
      // A/B (rotação) têm o MESMO score — só muda o teste de caber.
      // Mesmo critério do insert: peça real no retalho + transbordo de
      // margin permitido só na borda do bin (edge-fit não é subestimado).
      if (_cabeComMargem(rect, p.w, p.h, bin.binW, bin.binH, margin) ||
          (rotation && _cabeComMargem(rect, p.h, p.w, bin.binW, bin.binH, margin))) {
        // Fit ratio: quanto do retalho a peça preenche
        const areaFit = (rw * rh) / rectArea;
        // Aspect fit: quão compatível é o formato
        const pieceAsp = Math.min(rw, rh) / Math.max(rw, rh);
        const aspMatch = 1 - Math.abs(rectAsp - pieceAsp);
        // Score combinado: 70% area fit, 30% aspect match
        const score = areaFit * 0.7 + aspMatch * 0.3;
        if (score > bestFit) bestFit = score;
      }
    }
    fitScore += bestFit;
  }

  // Normaliza fitScore pelo número de free rects
  const avgFit = fr.length > 0 ? fitScore / fr.length : 0;

  // ── Zona (zonaPct > 0) ───────────────────────────────────
  // Fator de penalidade da linha virtual, calculado no _beamInsert quando
  // a peça ultrapassa a linha com peças cabíveis restantes e Y livre na
  // coluna. 0 = desligado — sem zona o beam otimiza compactness.
  const zonaPct = bin._strategy?.zonaPct ?? 0; // 0 = desligado

  // Skip quando zonaPct <= 0 (desligado)
  if (zonaPct > 0) {
    // Fator da linha virtual (0.3..1): 1 = sem punição (dentro da coluna,
    // coluna cheia, ou sem peça restante que caiba); <1 = ultrapassou.
    let zoneFactor = bin._zonaFactor ?? 1;

    // Score final: combina compactness, fit, BRS e zone factor
    const brsNorm = Math.min(1, largestFree / (bin.binW * bin.binH));
    const slw = bin._strategy?.scoreLayoutWeights || { compactness: 0.25, avgFit: 0.35, brsNorm: 0.15 };
    const rawScore = compactness * slw.compactness + avgFit * slw.avgFit + brsNorm * slw.brsNorm;
    return rawScore * zoneFactor;
  }

  // Sem zonas (zonaPct <= 0): score puro
  const brsNorm = Math.min(1, largestFree / (bin.binW * bin.binH));
  const slw = bin._strategy?.scoreLayoutWeights || { compactness: 0.25, avgFit: 0.35, brsNorm: 0.15 };
  return compactness * slw.compactness + avgFit * slw.avgFit + brsNorm * slw.brsNorm;
}

function _fitsWithinZone(bin, piece, zoneX, rotation) {
  const mw = piece.w + bin.margin;
  const mh = piece.h + bin.margin;
  for (const fr of bin.freeRects) {
    if (mw <= fr.w && mh <= fr.h && fr.x + mw <= zoneX) return true;
    if (rotation && mw !== mh && mh <= fr.w && mw <= fr.h && fr.x + mh <= zoneX) return true;
  }
  return false;
}

/**
 * Beam Search: para cada peça, testa todos (freeRect × orientação)
 * em TODOS os K caminhos simultâneos. Mantém os K melhores.
 *
 * @param {Array} beam - [{ bin, score }]
 * @param {object} piece - { w, h, label, material, espessura_mm }
 * @param {Array} remaining - Peças restantes (para look-ahead no scoring)
 * @param {number} K - Beam width
 * @param {boolean} rotation - Permitir rotação
 * @returns {Array} newBeam - [{ bin, score }] top-K
 */
function _beamInsert(beam, piece, remaining, K, rotation) {
  const candidates = [];

  // Menor peça restante: free rect menor que ela (nas duas dimensões)
  // nunca acomoda peça futura — descarta no split/clip para manter fr baixo.
  // (Sem +margin: faixa de margin pode transbordar na borda do bin — fr de
  // largura real minW ainda acomoda a menor peça colada na borda.)
  let minW = 0;
  for (const p of remaining) {
    const d = Math.min(p.w, p.h);
    if (minW === 0 || d < minW) minW = d;
  }

  for (const entry of beam) {
    const bin = entry.bin;
    const hStarBin = bin._hStar;
    const optionsFor = (fr) => {
      const opts = [];
      const cab = (ww, hh) => _cabeComMargem(fr, ww, hh, bin.binW, bin.binH, bin.margin);
      const a = cab(piece.w, piece.h);
      if (a) opts.push({ px: fr.x, py: fr.y, pw: a.pw, ph: a.ph, rotated: false });
      // Peça quadrada: orientação B é idêntica à A, skip (2x cands).
      if (rotation && piece.w !== piece.h) {
        const b = cab(piece.h, piece.w);
        if (b) opts.push({ px: fr.x, py: fr.y, pw: b.pw, ph: b.ph, rotated: true });
      }
      return opts;
    };

    // Se há encaixe real na coluna atual, remove candidatos que abririam X.
    // Isto também cobre a última peça: `remaining` vazio não desliga a regra.
    const zoneX = bin._zonaX;
    const zoneActive = bin.estrategia === 2 && bin._strategy?.zonaPct > 0 &&
      zoneX !== null && zoneX !== undefined;
    const fitsCurrentColumn = zoneActive && bin.freeRects.some(fr =>
      optionsFor(fr).some(opt => opt.px + opt.pw <= zoneX)
    );

    // Enumera todos (freeRect × orientação)
    for (let i = 0; i < bin.freeRects.length; i++) {
      const fr = bin.freeRects[i];
      let opts = optionsFor(fr);

      // Y-first tem precedência sobre h*: primeiro preserva a coluna atual;
      // depois aplica preferência de orientação entre os candidatos válidos.
      if (fitsCurrentColumn) {
        opts = opts.filter(opt => opt.px + opt.pw <= zoneX);
      }
      if (hStarBin && opts.length > 1 && (piece.w === hStarBin || piece.h === hStarBin)) {
        const lane = opts.filter(o => (o.rotated ? piece.w : piece.h) === hStarBin);
        if (lane.length > 0) opts = lane;
      }

      for (const opt of opts) {
        const clone = bin.clone();
        // Place piece at candidate position
        const placedRect = {
          x: opt.px, y: opt.py,
          width: opt.rotated ? piece.h : piece.w,
          height: opt.rotated ? piece.w : piece.h,
          rotated: opt.rotated,
          label: piece.label || '',
          material: piece.material || '',
          espessura_mm: piece.espessura_mm || 0,
          origem_id: piece.origem_id,
          area: piece.w * piece.h
        };
        clone.placed.push(placedRect);
        clone._placedArea += placedRect.width * placedRect.height;
        clone._splitRect(i, opt.px, opt.py, opt.pw, opt.ph, true, minW);

        // ── Clip free rects that overlap the newly placed piece ──
        // (mesmo clip do insert() — Beam Search pulava esta etapa)
        const cx = opt.px, cy = opt.py, cw = opt.pw, ch = opt.ph;
        for (let fi = clone.freeRects.length - 1; fi >= 0; fi--) {
          const fr = clone.freeRects[fi];
          if (fr.x >= cx + cw || fr.x + fr.w <= cx ||
              fr.y >= cy + ch || fr.y + fr.h <= cy) continue;
          const clipped = [];
          if (fr.x < cx) clipped.push({ x: fr.x, y: fr.y, w: cx - fr.x, h: fr.h });
          if (fr.x + fr.w > cx + cw) clipped.push({ x: cx + cw, y: fr.y, w: fr.x + fr.w - (cx + cw), h: fr.h });
          if (fr.y < cy) {
            const nx = Math.max(fr.x, cx);
            const nw = Math.min(fr.x + fr.w, cx + cw) - nx;
            if (nw > 0) clipped.push({ x: nx, y: fr.y, w: nw, h: cy - fr.y });
          }
          if (fr.y + fr.h > cy + ch) {
            const nx = Math.max(fr.x, cx);
            const nw = Math.min(fr.x + fr.w, cx + cw) - nx;
            if (nw > 0) clipped.push({ x: nx, y: cy + ch, w: nw, h: fr.y + fr.h - (cy + ch) });
          }
          clone.freeRects.splice(fi, 1);
          for (const c of clipped) {
            if (c.w > 0 && c.h > 0 && c.w >= minW && c.h >= minW) clone.freeRects.push(c);
          }
        }

        clone._lastPx = opt.px;
        clone._lastPy = opt.py;
        if (opt.px < clone._bboxMinX) clone._bboxMinX = opt.px;
        if (opt.py < clone._bboxMinY) clone._bboxMinY = opt.py;
        const br = opt.px + opt.pw;
        const bb = opt.py + opt.ph;
        if (br > clone._bboxMaxX) clone._bboxMaxX = br;
        if (bb > clone._bboxMaxY) clone._bboxMaxY = bb;

        // ── Zona (linha virtual) — zonaPct>0 ──────────────────────────
        // A primeira peça de cada coluna define a linha virtual na borda
        // direita. Enquanto existe peça restante que caiba na largura da
        // coluna, peças que ULTRAPASSAM a linha são penalizadas
        // (proporcional ao Y livre da coluna e ao quanto ultrapassa).
        // Coluna cheia em Y ou sem peça restante que caiba → linha some,
        // X liberado (fator 1).
        const zonaPct = clone._strategy?.zonaPct ?? 0;
        clone._zonaFactor = 1;
        if (zonaPct > 0) {
          const zX = clone._zonaX;
          if (zX === null || zX === undefined) {
            clone._zonaX = br;          // primeira peça cria a linha
            clone._zonaColMaxY = bb;
          } else if (br <= zX) {
            // dentro da coluna atual — empilha em Y
            if (bb > clone._zonaColMaxY) clone._zonaColMaxY = bb;
          } else {
            // A peça atual já foi tratada pelo filtro Y-first. Aqui só
            // importa se alguma peça futura cabe de fato na coluna, com
            // margem e rotação respeitadas.
            const cabeAlguma = remaining.some(p =>
              _fitsWithinZone(clone, p, zX, rotation)
            );
            if (cabeAlguma) {
              const yFree = Math.max(0, Math.min(1, (clone.binH - clone._zonaColMaxY) / clone.binH));
              const ultrapRatio = Math.min(1, (br - zX) / Math.max(1, zX));
              // Penalidade reforçada: cruzar a linha da coluna com Y livre
              // empilha em Y em vez de espalhar no X (default era 0.35/0.65/0.3).
              const penaBase = 0.6 + 0.8 * ultrapRatio;
              clone._zonaFactor = Math.max(0.1, 1 - yFree * penaBase);
            }
            // a peça inicia nova coluna → a linha avança
            clone._zonaX = br;
            clone._zonaColMaxY = bb;
          }
        }

        const score = _scoreLayout(clone, remaining, rotation);
        candidates.push({ bin: clone, score });
      }
    }
  }

  // Ordena decrescente e mantém top-K
  candidates.sort((a, b) => b.score - a.score);
  const top = candidates.slice(0, K);
  // Merge/prune uma vez nos vencedores (freeRects do candidato ficaram
  // fragmentados pelo split sem maintain — limpa antes do próximo passo).
  // Merge é O(fr² × placed): vale quando fr é pequeno (retalhos grandes
  // fundíveis); fr alto = fragmentos irregulares, quase nenhum merge
  // sobrevive ao overlap check → só prune (O(fr²), sem o termo placed).
  for (const e of top) {
    if (e.bin.freeRects.length <= 20) e.bin._mergeFreeRects();
    e.bin._prune();
  }
  return top;
}

/**
 * Altura de fileira ótima (h*) do pool: a dimensão que a maioria das peças
 * adota como um de seus lados. Quando quase todo o pool compartilha uma
 * dimensão, colocá-la no Y produz fileiras uniformes e sobra contígua (vs
 * tiras fragmentadas quando a mesma peça aparece ora em pé, ora deitada).
 * Pool heterogêneo (sem dimensão dominante) ou resto com poucas peças →
 * null (orientação livre, sem regressão).
 */
function _computeHStar(pieces, sheetH) {
  if (pieces.length < 3) return null;
  const count = new Map();
  for (const p of pieces) {
    if (p.w === p.h) continue; // quadrada — orientação irrelevante
    count.set(p.w, (count.get(p.w) || 0) + 1);
    count.set(p.h, (count.get(p.h) || 0) + 1);
  }
  let hStar = null, best = 0;
  for (const [d, c] of count) {
    // Só dimensões que cabem como altura de fileira no Y da chapa
    // (peça real encosta no fundo; margin transborda a borda).
    if (d > sheetH) continue;
    // Desempate: empate fica com a MAIOR dimensão — preenche o Y da
    // chapa (largura) e empilha mais peças no X. Antes pegava a 1ª
    // (menor quando w<h) e forçava rotação pior: 1150x1400×5 em chapa
    // 1500x6000 virava 4 por chapa (R1400x1150) em vez de 5.
    if (c > best || (c === best && hStar !== null && d > hStar)) { best = c; hStar = d; }
  }
  if (!hStar || best < 3 || best / pieces.length < 0.9) return null;
  return hStar;
}

/**
 * Executa Beam Search para um grupo de peças em uma chapa.
 * Retorna { placed, stillRemaining }.
 */
function _beamNest(sortedPieces, sheetW, sheetH, opts) {
  const rotation = opts.rotation === 'fit-only' ? 'fit-only' : opts.rotation !== false;
  const K = opts.beamWidth !== undefined && opts.beamWidth !== null ? opts.beamWidth : 20;
  const margin = Math.max(0, opts.margin || 0);
  const direcao = opts.direcao || '';
  const estrategia = opts.estrategia != null ? opts.estrategia : -1;

  // h* do pool desta folha — recalculado a cada folha (o pool esvazia)
  const hStar = _computeHStar(sortedPieces, sheetH);

  // Inicializa beam com 1 bin vazio
  const initialBin = new MaxRectsBin(sheetW, sheetH, {
    margin, direcao, estrategia,
    tiers: opts.tiers,
    sortMode: opts.sortMode,
    splitBias: opts.splitBias,
    lookAheadOverride: opts.lookAheadOverride,
    zonaPct: opts.zonaPct,
    scoreLayoutWeights: opts.scoreLayoutWeights,
    zoneThreshold: opts.zoneThreshold,
    zonePenalty: opts.zonePenalty,
    zoneSpanWeight: opts.zoneSpanWeight,
    adaptiveSplit: opts.adaptiveSplit,
    hStar,
    freeRects: opts.freeRects,
    voidRects: opts.voidRects
  });

  let beam = [{ bin: initialBin, score: 0 }];
  const stillRemaining = [];

  for (let pi = 0; pi < sortedPieces.length; pi++) {
    const piece = sortedPieces[pi];
    const remaining = sortedPieces.slice(pi + 1);

    // Guard: peça maior que a chapa em qualquer orientação → não tenta posicionar
    // (peça REAL: margin é entre peças; na borda só vale o border do sheet)
    const fitsSheet = (piece.w <= sheetW && piece.h <= sheetH) ||
                      (rotation && piece.h <= sheetW && piece.w <= sheetH);
    if (!fitsSheet) {
      stillRemaining.push(piece);
      continue;
    }

    const newBeam = _beamInsert(beam, piece, remaining, K, rotation);

    if (newBeam.length === 0) {
      // Peça não coube em nenhum free rect disponível
      stillRemaining.push(piece);
    } else {
      beam = newBeam;
    }
  }

  // Retorna o melhor caminho
  const best = beam.reduce((a, b) => a.score > b.score ? a : b, beam[0]);
  // Compactação pós-posicionamento (como no greedy path)
  if (best && best.bin.placed.length > 0) {
    _compactLayout(best.bin.placed, margin);
  }
  return {
    placed: best ? best.bin.placed : [],
    stillRemaining
  };
}

module.exports = { MaxRectsBin, nest, _calcVoidRects, _calcScrap };
