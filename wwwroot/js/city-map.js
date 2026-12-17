/**
 * city-map.js — city map page (/{tenantSlug}/kartta)
 *
 * - draws the city's districts as bounded areas; choosing one (on the map or in
 *   the list) zooms to it and shows only the places inside it
 * - shows city-run playgrounds and sports places, one checkbox per type; places
 *   close to each other are grouped into a bubble with their number
 * - when a place is chosen, lists and draws the parking within the chosen radius
 */
document.addEventListener('DOMContentLoaded', async () => {
    const el = document.getElementById('city-map');
    const districtSelect = document.getElementById('district');
    const radiusSelect = document.getElementById('radius');
    const filtersEl = document.getElementById('place-filters');
    const detailsEl = document.getElementById('place-details');
    const messageEl = document.getElementById('map-message');

    // Grouping of nearby places: larger radius = fewer, bigger groups
    const CLUSTER_RADIUS_PX = 70;
    const NO_CLUSTERS_FROM_ZOOM = 16;   // from this zoom on every place is shown by itself

    const map = L.map(el, {
        fullscreenControl: {
            position: 'topleft',
            title: { 'false': 'Koko näyttö', 'true': 'Poistu koko näytöstä' }
        }
    }).setView([60.2, 24.9], 11);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19
    }).addTo(map);
    map.on('fullscreenchange', () => setTimeout(() => map.invalidateSize(), 100));

    // Places must stay clickable on top of the districts and the parking areas
    map.createPane('parking').style.zIndex = 410;
    map.createPane('places').style.zIndex = 420;

    const districts = [];           // { name, geometry, layer }
    const placeLayers = [];         // { def, places: [{ def, name, props, latlng, marker }], group, checkbox, countEl }
    let parking = null;             // { def, features }
    let selectedDistrict = null;
    let selectedPlaces = [];        // several when they share the same spot
    const nearbyGroup = L.layerGroup().addTo(map);

    const config = await getJson(`/${encodeURIComponent(el.dataset.tenantSlug)}/api/map-layers`)
        .catch(() => null);
    if (!config || !config.layers.length) {
        showMessage('Tälle kaupungille ei ole karttatasoja.');
        return;
    }
    map.setView(config.center, 12);

    const ofRole = role => config.layers.filter(l => l.role === role);
    await Promise.all([
        ...ofRole('district').slice(0, 1).map(def => load(def, setUpDistricts)),
        ...ofRole('place').map(def => {
            const layer = addPlaceFilter(def);
            return load(def, geoJson => setUpPlaces(layer, geoJson), () => { layer.failed = true; drawPlaces(layer); });
        }),
        ...ofRole('parking').slice(0, 1).map(def =>
            load(def, geoJson => { parking = { def, features: geoJson.features }; showNearby(); }))
    ]);

    radiusSelect.addEventListener('change', showNearby);

    // ── Loading ──────────────────────────────────────────────────────────

    async function getJson(url) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    /** One failed source must not stop the others. */
    async function load(def, onLoaded, onFailed) {
        try {
            onLoaded(await getJson(def.dataUrl), def);
        } catch (err) {
            console.warn(`Karttataso "${def.name}" ei latautunut:`, err);
            showMessage(`${def.name}: tietoja ei juuri nyt saada. Yritä myöhemmin uudelleen.`);
            if (onFailed) onFailed();
        }
    }

    function showMessage(text) {
        const row = document.createElement('div');
        row.textContent = text;
        messageEl.appendChild(row);
        messageEl.hidden = false;
    }

    // ── Districts ────────────────────────────────────────────────────────

    function setUpDistricts(geoJson, def) {
        const all = L.geoJSON(geoJson, {
            attribution: def.attribution,
            style: districtStyle(false),
            onEachFeature: (feature, layer) => {
                const name = tidyName(feature.properties[def.nameField]);
                const district = { name, geometry: feature.geometry, layer };
                districts.push(district);
                layer.bindTooltip(text(name), { permanent: true, direction: 'center', className: 'district-label' });
                layer.on('click', () => selectDistrict(district));
            }
        }).addTo(map);

        districts.sort((a, b) => a.name.localeCompare(b.name, 'fi'));
        districts.forEach((d, i) => districtSelect.add(new Option(d.name, i)));
        districtSelect.disabled = false;
        districtSelect.addEventListener('change', () =>
            selectDistrict(districtSelect.value === '' ? null : districts[districtSelect.value]));

        const toggleLabels = () => el.classList.toggle('districts-small', map.getZoom() < 13);
        map.on('zoomend', toggleLabels);
        toggleLabels();
        if (all.getLayers().length) map.fitBounds(all.getBounds());
    }

    function districtStyle(selected) {
        return selected
            ? { color: '#212529', weight: 4, fillColor: '#ffd43b', fillOpacity: 0.15 }
            : { color: '#495057', weight: 1.5, fillColor: '#495057', fillOpacity: 0.04 };
    }

    function selectDistrict(district) {
        selectedDistrict?.layer.setStyle(districtStyle(false));
        selectedDistrict = district;
        districtSelect.value = district ? districts.indexOf(district) : '';

        if (district) {
            district.layer.setStyle(districtStyle(true)).bringToFront();
            map.fitBounds(district.layer.getBounds());
        } else if (districts.length) {
            map.fitBounds(L.featureGroup(districts.map(d => d.layer)).getBounds());
        }
        selectPlaces([]);
        placeLayers.forEach(drawPlaces);
    }

    // ── Places ───────────────────────────────────────────────────────────

    function addPlaceFilter(def) {
        const id = `filter-${def.key}`;
        const row = document.createElement('div');
        row.className = 'form-check';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'form-check-input';
        checkbox.id = id;
        checkbox.checked = true;

        const label = document.createElement('label');
        label.className = 'form-check-label';
        label.htmlFor = id;
        const swatch = document.createElement('span');
        swatch.className = 'filter-swatch';
        swatch.style.backgroundColor = def.color;
        const countEl = document.createElement('span');
        countEl.className = 'text-muted';
        countEl.textContent = '…';
        label.append(swatch, `${def.name} (`, countEl, ')');
        row.append(checkbox, label);
        filtersEl.appendChild(row);

        const layer = {
            def, places: [], checkbox, countEl,
            group: createClusterGroup(def, placeLayers.length).addTo(map)
        };
        placeLayers.push(layer);
        checkbox.addEventListener('change', () => {
            if (!checkbox.checked && selectedPlaces.some(p => p.def === def)) selectPlaces([]);
            drawPlaces(layer);
        });
        return layer;
    }

    /** Each type has its own group, so a number always counts places of one type. */
    function createClusterGroup(def, index) {
        // Groups of different types often land on the same spot: shift them apart
        const [dx, dy] = [[0, -17], [-18, 12], [18, 12]][index % 3];

        return L.markerClusterGroup({
            attribution: def.attribution,
            clusterPane: 'places',
            maxClusterRadius: CLUSTER_RADIUS_PX,
            disableClusteringAtZoom: NO_CLUSTERS_FROM_ZOOM,
            spiderfyOnMaxZoom: false,
            showCoverageOnHover: false,
            iconCreateFunction: cluster => {
                const count = cluster.getChildCount();
                const size = count < 10 ? 30 : count < 100 ? 36 : 44;
                const bubble = document.createElement('div');
                bubble.className = 'place-cluster';
                bubble.style.backgroundColor = def.color;
                bubble.title = `${def.name}: ${count} kohdetta. Lähennä klikkaamalla.`;
                bubble.textContent = count;
                return L.divIcon({
                    html: bubble, className: '', iconSize: [size, size],
                    iconAnchor: [size / 2 - dx, size / 2 - dy]
                });
            }
        });
    }

    function setUpPlaces(layer, geoJson) {
        const { def } = layer;
        layer.places = geoJson.features.filter(f => f.geometry?.type === 'Point').map(f => {
            const [lon, lat] = f.geometry.coordinates;
            const place = { def, props: f.properties, name: f.properties[def.nameField] || def.name, latlng: L.latLng(lat, lon) };
            place.marker = L.circleMarker(place.latlng, {
                pane: 'places', radius: 7, color: '#fff', weight: 1.5, fillColor: def.color, fillOpacity: 0.95
            });
            place.marker.bindTooltip(text(place.name));
            place.marker.on('click', e => {
                L.DomEvent.stopPropagation(e);
                // A sports park has many places at the same spot: show them all
                selectPlaces([place, ...visiblePlaces().filter(p => p !== place && map.distance(p.latlng, place.latlng) < 10)]);
            });
            return place;
        });
        layer.loaded = true;
        drawPlaces(layer);
    }

    function inSelectedDistrict(place) {
        return !selectedDistrict || contains(selectedDistrict.geometry, place.latlng);
    }

    function drawPlaces(layer) {
        const inside = layer.places.filter(inSelectedDistrict);
        layer.countEl.textContent = layer.failed ? '–' : layer.loaded ? inside.length : '…';
        layer.group.clearLayers();
        if (layer.checkbox.checked) layer.group.addLayers(inside.map(p => p.marker));
    }

    function visiblePlaces() {
        return placeLayers.filter(l => l.checkbox.checked).flatMap(l => l.places.filter(inSelectedDistrict));
    }

    function selectPlaces(places) {
        selectedPlaces = places;
        showNearby();
    }

    // ── Parking near the chosen place ────────────────────────────────────

    function showNearby() {
        nearbyGroup.clearLayers();
        const body = document.createElement('div');
        body.className = 'card-body';
        detailsEl.replaceChildren(body);

        if (!selectedPlaces.length) {
            body.classList.add('text-muted', 'small');
            body.textContent = 'Valitse kartalta paikka, niin näet sen tiedot ja lähimmät pysäköintipaikat.';
            return;
        }

        selectedPlaces.forEach(place => {
            add(body, 'h2', place.name, 'h6 mb-1');
            Object.entries(place.def.infoFields || {}).forEach(([key, label]) => {
                const value = displayValue(place.def, place.props[key]);
                if (value) add(body, 'div', `${label}: ${value}`, 'small text-muted');
            });
            add(body, 'div', '', 'mb-2');
        });

        const radius = Number(radiusSelect.value);
        const center = selectedPlaces[0].latlng;
        L.circle(center, { radius, color: '#1971c2', weight: 1.5, dashArray: '5 5', fillOpacity: 0.05, interactive: false })
            .addTo(nearbyGroup);

        add(body, 'h3', `Pysäköinti enintään ${radius} m päässä`, 'h6 border-top pt-3');
        if (!parking) {
            add(body, 'p', 'Pysäköintitietoja ei ole saatavilla.', 'small text-muted mb-0');
            return;
        }

        const { def } = parking;
        const nearby = parking.features
            .map(f => ({ f, distance: distanceTo(f.geometry, center) }))
            .filter(p => p.distance <= radius)
            .sort((a, b) => a.distance - b.distance);

        if (!nearby.length) add(body, 'p', 'Ei kaupungin pysäköintipaikkoja tällä etäisyydellä.', 'small mb-0');

        const list = add(body, 'ul', '', 'list-unstyled small mb-2');
        nearby.forEach(({ f, distance }) => {
            const name = f.properties[def.nameField] || 'Pysäköintialue';
            const spaces = Number(f.properties[def.spacesField]);   // 0 or missing = not known
            const extra = (def.detailFields || []).map(key => displayValue(def, f.properties[key])).filter(Boolean).join(', ');
            const line = `${name}${spaces ? `, ${spaces} paikkaa` : ''}${extra ? ` (${extra})` : ''} – ${Math.round(distance / 10) * 10} m`;
            add(list, 'li', line, 'mb-1');

            const style = { pane: 'parking', color: '#1971c2', weight: 2, fillColor: '#1971c2', fillOpacity: 0.45 };
            L.geoJSON(f, { style, pane: 'parking', pointToLayer: (_, ll) => L.circleMarker(ll, { ...style, radius: 6 }) })
                .bindTooltip(text(line)).addTo(nearbyGroup);
        });
        add(body, 'p', 'Etäisyys on linnuntietä. Tarkista pysäköintirajoitukset aina liikennemerkeistä.',
            'small text-muted mb-0');
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    // textContent everywhere: names come from external services
    function add(parent, tag, content, className) {
        const node = document.createElement(tag);
        node.textContent = content;
        node.className = className || '';
        parent.appendChild(node);
        return node;
    }

    function text(content) {
        const node = document.createElement('span');
        node.textContent = content;
        return node;
    }

    /** Finnish text for a raw attribute value; "-" and empty mean "not given". */
    function displayValue(def, value) {
        if (value === null || value === undefined || value === '' || value === '-') return '';
        return def.valueLabels?.[value] ?? String(value);
    }

    /** "16 MÖYSÄ" → "Möysä", "ESPOON KESKUS" → "Espoon keskus", "ETELÄ-TAPIOLA" → "Etelä-Tapiola"; names already in mixed case are kept. */
    function tidyName(name) {
        name = (name || '').replace(/^\d+\s+/, '');
        if (!name) return 'Nimetön alue';
        if (name !== name.toLocaleUpperCase('fi')) return name;
        return name.toLocaleLowerCase('fi').replace(/(^|-)(\p{L})/gu, (_, sep, ch) => sep + ch.toLocaleUpperCase('fi'));
    }

    /** All polygons of a geometry as arrays of rings. */
    function polygons(geometry) {
        if (geometry?.type === 'Polygon') return [geometry.coordinates];
        if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
        return [];
    }

    /** Even-odd test over all rings, so holes are excluded. */
    function contains(geometry, { lat, lng }) {
        return polygons(geometry).some(rings => {
            let inside = false;
            rings.forEach(ring => {
                for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                    const [xi, yi] = ring[i], [xj, yj] = ring[j];
                    if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
                }
            });
            return inside;
        });
    }

    /** Metres from a point to the nearest part of a point or polygon geometry. */
    function distanceTo(geometry, latlng) {
        if (geometry?.type === 'Point') {
            return map.distance(latlng, [geometry.coordinates[1], geometry.coordinates[0]]);
        }
        if (contains(geometry, latlng)) return 0;

        // Flat metres around the point: accurate enough for a few hundred metres
        const mLat = 111320, mLng = 111320 * Math.cos(latlng.lat * Math.PI / 180);
        let best = Infinity;
        polygons(geometry).flat().forEach(ring => {
            for (let i = 1; i < ring.length; i++) {
                const ax = (ring[i - 1][0] - latlng.lng) * mLng, ay = (ring[i - 1][1] - latlng.lat) * mLat;
                const dx = (ring[i][0] - latlng.lng) * mLng - ax, dy = (ring[i][1] - latlng.lat) * mLat - ay;
                const len2 = dx * dx + dy * dy;
                const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
                best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
            }
        });
        return best;
    }
});
