// Sections whose names start with Left, Center or Right sit side by side under the stage; others go below.
function drawMap(box, seats, makeButton) {
  const el = (cls, text = '') => { const e = document.createElement('div'); e.className = cls; e.textContent = text; return e; };
  const old = box.querySelector('.scroll'), keep = old ? old.scrollLeft : null;
  const groups = new Map();
  for (const s of seats) {
    if (!groups.has(s.section)) groups.set(s.section, new Map());
    const rows = groups.get(s.section);
    if (!rows.has(s.row)) rows.set(s.row, []);
    rows.get(s.row).push(s);
  }
  const place = name => ['left', 'center', 'right'].findIndex(p => name.toLowerCase().startsWith(p));
  const front = [...groups.keys()].filter(n => place(n) >= 0).sort((a, b) => place(a) - place(b));
  const allRows = [...new Set(front.flatMap(n => [...groups.get(n).keys()]))].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const block = (name, rowNames) => {
    const col = el('section-block ' + (['left', 'center', 'right'][place(name)] || 'other'));
    col.append(el('section-name', name));
    for (const r of rowNames) {
      const line = el('row'), list = groups.get(name).get(r);
      if (list) { line.append(el('row-name', r), ...list.map(s => makeButton(s))); }
      line.dataset.row = r; col.append(line);
    }
    return col;
  };
  const scroll = el('scroll'), floor = el('floor'), cols = el('columns');
  floor.append(el('stage', 'STAGE'));
  for (const n of front) cols.append(block(n, allRows));
  floor.append(cols);
  for (const n of groups.keys()) if (place(n) < 0) floor.append(block(n, [...groups.get(n).keys()]));
  scroll.append(floor);
  box.replaceChildren(...(seats.length ? [scroll] : []));
  scroll.scrollLeft = keep ?? (scroll.scrollWidth - scroll.clientWidth) / 2;
}
