// Prioridade de consumo das chapas (0843): descritor `prioridade` 1-10
// (menor = antes, ausente = 5 neutro), desempate por área via sheetOrder.
const path = require('path');
const assert = require('assert');
const { nest } = require(path.join(__dirname, '..', 'src', 'maxrects'));
const { assertNoOverlap } = require('./helpers');

// Caso projeto 75: retalho pequeno/caro vs padrão grande/barata.
// Sem prioridade: menor área primeiro. Com prioridade 1 na grande: ela primeiro.
test('prioridade: grupo de área maior com prioridade 1 consome antes', () => {
  const sheets = () => ([
    { width: 2550, height: 1690, espessura_mm: 8, count: 1 },
    { width: 1210, height: 6000, espessura_mm: 8, count: 10, prioridade: 1 }
  ]);
  const r = nest(
    [{ w: 600, h: 600, quantity: 8, espessura_mm: 8, label: 'P' }],
    sheets(),
    { margin: 0, filterEspessura: 1 }
  );
  assert.strictEqual(r.unplaced, 0, 'todas as peças colocadas');
  assert.strictEqual(r.sheets[0].sheetWidth, 1210, 'prioridade 1 vence área menor');
  assert.strictEqual(r.sheets[0].pieces.length, 8, '1210x6000 cabe as 8 peças');

  const r2 = nest(
    [{ w: 600, h: 600, quantity: 8, espessura_mm: 8, label: 'P' }],
    [
      { width: 2550, height: 1690, espessura_mm: 8, count: 1 },
      { width: 1210, height: 6000, espessura_mm: 8, count: 10 }
    ],
    { margin: 0, filterEspessura: 1 }
  );
  assert.strictEqual(r2.sheets[0].sheetWidth, 2550, 'sem prioridade = área asc (paridade histórica)');
});

test('prioridade: empate desempata por área (asc default, desc com sheetOrder)', () => {
  const mk = () => ([
    { width: 2000, height: 1000, count: 1, prioridade: 3 },
    { width: 1000, height: 1000, count: 1, prioridade: 3 }
  ]);
  const r = nest([{ w: 400, h: 400, quantity: 2, label: 'P' }], mk(), { margin: 0 });
  assert.strictEqual(r.sheets[0].sheetWidth, 1000, 'empate → menor área primeiro');
  const r2 = nest([{ w: 400, h: 400, quantity: 2, label: 'P' }], mk(), { margin: 0, sheetOrder: 'desc-area' });
  assert.strictEqual(r2.sheets[0].sheetWidth, 2000, 'empate + desc-area → maior primeiro');
  assertNoOverlap(r.sheets[0].pieces, 1000, 1000, 'empate-asc');
});

test('prioridade: ausente = 5 neutro; 10 vai por último', () => {
  const r = nest(
    [{ w: 400, h: 400, quantity: 16, label: 'P' }],
    [
      { width: 3000, height: 1000, count: 1, prioridade: 10 },
      { width: 1000, height: 1000, count: 1 },
      { width: 2000, height: 1000, count: 1, prioridade: 1 }
    ],
    { margin: 0 }
  );
  assert.strictEqual(r.unplaced, 0);
  assert.strictEqual(r.sheets[0].sheetWidth, 2000, 'prioridade 1 primeiro');
  assert.strictEqual(r.sheets[1].sheetWidth, 1000, 'neutro (5) no meio');
  assert.strictEqual(r.sheets[2].sheetWidth, 3000, 'prioridade 10 por último');
});
