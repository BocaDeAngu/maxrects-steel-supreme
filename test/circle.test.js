// circle.test.js — circle packing real p/ discos/anéis (cortemes 0819.2).
// Sem framework: roda via node test/run.js (globalThis.test + assert).
const { nestCircles } = require('../src/circleNest');
const { nest } = require('../src/maxrects');

function dist(a, b) {
  return Math.hypot(a.cx - b.cx, a.cy - b.cy);
}

function assertNoOverlapCircles(pieces, sheetW, sheetH, margin, assert) {
  for (const p of pieces) {
    assert.ok(p.cx - p.r >= -1e-6 && p.cy - p.r >= -1e-6, `fora da origem (${p.cx},${p.cy})`);
    assert.ok(p.cx + p.r <= sheetW + 1e-6, `estoura X (${p.cx}+${p.r} > ${sheetW})`);
    assert.ok(p.cy + p.r <= sheetH + 1e-6, `estoura Y (${p.cy}+${p.r} > ${sheetH})`);
    // bbox compatível com leitores v:1
    assert.strictEqual(p.x, p.cx - p.r);
    assert.strictEqual(p.y, p.cy - p.r);
    assert.strictEqual(p.width, p.D);
    assert.strictEqual(p.height, p.D);
  }
  for (let i = 0; i < pieces.length; i++) {
    for (let j = i + 1; j < pieces.length; j++) {
      const need = pieces[i].r + pieces[j].r + margin;
      assert.ok(dist(pieces[i], pieces[j]) + 1e-6 >= need,
        `overlap/colagem entre ${i} e ${j} (dist=${dist(pieces[i], pieces[j])} < ${need})`);
    }
  }
}

test('disco único centraliza no canto bottom-left', (assert) => {
  const r = nestCircles([{ d: 1000 }], 2000, 1000, {});
  assert.strictEqual(r.sheets.length, 1);
  assert.strictEqual(r.unplaced, 0);
  const p = r.sheets[0].pieces[0];
  assert.strictEqual(p.cx, 500);
  assert.strictEqual(p.cy, 500);
  assert.strictEqual(p.r, 500);
  assert.deepStrictEqual(p.forma, { kind: 'disc', d_ext: 1000 });
  // área real, não bbox
  assert.ok(Math.abs(p.area - Math.PI * 500 * 500) < 0.01, `area=${p.area}`);
  assert.ok(Math.abs(r.sheets[0].usedArea - p.area) < 0.01);
});

test('dois discos iguais ficam tangentes (bottom-left)', (assert) => {
  const r = nestCircles([{ d: 1000 }, { d: 1000 }], 3000, 1000, {});
  assert.strictEqual(r.sheets.length, 1);
  assert.strictEqual(r.unplaced, 0);
  const [a, b] = r.sheets[0].pieces;
  assert.ok(Math.abs(dist(a, b) - 1000) < 1e-6, `dist=${dist(a, b)} (tangência, margin 0)`);
  assertNoOverlapCircles(r.sheets[0].pieces, 3000, 1000, 0, assert);
});

test('margin é respeitada entre discos', (assert) => {
  const r = nestCircles([{ d: 1000 }, { d: 1000 }], 3000, 1000, { margin: 10 });
  const [a, b] = r.sheets[0].pieces;
  assert.ok(dist(a, b) + 1e-6 >= 1010, `dist=${dist(a, b)} < 1010`);
  assertNoOverlapCircles(r.sheets[0].pieces, 3000, 1000, 10, assert);
});

test('anel carrega furo: área desconta, perímetro soma, n_perfuracoes é do chamador', (assert) => {
  const r = nestCircles([{ d_ext: 1000, d_int: 400, kind: 'ring', espessura_mm: 10 }], 2000, 1000,
    { densidade: 7.85, velocidadeCorte: 3000 });
  const p = r.sheets[0].pieces[0];
  assert.deepStrictEqual(p.forma, { kind: 'ring', d_ext: 1000, d_int: 400 });
  const areaEsp = Math.PI / 4 * (1000 * 1000 - 400 * 400);
  assert.ok(Math.abs(p.area - areaEsp) < 0.01, `area=${p.area} esp=${areaEsp}`);
  assert.ok(Math.abs(p.perimetro_mm - Math.PI * 1400) < 0.01, `perim=${p.perimetro_mm}`);
  assert.ok(Math.abs(p.peso_kg - (10 * areaEsp * 7.85 / 1000000)) < 0.001, `peso=${p.peso_kg}`);
});

