/**
 * maxrects-steel-supreme — MaxRects bin packing with BRS + look-ahead.
 *
 * Usage:
 *   const { nest } = require('maxrects-steel-supreme');
 *   const result = nest(pieces, 2000, 1000, { margin: 10, lookAhead: 1, estrategia: 2 });
 *
 * Strategies: 0=Vertical, 1=Horizontal, 2=Supreme (BAF+squareness+adaptive), 3=Guilhotina (shelf+h*)
 */

const { nest } = require('./src/maxrects');
const { nestCircles } = require('./src/circleNest'); // 0819.2: circle packing real p/ discos/anéis
module.exports = { nest, nestCircles };
