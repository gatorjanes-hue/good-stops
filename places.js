// Data layer for "what is near this charger".
// Today it asks OpenStreetMap's Overpass service live. A public version would
// swap fetchNearby() for a precomputed file and keep everything else.
(function (root) {
  const NEEDS = [
    { id: 'restroom', label: 'Restroom' },
    { id: 'coffee', label: 'Coffee' },
    { id: 'meal', label: 'Sit-down meal' },
    { id: 'fastfood', label: 'Quick food' },
    { id: 'store', label: 'Big store or groceries' },
    { id: 'convenience', label: 'Convenience store' },
    { id: 'playground', label: 'Playground' },
    { id: 'dog', label: 'Dog walk' },
  ];

  const FETCH_RADIUS_M = 500;
  const ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  const COFFEE_BRANDS = /starbucks|dunkin|dutch bros|peet'?s|tim hortons|caribou|scooter'?s|biggby|black rifle|7 brew/i;
  const RESTROOM_HOSTS = { amenity: ['fuel', 'fast_food', 'cafe', 'restaurant', 'food_court'], shop: ['supermarket', 'department_store', 'wholesale', 'mall'] };
  const KIND = {
    toilets: 'Public restroom', cafe: 'Café', restaurant: 'Restaurant', fast_food: 'Quick food', food_court: 'Food court',
    fuel: 'Gas station', ice_cream: 'Ice cream', pharmacy: 'Pharmacy', supermarket: 'Supermarket', department_store: 'Department store',
    wholesale: 'Warehouse club', convenience: 'Convenience store', mall: 'Mall', general: 'General store', variety_store: 'Variety store',
    playground: 'Playground', dog_park: 'Dog park', park: 'Park', rest_area: 'Rest area', services: 'Service plaza',
  };

  // What each place offers. sure=false means inferred, not mapped directly.
  function classify(tags) {
    const out = [];
    const a = tags.amenity, s = tags.shop, l = tags.leisure, h = tags.highway;
    const label = (tags.brand || '') + ' ' + (tags.name || '');
    const add = (need, sure) => out.push({ need, sure });

    if (a === 'toilets') add('restroom', true);
    else if (h === 'rest_area' || h === 'services') add('restroom', true);
    else if (RESTROOM_HOSTS.amenity.includes(a) || RESTROOM_HOSTS.shop.includes(s)) add('restroom', false);

    if (a === 'cafe' || /coffee/.test(tags.cuisine || '') || COFFEE_BRANDS.test(label)) add('coffee', true);
    if (a === 'restaurant') add('meal', true);
    if (a === 'fast_food' || a === 'food_court') add('fastfood', true);
    if (['supermarket', 'department_store', 'wholesale', 'general', 'variety_store'].includes(s)) add('store', true);
    if (s === 'convenience') add('convenience', true);
    else if (a === 'fuel') add('convenience', false);
    if (l === 'playground') add('playground', true);
    if (l === 'dog_park') add('dog', true);
    else if (l === 'park' || h === 'rest_area') add('dog', false);
    return out;
  }

  function kindOf(tags) {
    return KIND[tags.amenity] || KIND[tags.shop] || KIND[tags.leisure] || KIND[tags.highway] || (tags.shop ? 'Shop' : 'Place');
  }

  function buildQuery(sites) {
    const parts = sites.map((c) => {
      const at = `(around:${FETCH_RADIUS_M},${c.lat},${c.lon})`;
      return `nwr${at}[amenity~"^(toilets|cafe|restaurant|fast_food|food_court|fuel|ice_cream|pharmacy)$"];` +
        `nwr${at}[shop][name];` +
        `nwr${at}[leisure~"^(playground|dog_park|park)$"];` +
        `nwr${at}[highway~"^(rest_area|services)$"];`;
    });
    return `[out:json][timeout:60];(${parts.join('')});out tags bb;`;
  }

  async function runQuery(query) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const url = ENDPOINTS[attempt % ENDPOINTS.length];
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (res.ok) return (await res.json()).elements || [];
        lastErr = new Error('Place lookup returned ' + res.status);
      } catch (e) {
        lastErr = e;
      }
      await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
    }
    throw lastErr;
  }

  function toPlace(el) {
    const tags = el.tags || {};
    // Points have one position; buildings and parks come with their outline's box.
    const box = el.bounds
      ? [el.bounds.minlat, el.bounds.minlon, el.bounds.maxlat, el.bounds.maxlon]
      : el.lat != null ? [el.lat, el.lon, el.lat, el.lon] : null;
    if (!box || tags.disused === 'yes' || tags.access === 'private') return null;
    const offers = classify(tags);
    const kind = kindOf(tags);
    return {
      key: el.type + el.id, box, kind, offers,
      name: tags.name || tags.brand || kind,
      search: ((tags.name || '') + ' ' + (tags.brand || '') + ' ' + (tags.operator || '')).toLowerCase(),
      hours: tags.opening_hours || '',
    };
  }

  // Fills cache (Map: charger id -> places within FETCH_RADIUS_M, nearest first).
  async function fetchNearby(sites, cache, distFn) {
    const places = (await runQuery(buildQuery(sites))).map(toPlace).filter(Boolean);
    for (const c of sites) {
      const near = [];
      for (const p of places) {
        // Distance to the nearest edge, so a charger in a big store's lot counts as close.
        const d = distFn(c.lat, c.lon, Math.min(Math.max(c.lat, p.box[0]), p.box[2]), Math.min(Math.max(c.lon, p.box[1]), p.box[3]));
        if (d <= FETCH_RADIUS_M) near.push({ ...p, dist: d });
      }
      near.sort((x, y) => x.dist - y.dist);
      cache.set(c.id, near);
    }
  }

  root.Places = { NEEDS, FETCH_RADIUS_M, classify, fetchNearby };
})(typeof window !== 'undefined' ? window : globalThis);
