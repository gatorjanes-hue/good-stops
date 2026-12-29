/* Good stops: fast chargers along a route, ranked by what is within a short walk. */
(function () {
  const { NEEDS, fetchNearby } = window.Places;
  const $ = (id) => document.getElementById(id);
  const MAX_SITES = 150;      // most chargers looked up for one route
  const BATCH = 25;           // chargers per place lookup
  const M_PER_MI = 1609.344;

  const state = {
    chargers: null,           // all chargers, loaded once
    picked: { from: null, to: null },   // {lat, lon, label} chosen from suggestions
    route: null,              // {line:[[lat,lon]], pts:[{lat,lon,cum}], dist, dur}
    sites: [],                // chargers on this route
    nearby: new Map(),        // charger id -> places
    needs: new Set(['restroom', 'coffee']),
    markers: new Map(),
    runId: 0,
  };

  // ---------- geometry ----------
  const rad = (d) => (d * Math.PI) / 180;
  function dist(lat1, lon1, lat2, lon2) {
    const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(a));
  }

  // ---------- formatting ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const walkMin = (m) => Math.max(1, Math.round((m * 1.3) / 80)); // straight line, padded
  const fmtWalk = (m) => `${walkMin(m)} min walk`;
  const fmtMiles = (m) => (m / M_PER_MI < 10 ? (m / M_PER_MI).toFixed(1) : Math.round(m / M_PER_MI)) + ' mi';
  const fmtTime = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function fmtDur(sec) {
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return h ? `${h} h ${m} min` : `${m} min`;
  }

  function setStatus(text, kind) {
    const el = $('status');
    el.textContent = text || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  // ---------- map ----------
  const map = L.map('map', { zoomControl: true }).setView([33.5, -81.5], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const siteLayer = L.layerGroup().addTo(map);

  // ---------- need chips ----------
  function drawNeeds() {
    $('needs').innerHTML = NEEDS.map((n) =>
      `<button type="button" class="chip" data-need="${n.id}" aria-pressed="${state.needs.has(n.id)}">${esc(n.label)}</button>`).join('');
  }
  $('needs').addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const id = b.dataset.need;
    state.needs.has(id) ? state.needs.delete(id) : state.needs.add(id);
    b.setAttribute('aria-pressed', state.needs.has(id));
    render();
  });

  // ---------- place search (Photon) ----------
  function placeLabel(p) {
    const parts = [p.name, p.street && p.housenumber ? `${p.housenumber} ${p.street}` : null, p.city !== p.name ? p.city : null, p.state];
    return parts.filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  }
  async function geocode(q, limit) {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${limit}&lang=en&bbox=-125,24,-66,50`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Place search returned ' + res.status);
    return ((await res.json()).features || []).map((f) => ({
      lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: placeLabel(f.properties),
    }));
  }
  function wireSuggest(which) {
    const input = $(which), list = $(which + '-suggest');
    let timer, seq = 0;
    input.addEventListener('input', () => {
      state.picked[which] = null;
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3) { list.hidden = true; return; }
      timer = setTimeout(async () => {
        const mine = ++seq;
        try {
          const hits = await geocode(q, 5);
          if (mine !== seq) return;
          list.innerHTML = hits.map((h, i) => `<li><button type="button" data-i="${i}">${esc(h.label)}</button></li>`).join('');
          list._hits = hits;
          list.hidden = hits.length === 0;
        } catch { list.hidden = true; }
      }, 300);
    });
    list.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const hit = list._hits[+b.dataset.i];
      state.picked[which] = hit;
      input.value = hit.label;
      list.hidden = true;
    });
    input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 200));
  }
  async function resolvePlace(which) {
    if (state.picked[which]) return state.picked[which];
    const hits = await geocode($(which).value.trim(), 1);
    if (!hits.length) throw new Error(`Couldn't find "${$(which).value.trim()}". Try a city and state.`);
    return hits[0];
  }

  // ---------- route (OSRM) ----------
  async function getRoute(a, b) {
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    const data = res.ok ? await res.json() : null;
    if (!data || data.code !== 'Ok' || !data.routes.length) throw new Error('No driving route found between those two places.');
    const r = data.routes[0];
    const line = r.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
    // Sample a point about every 300 m, with distance driven so far.
    const pts = [{ lat: line[0][0], lon: line[0][1], cum: 0 }];
    let cum = 0, last = 0;
    for (let i = 1; i < line.length; i++) {
      cum += dist(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
      if (cum - last >= 300 || i === line.length - 1) { pts.push({ lat: line[i][0], lon: line[i][1], cum }); last = cum; }
    }
    return { line, pts, dist: cum, dur: r.duration };
  }

  // ---------- chargers near the route ----------
  async function loadChargers() {
    if (state.chargers) return state.chargers;
    const res = await fetch('data/chargers.json');
    if (!res.ok) throw new Error('The charger list failed to load.');
    const { fields, rows } = await res.json();
    state.chargers = rows.map((r) => Object.fromEntries(fields.map((f, i) => [f, r[i]])));
    return state.chargers;
  }
  function plugOk(c, plug) {
    if (plug === 'tesla') return c.network === 'Tesla';
    if (plug === 'nacs') return c.nacs === 1;
    if (plug === 'ccs') return c.ccs === 1;
    return true;
  }
  function chargersOnRoute(route, opts) {
    const CELL = 0.05, reach = Math.ceil((opts.detourM / 111000) / CELL) + 1;
    const grid = new Map();
    for (const p of route.pts) {
      const k = Math.floor(p.lat / CELL) + ',' + Math.floor(p.lon / CELL);
      (grid.get(k) || grid.set(k, []).get(k)).push(p);
    }
    const out = [];
    for (const c of state.chargers) {
      if (!plugOk(c, opts.plug) || c.kw < opts.minKw) continue;
      const gy = Math.floor(c.lat / CELL), gx = Math.floor(c.lon / CELL);
      let best = Infinity, at = 0;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const cell = grid.get((gy + dy) + ',' + (gx + dx));
        if (!cell) continue;
        for (const p of cell) {
          const d = dist(c.lat, c.lon, p.lat, p.lon);
          if (d < best) { best = d; at = p.cum; }
        }
      }
      if (best <= opts.detourM) out.push({ ...c, off: best, along: at });
    }
    return out;
  }

  // ---------- scoring ----------
  function arrival(site) {
    const start = $('depart').value ? new Date($('depart').value) : new Date();
    return new Date(start.getTime() + state.route.dur * 1000 * (site.along / state.route.dist));
  }
  // Best place for one need: open beats closed, mapped beats inferred, then nearest.
  function bestFor(places, test, when) {
    let best = null;
    for (const p of places) {
      const sure = test(p);
      if (sure === null) continue;
      const open = Hours.isOpenAt(p.hours, when);
      const rank = (open === false ? 0 : 2) + (sure ? 1 : 0);
      if (!best || rank > best.rank) best = { place: p, sure, open, rank };
    }
    return best;
  }
  function evaluate(site) {
    const walkM = +$('walk').value, when = arrival(site);
    const places = (state.nearby.get(site.id) || []).filter((p) => p.dist <= walkM);
    const wants = NEEDS.filter((n) => state.needs.has(n.id)).map((n) => ({
      label: n.label,
      test: (p) => { const o = p.offers.find((x) => x.need === n.id); return o ? o.sure : null; },
    }));
    const custom = $('custom').value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const term of custom) wants.push({ label: term, custom: true, test: (p) => (p.search.includes(term) ? true : null) });

    let score = 0, met = 0;
    const rows = wants.map((w) => {
      const hit = bestFor(places, w.test, when);
      if (hit && hit.open !== false) { met++; score += hit.sure ? 1 : 0.6; }
      else if (hit) score += 0.2;
      return { ...w, hit };
    });
    return { rows, places, when, met, total: wants.length, score: wants.length ? score / wants.length : 0, loaded: state.nearby.has(site.id) };
  }

  // ---------- rendering ----------
  function tier(ev) {
    if (!ev.loaded) return 'wait';
    if (!ev.total) return 'part';
    return ev.met === ev.total ? 'full' : ev.met > 0 ? 'part' : 'none';
  }
  function needRow(r) {
    const name = r.custom ? `“${esc(r.label)}”` : esc(r.label);
    if (!r.hit) return `<li class="miss"><span class="mark">✕</span><span class="need">${name}</span><span class="what">Nothing mapped in walking range</span></li>`;
    const p = r.hit.place;
    const closed = r.hit.open === false;
    const hours = closed ? '<b class="closed">Closed when you arrive</b>' : r.hit.open === true ? 'Open when you arrive' : 'Hours unknown';
    const guess = r.hit.sure ? '' : ' <em>(likely, not confirmed)</em>';
    return `<li class="${closed ? 'miss' : r.hit.sure ? 'hit' : 'maybe'}"><span class="mark">${closed ? '✕' : r.hit.sure ? '✓' : '~'}</span>` +
      `<span class="need">${name}</span><span class="what">${esc(p.name)}${guess} · ${fmtWalk(p.dist)} · ${hours}</span></li>`;
  }
  function card(site, ev) {
    const t = tier(ev);
    const plugs = [site.nacs && 'NACS', site.ccs && 'CCS', site.chademo && 'CHAdeMO'].filter(Boolean).join(' · ');
    const title = site.network === 'Tesla' ? `${site.name} Supercharger` : site.name;
    const q = encodeURIComponent(`${site.lat},${site.lon}`);
    const badge = !ev.loaded ? 'Checking…' : ev.total ? `${ev.met} of ${ev.total}` : `${ev.places.length} places`;
    const others = ev.places.slice(0, 14).map((p) => `<li>${esc(p.name)} <span>${esc(p.kind)} · ${fmtWalk(p.dist)}</span></li>`).join('');
    return `<li class="card ${t}" data-id="${site.id}" tabindex="0">
      <div class="card-top">
        <div>
          <h3>${esc(title)}</h3>
          <p class="meta">${esc(site.network)} · ${site.kw ? site.kw + ' kW' : 'speed not listed'} · ${site.ports} ${site.ports === 1 ? 'stall' : 'stalls'} · ${plugs}</p>
          <p class="meta">Mile ${Math.round(site.along / M_PER_MI)} · ${fmtMiles(site.off)} off route · arrive about ${fmtTime(ev.when)}</p>
        </div>
        <span class="badge ${t}">${badge}</span>
      </div>
      ${ev.loaded && ev.rows.length ? `<ul class="needlist">${ev.rows.map(needRow).join('')}</ul>` : ''}
      ${ev.loaded && ev.places.length ? `<details class="nearby"><summary>Everything within walking range (${ev.places.length})</summary><ul>${others}</ul></details>` : ''}
      ${ev.loaded && !ev.places.length ? '<p class="empty">Nothing mapped within walking range.</p>' : ''}
      <p class="links">
        <a href="https://www.google.com/maps/search/?api=1&query=${q}" target="_blank" rel="noopener">Google Maps</a>
        <a href="https://maps.apple.com/?ll=${q}&q=${encodeURIComponent(title)}" target="_blank" rel="noopener">Apple Maps</a>
        <span>Share from either to send it to the car</span>
      </p>
    </li>`;
  }
  function render() {
    if (!state.route) return;
    const evs = state.sites.map((s) => ({ site: s, ev: evaluate(s) }));
    const byRoute = (a, b) => a.site.along - b.site.along;
    if ($('sort').value === 'best') evs.sort((a, b) => (b.ev.score - a.ev.score) || (b.site.kw - a.site.kw) || byRoute(a, b));
    else evs.sort(byRoute);

    const full = evs.filter((x) => x.ev.loaded && x.ev.total && x.ev.met === x.ev.total).length;
    const total = evs[0] ? evs[0].ev.total : 0;
    $('results-head').hidden = false;
    $('summary').textContent = !state.sites.length ? 'No chargers match on this route'
      : total ? `${full} of ${state.sites.length} stops have everything` : `${state.sites.length} charging stops`;
    $('results').innerHTML = evs.map((x) => card(x.site, x.ev)).join('');

    siteLayer.clearLayers();
    state.markers.clear();
    const css = getComputedStyle(document.documentElement);
    const color = { full: css.getPropertyValue('--good'), part: css.getPropertyValue('--some'), none: css.getPropertyValue('--none'), wait: css.getPropertyValue('--none') };
    for (const { site, ev } of evs) {
      const t = tier(ev);
      const m = L.circleMarker([site.lat, site.lon], { radius: t === 'full' ? 8 : 6, color: '#fff', weight: 2, fillColor: color[t].trim(), fillOpacity: 1 });
      m.bindTooltip(`${site.name} · ${site.network}`);
      m.on('click', () => focusCard(site.id, false));
      m.addTo(siteLayer);
      state.markers.set(site.id, m);
    }
  }
  function focusCard(id, panMap) {
    document.querySelectorAll('.card.on').forEach((c) => c.classList.remove('on'));
    const el = document.querySelector(`.card[data-id="${id}"]`);
    if (el) { el.classList.add('on'); if (!panMap) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    const m = state.markers.get(id);
    if (m && panMap) { map.setView(m.getLatLng(), Math.max(map.getZoom(), 14)); m.openTooltip(); }
  }
  $('results').addEventListener('click', (e) => {
    if (e.target.closest('a, summary, details')) return;
    const c = e.target.closest('.card');
    if (c) focusCard(+c.dataset.id, true);
  });

  // ---------- main flow ----------
  async function findStops(e) {
    e.preventDefault();
    const run = ++state.runId;
    const btn = $('go');
    btn.disabled = true;
    try {
      setStatus('Finding your route…');
      const [a, b] = await Promise.all([resolvePlace('from'), resolvePlace('to'), loadChargers()]);
      const route = await getRoute(a, b);
      if (run !== state.runId) return;
      state.route = route;
      routeLayer.clearLayers();
      const line = L.polyline(route.line, { color: getComputedStyle(document.documentElement).getPropertyValue('--route').trim(), weight: 5, opacity: 0.85 }).addTo(routeLayer);
      map.fitBounds(line.getBounds(), { padding: [24, 24] });

      let sites = chargersOnRoute(route, { detourM: +$('detour').value * M_PER_MI, plug: $('plug').value, minKw: +$('power').value });
      const found = sites.length;
      if (found > MAX_SITES) sites = sites.sort((x, y) => x.off - y.off).slice(0, MAX_SITES);
      state.sites = sites.sort((x, y) => x.along - y.along);
      render();
      const trip = `${fmtMiles(route.dist)}, about ${fmtDur(route.dur)} of driving`;
      if (!found) { setStatus(`${trip}. No chargers match. Try a slower speed, another plug, or a wider distance off the route.`, 'warn'); return; }

      const todo = state.sites.filter((s) => !state.nearby.has(s.id));
      let failed = 0;
      for (let i = 0; i < todo.length; i += BATCH) {
        setStatus(`${trip}. Checking what is near each charger: ${Math.min(i + BATCH, todo.length)} of ${todo.length}…`);
        try { await fetchNearby(todo.slice(i, i + BATCH), state.nearby, dist); } catch { failed += Math.min(BATCH, todo.length - i); }
        if (run !== state.runId) return;
        render();
      }
      const capped = found > MAX_SITES ? ` Showing the ${MAX_SITES} closest to the route out of ${found}; raise the speed or narrow the distance to see fewer.` : '';
      if (failed) setStatus(`${trip}. The place lookup failed for ${failed} chargers, so they show as "Checking…". Press Find stops again to retry.${capped}`, 'warn');
      else setStatus(`${trip}.${capped}`);
    } catch (err) {
      setStatus(err.message || 'Something went wrong. Check your connection and try again.', 'error');
    } finally {
      if (run === state.runId) btn.disabled = false;
    }
  }

  // ---------- setup ----------
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
  $('depart').value = now.toISOString().slice(0, 16);
  drawNeeds();
  wireSuggest('from');
  wireSuggest('to');
  $('trip').addEventListener('submit', findStops);
  for (const id of ['walk', 'sort', 'depart']) $(id).addEventListener('change', render);
  $('custom').addEventListener('input', render);
  window.addEventListener('resize', () => map.invalidateSize());
})();
