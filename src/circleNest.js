/**
 * circleNest.js — Circle packing real p/ discos e anéis (cortemes task 0819.2).
 *
 * Por que módulo novo e não flag no maxrects: o MaxRectsBin é incapaz de
 * curvas por construção (free-rects, split, BRS — tudo eixo-alinhado).
 * Aqui o posicionamento é bottom-left-fill com TANGÊNCIA entre discos e
 * contorno da chapa: cada disco ocupa o ponto viável de menor (y, x),
 * onde "viável" = dentro da área útil + distância centro-a-centro
 * >= r1 + r2 + margin de todos os já colocados.
 *
 * Escopo deliberado (mínimo que funciona):
 * - Só chapa RETANGULAR ({width,height,count}). Descritor poligonal
 *   (freeRects) é PULADO (peças voltam a `unplaced`) — o chamador
 *   (cortemes nestingEngine) nem chama este módulo nesse caso (fallback
 *   bbox legado). Posicionar círculo em união de retângulos sem NFP
 *   seria chute — Fase 3 do nesting.
 * - Sem rotação (disco é invariante), sem estrategia/beam/tiers/zona.
 * - Sem retalhos: o void entre círculos é irregular e o `_calcScrap`
 *   retangular não vale sobre bboxes sobrepostas de círculos tangentes.
 *   `retalhos: []` (soma zero no chamador, sem quebrar shape).
 * - Sem agrupamento por tamanho de chapa além do espelho do nest():
 *   descritores ordenados por área ASC, filtros espessura/material,
 *   tooLarge, maxSheets via count, dedup qtd_copias, stats.
 *
 * Complexidade: O(n³) no pior caso (pares por inserção) — nesting real
 * opera em dezenas/centenas por chapa; sem guarda extra por YAGNI.
 */

'use strict';

const EPS = 1e-6;

/**
 * Expande [{d|d_ext, quantity, ...}] em lista ordenada por diâmetro desc.
 * Carrega metadados (label/material/espessura/origem/anel) p/ a saída.
 */
function expandCircles(circles) {
  const out = [];
  for (const c of (circles || [])) {
    const D = Number(c.d_ext ?? c.d) || 0;
    if (!(D > 0)) continue;
    const dInt = Number(c.d_int) || 0;
    const kind = c.kind === 'ring' && dInt > 0 && dInt < D ? 'ring' : 'disc';
    const qty = Math.max(1, Math.floor(Number(c.quantity)) || 1);
    for (let i = 0; i < qty; i++) {
      out.push({
        D,
        r: D / 2,
        d_int: kind === 'ring' ? dInt : 0,
        kind,
        label: c.label || '',
        material: c.material || '',
        espessura_mm: c.espessura_mm || 0,
        origem_id: c.origem_id
      });
    }
  }
  out.sort((a, b) => b.D - a.D);
  return out;
}

/** true se (cx,cy,r) colide com algum já colocado (gap mínimo = margin). */
function colide(cx, cy, r, placed, margin) {
  for (const p of placed) {
    const dx = cx - p.cx;
    const dy = cy - p.cy;
    const min = r + p.r + margin;
    if (dx * dx + dy * dy < min * min - EPS) return true;
  }
  return false;
}

/** true se o disco cabe inteiro na área útil (com tolerância float). */
function dentro(cx, cy, r, effW, effH) {
  return cx - r >= -EPS && cy - r >= -EPS && cx + r <= effW + EPS && cy + r <= effH + EPS;
}

/**
 * Posição do disco de raio r sobre o bin (effW × effH).
 * Candidatos: origem; encostado no chão/parede tangente a 1 colocado;
 * tangente a 2 colocados (interseção de 2 círculos). Seleção: MAIOR nº de
 * APOIOS primeiro (chão + paredes, teto não conta — 0819.2.1), desempate por
 * menor X (preencher a seção transversal/largura em colunas e avançar no
 * comprimento — 0819.2.2, padrão do nesting), depois menor Y e maior nº total
 * de contatos. Colunas antes de fileiras mantém o retalho contíguo e ainda trava
 * a grade 2×2 que o bottom-left puro perde (fecha em colunas: (500,1500) antes
 * de (1500,500); o ponto flutuante (1000,1366) só vence quando a coluna está
 * cheia). Retorna {cx,cy} ou null.
 */
