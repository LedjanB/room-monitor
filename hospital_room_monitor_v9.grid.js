// ── Floor plan (grid) layout ──────────────────────────────────────
// floor.layout === 'free' ("Floor plan" in the UI) is a simple grid:
//   floor.grid = { cols, rows, halls: ['r-c', ...] }
//   room.cell  = { r, c }   (0-based row/column)
// Every square is a room, a corridor ("hall") or empty floor. Rooms are the
// same cards as the straight corridor view. Admins drag a card to another
// square, or click an empty square to add a room / mark it as corridor.
// No pixel positions, so a layout looks the same on every screen.

export const GRID_MAX = 20;

export function cellKey(r, c) { return `${r}-${c}`; }

function validCell(cell, g) {
  return cell && Number.isInteger(cell.r) && Number.isInteger(cell.c)
    && cell.r >= 0 && cell.c >= 0 && cell.r < g.rows && cell.c < g.cols;
}

function bySidePos(a, b) {
  if (a.side !== b.side) return a.side === 'left' ? -1 : 1;
  return (a.pos || 0) - (b.pos || 0);
}

/** First empty (not a room, not corridor) square, row by row. */
export function firstEmptyCell(g, taken) {
  const halls = new Set(g.halls || []);
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      const k = cellKey(r, c);
      if (!taken.has(k) && !halls.has(k)) return { r, c };
    }
  }
  return null;
}

/** Makes sure the floor has a grid and every room on it has its own square.
 *  First time: same picture as the straight view turned sideways (left-side
 *  rooms on the top row, corridor in the middle, right-side rooms below).
 *  Deterministic, so every tab computes the same result. */
export function ensureGrid(floor, floorRooms) {
  let g = floor.grid;
  if (!g || !(g.cols > 0) || !(g.rows > 0)) {
    const left = floorRooms.filter(r => r.side !== 'right').sort(bySidePos);
    const right = floorRooms.filter(r => r.side === 'right').sort(bySidePos);
    const cols = Math.min(Math.max(left.length, right.length, 1), GRID_MAX);
    g = floor.grid = { cols, rows: 3, halls: Array.from({ length: cols }, (_, c) => cellKey(1, c)) };
    left.slice(0, cols).forEach((room, i) => { room.cell = { r: 0, c: i }; });
    right.slice(0, cols).forEach((room, i) => { room.cell = { r: 2, c: i }; });
    left.slice(cols).concat(right.slice(cols)).forEach(room => { delete room.cell; });
  }
  // Firebase drops empty arrays.
  if (!Array.isArray(g.halls)) g.halls = [];

  const taken = new Set();
  const homeless = [];
  floorRooms.slice().sort(bySidePos).forEach(room => {
    const k = validCell(room.cell, g) ? cellKey(room.cell.r, room.cell.c) : null;
    if (k && !taken.has(k)) taken.add(k);
    else homeless.push(room);
  });
  // A room always wins over a corridor in the same square.
  g.halls = g.halls.filter(k => !taken.has(k));
  homeless.forEach(room => {
    let cell = firstEmptyCell(g, taken);
    if (!cell) { g.rows += 1; cell = firstEmptyCell(g, taken); }
    room.cell = cell;
    taken.add(cellKey(cell.r, cell.c));
  });
  return g;
}
