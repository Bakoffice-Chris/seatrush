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
  // Rebuild only when something changed, so a refresh cannot swallow a tap.
  const put = (...nodes) => {
    const html = nodes.map(n => n.outerHTML).join('');
    if (box.drawn === html) return false;
    box.drawn = html; box.replaceChildren(...nodes); return true;
  };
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
  // Phones show one section at a time so seats stay big enough to tap.
  if (window.matchMedia('(max-width: 700px)').matches && groups.size > 1) {
    const names = [...front, ...[...groups.keys()].filter(n => place(n) < 0)];
    const active = names.includes(box.dataset.tab) ? box.dataset.tab : names.find(n => place(n) === 1) || names[0];
    const sameTab = box.dataset.shown === active;
    box.dataset.shown = active;
    const tabs = el('tabs'), buttons = new Map(seats.map(s => [s, makeButton(s)]));
    for (const n of names) {
      const mine = seats.filter(s => s.section === n);
      const open = mine.filter(s => s.status === 'available').length;
      const picked = mine.filter(s => buttons.get(s).matches('.mine,.on')).length;
      const tab = document.createElement('button');
      tab.type = 'button'; tab.className = 'tab' + (n === active ? ' active' : '');
      tab.setAttribute('aria-pressed', n === active);
      tab.append(el('tab-name', n), el('tab-note', picked ? `${picked} selected` : `${open} open`));
      tab.onclick = () => { box.dataset.tab = n; drawMap(box, seats, makeButton); };
      tabs.append(tab);
    }
    const rows = groups.get(active), widest = Math.max(...[...rows.values()].map(r => r.length));
    // Fit the widest row on screen; below 28px, swipe instead of shrinking further.
    const size = Math.max(28, Math.min(40, Math.floor((box.clientWidth - 22) / widest) - 4));
    const scroll = el('scroll'), floor = el('floor');
    floor.style.setProperty('--seat', size + 'px');
    const col = block(active, [...rows.keys()]);
    col.querySelector('.section-name').remove();
    // block() builds its own buttons; swap in the ones counted above.
    col.querySelectorAll('.row').forEach(line => {
      const list = rows.get(line.dataset.row);
      line.replaceChildren(line.firstChild, ...list.map(s => buttons.get(s)));
    });
    floor.append(el('stage', 'STAGE'), col);
    scroll.append(floor);
    if (put(tabs, scroll)) scroll.scrollLeft = sameTab && keep !== null ? keep : 0;
    return;
  }
  delete box.dataset.shown;
  const scroll = el('scroll'), floor = el('floor'), cols = el('columns');
  floor.append(el('stage', 'STAGE'));
  for (const n of front) cols.append(block(n, allRows));
  floor.append(cols);
  for (const n of groups.keys()) if (place(n) < 0) floor.append(block(n, [...groups.get(n).keys()]));
  scroll.append(floor);
  if (put(...(seats.length ? [scroll] : [])))
  scroll.scrollLeft = keep ?? (scroll.scrollWidth - scroll.clientWidth) / 2;
}