function nContatos(cx, cy, r, placed, effW, effH, margin) {
  let n = 0;
  if (cx - r <= EPS) n++;
  if (cy - r <= EPS) n++;
  if (cx + r >= effW - EPS) n++;
  if (cy + r >= effH - EPS) n++;
  for (const p of placed) {
    if (Math.hypot(cx - p.cx, cy - p.cy) <= r + p.r + margin + 1e-6) n++;
  }
  return n;
}
/**
 * Nº de APOIOS do ponto: chão + paredes laterais (o TETO não conta).
 * 0819.2.1: contar o teto como contato fazia o algoritmo escalar cantos altos
 * ((500,1500) em chapa 2000×Ø1000 = 2 bordas + disco) antes de varrer a largura;
 * o padrão do nesting é consumir a largura primeiro, como no retangular.
 */
function nApoios(cx, cy, r, effW) {
  let n = 0;
  if (cx - r <= EPS) n++; // parede esquerda
  if (cx + r >= effW - EPS) n++; // parede direita
  if (cy - r <= EPS) n++; // chão (teto de propósito fora)
  return n;
}
/**
 * modos de seleção (0819.2.2, multi-start determinístico — cada chapa fica
 * com o melhor dos dois; os modos têm pontos cegos opostos e nenhum peso
 * linear os separa):
 * - 'apoio': apoios (chão+paredes, teto fora) > cx > cy > contatos — fecha a
 *   grade 2×2, mas estica fileiras em mix de diâmetros;
 * - 'vale': cx > cy > contatos (sem prioridade de apoio) — aninha vales entre
 *   discos (denso no mix), mas perde a grade 2×2 sozinho.
 */
function placeCircle(r, placed, effW, effH, margin, modo) {
  const cands = [{ cx: r, cy: r }];

  for (const p of placed) {
    const reach = r + p.r + margin;
    // Encostado no chão (cy = r), tangente a p.
    const dyChao = r - p.cy;
    if (Math.abs(dyChao) <= reach) {
      const dx = Math.sqrt(Math.max(0, reach * reach - dyChao * dyChao));
      cands.push({ cx: p.cx + dx, cy: r });
      cands.push({ cx: p.cx - dx, cy: r });
    }
    // Encostado na parede esquerda (cx = r), tangente a p.
    const dxPared = r - p.cx;
    if (Math.abs(dxPared) <= reach) {
      const dy = Math.sqrt(Math.max(0, reach * reach - dxPared * dxPared));
      cands.push({ cx: r, cy: p.cy + dy });
      cands.push({ cx: r, cy: p.cy - dy });
    }
  }

  // Tangente a 2 colocados (interseção círculo∩círculo).
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i], b = placed[j];
      const ra = r + a.r + margin, rb = r + b.r + margin;
      const dx = b.cx - a.cx, dy = b.cy - a.cy;
      const dist = Math.hypot(dx, dy);
      if (dist > ra + rb + EPS || dist < Math.abs(ra - rb) - EPS || dist < EPS) continue;
      const t = (ra * ra - rb * rb + dist * dist) / (2 * dist);
      const h2 = ra * ra - t * t;
      if (h2 < -EPS) continue;
      const h = Math.sqrt(Math.max(0, h2));
      const mx = a.cx + (t * dx) / dist, my = a.cy + (t * dy) / dist;
      cands.push({ cx: mx + (h * -dy) / dist, cy: my + (h * dx) / dist });
      cands.push({ cx: mx - (h * -dy) / dist, cy: my - (h * dx) / dist });
    }
  }

  let best = null;
  let bestScore = null; // [apoio desc (só modo apoio)] cx asc, cy asc, contatos desc]
  for (const c of cands) {
    if (c.cx - r < -EPS || c.cy - r < -EPS) continue;
    if (!dentro(c.cx, c.cy, r, effW, effH)) continue;
    if (colide(c.cx, c.cy, r, placed, margin)) continue;
    const score = modo === 'apoio'
      ? [nApoios(c.cx, c.cy, r, effW), -c.cx, -c.cy,
        nContatos(c.cx, c.cy, r, placed, effW, effH, margin)]
      : [-c.cx, -c.cy,
        nContatos(c.cx, c.cy, r, placed, effW, effH, margin)];
    if (!best) { best = c; bestScore = score; continue; }
    let melhor = false;
    for (let k = 0; k < score.length; k++) {
      if (score[k] !== bestScore[k]) { melhor = score[k] > bestScore[k]; break; }
    }
    if (melhor) { best = c; bestScore = score; }
  }
  return best;
}