test('desperdício menor que bbox: 4 discos Ø1000 em 2000×2000', (assert) => {
  const circ = nestCircles([{ d: 1000, quantity: 4 }], 2000, 2000, {});
  assert.strictEqual(circ.unplaced, 0);
  assert.strictEqual(circ.sheets.length, 1);
  assertNoOverlapCircles(circ.sheets[0].pieces, 2000, 2000, 0, assert);
  const utilCirc = circ.sheets[0].utilization; // ~78.5%
  const rect = nest([{ w: 1000, h: 1000, quantity: 4 }], 2000, 2000, {});
  const utilRect = rect.sheets[0].utilization; // 100% do bbox
  // área real ocupada < área bbox: o ganho aparece no totalArea/stats
  assert.ok(Math.abs(utilCirc - (Math.PI / 4) * 100) < 0.01, `util=${utilCirc}`);
  assert.strictEqual(utilRect, 100);
});

test('disco maior que a chapa vai p/ unplaced', (assert) => {
  const r = nestCircles([{ d: 3000 }], 2000, 1000, {});
  assert.strictEqual(r.sheets.length, 0);
  assert.strictEqual(r.unplaced, 1);
});

test('multi-sheet: descritores + count limitado', (assert) => {
  const r = nestCircles([{ d: 1000, quantity: 3 }], [
    { width: 1000, height: 1000, count: 2 },
    { width: 2000, height: 2000, count: 1 }
  ], {});
  // menor chapa primeiro: 1 disco na 1000×1000 (×2 cópias? não — count=limite)
  assert.ok(r.sheets.length >= 2, `sheets=${r.sheets.length}`);
  assert.strictEqual(r.unplaced, 0);
  assert.strictEqual(r.stats.totalPieces, 3);
});

test('descritor poligonal é pulado (unplaced, sem misplace)', (assert) => {
  const r = nestCircles([{ d: 500 }], [{ width: 2000, height: 1000, freeRects: [{ x: 0, y: 0, w: 2000, h: 1000 }] }], {});
  assert.strictEqual(r.sheets.length, 0);
  assert.strictEqual(r.unplaced, 1);
});

test('borda desloca centros sem estourar', (assert) => {
  const r = nestCircles([{ d: 1000 }, { d: 1000 }], 3000, 1200, { borda_mm: 50 });
  assert.strictEqual(r.unplaced, 0);
  for (const p of r.sheets[0].pieces) {
    assert.ok(p.cx - p.r >= 50 - 1e-6 && p.cx + p.r <= 3000 - 50 + 1e-6);
    assert.ok(p.cy - p.r >= 50 - 1e-6 && p.cy + p.r <= 1200 - 50 + 1e-6);
  }
  assertNoOverlapCircles(r.sheets[0].pieces.map(p => ({ ...p, cx: p.cx - 50, cy: p.cy - 50, x: p.x - 50, y: p.y - 50 })), 2900, 1100, 0, assert);
});

test('0819.2.1: preenche a coluna primeiro (2º disco empilha, não estende a fileira)', (assert) => {
  const r = nestCircles([{ d: 1000 }, { d: 1000 }], 4000, 2000, {});
  assert.strictEqual(r.sheets.length, 1);
  const pos = r.sheets[0].pieces.map(p => [p.cx, p.cy]);
  assert.deepStrictEqual(pos, [[500, 500], [500, 1500]]);
});

test('0819.2.1: coluna da esquerda enche antes de avançar (8 discos em 4000x2000)', (assert) => {
  const r = nestCircles([{ d: 1000, quantity: 8 }], 4000, 2000, {});
  assert.strictEqual(r.unplaced, 0);
  assert.ok(r.sheets.length <= 2, 'sheets=' + r.sheets.length);
  const col0 = r.sheets[0].pieces.filter(p => Math.abs(p.cx - 500) < 1e-6).length;
  assert.strictEqual(col0, 2, `coluna inicial incompleta: ${JSON.stringify(r.sheets[0].pieces.map(p => [p.cx, p.cy]))}`);
  for (const s of r.sheets) {assertNoOverlapCircles(s.pieces, 4000, 2000, 0, assert);}
});
