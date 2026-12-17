/**
 * city-map-layers.js
 *
 * Adds the tenant city's own map layers (WMS / WFS) to a Leaflet map as
 * checkboxes in the layer control. Vector data is fetched only when the
 * user turns the layer on.
 *
 *   const osm = CityMapLayers.addDefaultBaseMap(map);
 *   CityMapLayers.addTo(map, 'vantaa', osm, { info: 'popup' })
 *
 * The same control also lets the user choose the background map: OpenStreetMap
 * or one of the city's own. The choice is remembered per city in the browser.
 *
 * info: 'tooltip' → details on hover; clicks go through to the map (form map,
 *                   where a click picks the location)
 *       'popup'   → details on click (read-only maps)
 */
window.CityMapLayers = (() => {

    // ── Background maps ──────────────────────────────────────────────────

    function addDefaultBaseMap(map) {
        return L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
            maxZoom: 19
        }).addTo(map);
    }

    // Trimble draws a pale line on the edges of its images, which would show as a
    // grid on aerial photos. Ask for slightly larger images and clip the edges off,
    // leaving one pixel of overlap so that no gap shows between the images.
    const EDGE_PX = 3;
    const CityBaseLayer = L.TileLayer.WMS.extend({
        initialize(url, options) {
            L.TileLayer.WMS.prototype.initialize.call(this, url, options);
            const size = this.getTileSize().x + 2 * EDGE_PX;
            this.wmsParams.width = this.wmsParams.height = size;
            this.on('tileloadstart', ({ tile }) => {
                tile.style.width = tile.style.height = `${size}px`;
                tile.style.margin = `-${EDGE_PX}px 0 0 -${EDGE_PX}px`;
                tile.style.clipPath = `inset(${EDGE_PX - 1}px)`;
                tile.style.mixBlendMode = 'normal'; // Leaflet's blending would brighten the overlap
            });
        },
        getTileUrl(coords) {
            const tileSize = this.getTileSize();
            const topLeft = coords.scaleBy(tileSize).subtract([EDGE_PX, EDGE_PX]);
            const bottomRight = topLeft.add(tileSize).add([2 * EDGE_PX, 2 * EDGE_PX]);
            const project = point => this._crs.project(this._map.unproject(point, coords.z));
            const nw = project(topLeft), se = project(bottomRight);
            return this._url + L.Util.getParamString(this.wmsParams, this._url, this.options.uppercase)
                + `&bbox=${[nw.x, se.y, se.x, nw.y].join(',')}`;
        }
    });

    function cityBaseLayer(def) {
        return new CityBaseLayer(def.url, {
            layers: def.layers,
            format: def.isAerial ? 'image/jpeg' : 'image/png',
            version: '1.3.0',
            tileSize: 512,      // fewer requests and fewer cut labels than with 256
            attribution: def.attribution,
            maxZoom: 19
        });
    }

    /** Adds the choices to the control and restores the one the user made last time. */
    function addBaseMaps(map, tenantSlug, defaultBaseMap, config, control) {
        const storageKey = `basemap:${tenantSlug}`;
        const choices = new Map([[defaultBaseMap, { key: 'osm' }]]);
        control.addBaseLayer(defaultBaseMap, 'OpenStreetMap');
        config.baseMaps.forEach(def => {
            const layer = cityBaseLayer(def);
            choices.set(layer, def);
            control.addBaseLayer(layer, def.name);
        });

        const onChosen = layer => map.getContainer().classList.toggle('aerial-base', !!choices.get(layer)?.isAerial);
        map.on('baselayerchange', ({ layer }) => {
            onChosen(layer);
            try { localStorage.setItem(storageKey, choices.get(layer).key); } catch { /* not remembered */ }
        });

        let saved = null;
        try { saved = localStorage.getItem(storageKey); } catch { /* storage not available */ }
        for (const [layer, def] of choices) {
            if (def.key === saved && layer !== defaultBaseMap) {
                map.removeLayer(defaultBaseMap);
                map.addLayer(layer);
                onChosen(layer);
            }
        }
    }

    /** Layer control with the background maps; pages may add their own overlays to it. */
    function addControl(map, tenantSlug, defaultBaseMap, config) {
        const control = L.control.layers(null, null, { collapsed: true });
        if (config.baseMaps.length) addBaseMaps(map, tenantSlug, defaultBaseMap, config, control);
        control.addTo(map);
        const toggle = control.getContainer().querySelector('.leaflet-control-layers-toggle');
        toggle.title = 'Valitse karttapohja ja tasot';
        toggle.setAttribute('aria-label', toggle.title);
        return control;
    }

    // ── Overlays ─────────────────────────────────────────────────────────

    async function addTo(map, tenantSlug, defaultBaseMap, { info = 'tooltip' } = {}) {
        const res = await fetch(`/${encodeURIComponent(tenantSlug)}/api/map-layers`);
        if (!res.ok) throw new Error(`Karttatasojen haku epäonnistui (${res.status})`);
        const config = await res.json();
        // Districts and places belong to the city map page (city-map.js)
        const overlays = config.layers.filter(l => l.role === 'overlay' || l.role === 'parking');
        if (!overlays.length && !config.baseMaps.length) return config;

        const control = addControl(map, tenantSlug, defaultBaseMap, config);
        overlays.forEach(def => {
            const layer = def.wms ? wmsLayer(def) : vectorLayer(map, def, info);
            const label = def.minZoom ? `${def.name} (lähennä karttaa)` : def.name;
            control.addOverlay(layer, label);
        });
        return config;
    }

    function wmsLayer(def) {
        return L.tileLayer.wms(def.wms.url, {
            layers: def.wms.layers,
            format: 'image/png',
            transparent: true,
            version: '1.3.0',
            attribution: def.attribution,
            maxZoom: 19
        });
    }

    function vectorLayer(map, def, info) {
        const group = L.layerGroup([], { attribution: def.attribution });
        let data = null;    // L.geoJSON once loaded
        let loading = false;

        async function refresh() {
            if (!map.hasLayer(group)) return;
            if (map.getZoom() < def.minZoom) {
                if (data) group.removeLayer(data);
                return;
            }
            if (data) {
                group.addLayer(data);
                return;
            }
            if (loading) return;

            loading = true;
            try {
                const res = await fetch(def.dataUrl);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                data = toLeaflet(await res.json(), def, info);
            } catch (err) {
                console.warn(`Karttataso "${def.name}" ei latautunut:`, err);
                map.removeLayer(group); // unticks the checkbox, so the user can retry
            } finally {
                loading = false;
            }
            if (data) refresh();
        }

        group.on('add', refresh);
        map.on('zoomend', refresh);
        return group;
    }

    function toLeaflet(geoJson, def, info) {
        const style = { color: def.color, weight: 3, fillOpacity: 0.15 };
        return L.geoJSON(geoJson, {
            style,
            pointToLayer: (_, latlng) => L.circleMarker(latlng, { ...style, radius: 6, fillOpacity: 0.6 }),
            onEachFeature: (feature, layer) => {
                const content = describe(feature.properties || {}, def);
                if (info === 'popup') layer.bindPopup(content);
                else layer.bindTooltip(content, { sticky: true });
            }
        });
    }

    // Built with textContent: attribute values come from an external service
    function describe(props, def) {
        const el = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = def.name;
        el.appendChild(title);

        Object.entries(def.infoFields || {}).forEach(([key, label]) => {
            const raw = props[key];
            if (raw === null || raw === undefined || raw === '' || raw === '-') return;
            const value = def.valueLabels?.[raw] ?? raw;
            const row = document.createElement('div');
            row.textContent = `${label}: ${value}`;
            el.appendChild(row);
        });
        return el;
    }

    return { addTo, addDefaultBaseMap, addControl };
})();