/** Enche UMA chapa (effW × effH) com o pool (ordem desc); retorna {placed, stillRemaining}. */
function packBin(pool, effW, effH, margin, modo) {
  const placed = [];
  const stillRemaining = [];
  for (const c of pool) {
    const pos = placeCircle(c.r, placed, effW, effH, margin, modo);
    if (pos) {
      placed.push({ ...c, cx: pos.cx, cy: pos.cy });
    } else {
      stillRemaining.push(c);
    }
  }
  // 0819.2.2: compactação — cada disco tenta um ponto estritamente melhor
  // (menor cx, desempate menor cy) sem os demais; recupera a folga das
  // escolhas gulosas sem nunca piorar (só move p/ "melhor"). Guarda de custo:
  // o passe é O(N·P²) — polidor de chapa pequena (N≤150); acima disso o
  // greedy+multi-start já decide (1 passe em 500 discos = 3× o greedy, ~14s
  // perto do timeout do worker).
  if (placed.length > 150) {return { placed, stillRemaining };}
  for (let pass = 0; pass < 10; pass++) {
    let mudou = false;
    for (let i = 0; i < placed.length; i++) {
      const atual = placed[i];
      const resto = placed.slice(0, i).concat(placed.slice(i + 1));
      const pos = placeCircle(atual.r, resto, effW, effH, margin, modo);
      if (pos && (pos.cx < atual.cx - EPS ||
          (Math.abs(pos.cx - atual.cx) <= EPS && pos.cy < atual.cy - EPS))) {
        placed[i] = { ...atual, cx: pos.cx, cy: pos.cy };
        mudou = true;
      }
    }
    if (!mudou) break;
  }
  return { placed, stillRemaining };
}

/** Área real do disco/anel (anel desconta o furo). */
function areaReal(c) {
  return Math.PI / 4 * (c.D * c.D - c.d_int * c.d_int);
}

/** Perímetro real de corte (anel soma o furo interno). */
function perimetroReal(c) {
  return Math.PI * (c.D + c.d_int);
}

function nestCircles(circles, sheetW, sheetH, opts = {}) {
  // Novo: nestCircles(circles, [{ width, height, count? }], opts)
  if (Array.isArray(sheetW)) {
    return _runCircles(circles, sheetW, sheetH || {});
  }
  // Legado: nestCircles(circles, width, height, opts)
  return _runCircles(circles, [{ width: sheetW, height: sheetH, count: opts.maxSheets || 0 }], opts);
}

function _runCircles(circles, sheetDescriptors, opts) {
  const margin = Math.max(0, opts.margin || 0);
  const bordaMm = Math.max(0, opts.borda_mm || 0);
  const densidade = parseFloat(opts.densidade) || 0;
  const velocidadeCorte = parseFloat(opts.velocidadeCorte) || 0;

  const sorted = expandCircles(circles);
  if (sorted.length === 0) {
    return {
      sheets: [],
      stats: { totalSheets: 0, totalPieces: 0, totalArea: 0, avgUtilization: 0 },
      unplaced: 0
    };
  }

  // Mesma ordem do nest(): menor/mais barata primeiro (sheetOrder override).
  const sheetOrder = opts.sheetOrder === 'desc-area' ? -1 : 1;
  const sortedSheets = [...sheetDescriptors].sort((a, b) => {
    const aa = (a.boundingWidth || a.width) * (a.boundingHeight || a.height);
    const bb = (b.boundingWidth || b.width) * (b.boundingHeight || b.height);
    return (aa - bb) * sheetOrder;
  });

  const allSheets = [];
  let remaining = [...sorted];

  for (const grp of sortedSheets) {
    if (remaining.length === 0) break;
    // Poligonal (freeRects) = fora de escopo (sem NFP): pula o grupo,
    // peças voltam ao pool e terminam em `unplaced` (chamador faz fallback).
    if (grp.freeRects) continue;

    const sheetW = grp.boundingWidth || grp.width;
    const sheetH = grp.boundingHeight || grp.height;
    const maxSheets = grp.count || 0;

    const effW = sheetW - 2 * bordaMm;
    const effH = sheetH - 2 * bordaMm;
    if (!(effW > 0) || !(effH > 0)) continue;
    const sheetArea = effW * effH;

    // Filtros espessura/material — mesma semântica do nest() (deferred volta ao pool).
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
      remaining = deferred;
      continue;
    }

    // Disco não rotaciona: cabe sse D <= effW && D <= effH.
    const tooLarge = remaining.filter(p => p.D > effW || p.D > effH);
    if (tooLarge.length > 0) {
      const fitSet = new Set(tooLarge);
      remaining = remaining.filter(p => !fitSet.has(p));
      if (remaining.length === 0) {
        remaining.push(...tooLarge, ...deferred);
        continue;
      }
    }

    const groupSheets = [];
    let guard = 0;
    while ((maxSheets === 0 || groupSheets.length < maxSheets) && remaining.length > 0) {
      if (++guard > 10000) throw new Error('Infinite loop detected in circle sheet generation');
      const tentA = packBin(remaining, effW, effH, margin, 'apoio');
      const tentB = packBin(remaining, effW, effH, margin, 'vale');
      const extX = (t) => t.placed.length === 0 ? Infinity
        : Math.max(...t.placed.map(p => p.cx + p.r));
      const { placed, stillRemaining } =
        (tentB.placed.length > tentA.placed.length ||
          (tentB.placed.length === tentA.placed.length && extX(tentB) < extX(tentA) - EPS))
          ? tentB : tentA;
      if (placed.length === 0) break;
      const usedArea = placed.reduce((s, p) => s + areaReal(p), 0);
      groupSheets.push({
        pieces: placed,
        usedArea,
        utilization: Math.round((usedArea / sheetArea) * 10000) / 100,
        sheetWidth: sheetW,
        sheetHeight: sheetH
      });
      remaining = stillRemaining;
    }

    // Dedup qtd_copias (mesma semântica do nest(), fingerprint por geometria).
    if (opts.repeticoes) {
      const fpMap = new Map();
      const deduped = [];
      for (const sheet of groupSheets) {
        const fp = sheet.pieces
          .slice()
          .sort((a, b) => a.cx - b.cx || a.cy - b.cy)
          .map(p => `${p.cx.toFixed(3)},${p.cy.toFixed(3)},${p.D},${p.label}`)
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

    // Pass-through de metadados do descritor (material/espessura/estoqueId...).
    for (const s of groupSheets) {
      for (const key of Object.keys(grp)) {
        if (key !== 'width' && key !== 'height' && key !== 'count') {
          s[key] = grp[key];
        }
      }
    }

    if (tooLarge.length > 0) {
      remaining.push(...tooLarge);
    }
    if (deferred.length > 0) {
      remaining.push(...deferred);
    }
    allSheets.push(...groupSheets);
  }

  // ── Pós-processamento: borda, peso/tempo reais, retalhos vazios ──
  let pesoTotal = 0;
  let tempoTotal = 0;
  for (const sheet of allSheets) {
    let sheetPeso = 0;
    let sheetTempo = 0;
    for (const p of sheet.pieces) {
      if (bordaMm > 0) {
        p.cx += bordaMm;
        p.cy += bordaMm;
      }
      // Campos bbox p/ compat com leitores v:1 (viewer, PRG, distribuídas):
      // x/y = canto do quadrado envolvente, width/height = D.
      p.x = p.cx - p.r;
      p.y = p.cy - p.r;
      p.width = p.D;
      p.height = p.D;
      p.rotated = false;
      p.r = p.r;
      p.d_ext = p.D;
      p.forma = p.kind === 'ring'
        ? { kind: 'ring', d_ext: p.D, d_int: p.d_int }
        : { kind: 'disc', d_ext: p.D };

      const perim = perimetroReal(p);
      p.perimetro_mm = Math.round(perim * 100) / 100;
      p.area = areaReal(p);

      const esp = p.espessura_mm || 0;
      if (densidade > 0 && esp > 0) {
        const peso = Math.round(esp * p.area * densidade / 1000000 * 1000) / 1000;
        p.peso_kg = peso;
        sheetPeso += peso;
      }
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
    // Sem retalhos (void irregular entre círculos — ver header).
    sheet.retalhos = [];
  }

  const totalUnplaced = remaining.length;
  const totalAreaSq = sorted.reduce((s, p) => s + areaReal(p), 0);
  const totalEffSheetArea = allSheets.reduce((s, sh) => {
    return s + (sh.sheetWidth - 2 * bordaMm) * (sh.sheetHeight - 2 * bordaMm);
  }, 0);

  const stats = {
    totalSheets: allSheets.length,
    totalPieces: sorted.length - totalUnplaced,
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
  stats.retalhosAproveitaveis = 0;

  return { sheets: allSheets, stats, unplaced: totalUnplaced };
}

module.exports = { nestCircles, _placeCircle: placeCircle, _expandCircles: expandCircles };
