/**
 * city-map-layers.js
 *
 * Adds the tenant city's own map layers (WMS / WFS) to a Leaflet map as
 * checkboxes in the layer control. Vector data is fetched only when the
 * user turns the layer on.
 *
 *   CityMapLayers.addTo(map, 'vantaa', { info: 'popup' })
 *
 * info: 'tooltip' → details on hover; clicks go through to the map (form map,
 *                   where a click picks the location)
 *       'popup'   → details on click (read-only maps)
 */
window.CityMapLayers = (() => {

    async function addTo(map, tenantSlug, { info = 'tooltip' } = {}) {
        const res = await fetch(`/${encodeURIComponent(tenantSlug)}/api/map-layers`);
        if (!res.ok) throw new Error(`Karttatasojen haku epäonnistui (${res.status})`);
        const config = await res.json();
        // Districts and places belong to the city map page (city-map.js)
        const overlays = config.layers.filter(l => l.role === 'overlay' || l.role === 'parking');
        if (!overlays.length) return config;

        const control = L.control.layers(null, null, { collapsed: true });
        overlays.forEach(def => {
            const layer = def.wms ? wmsLayer(def) : vectorLayer(map, def, info);
            const label = def.minZoom ? `${def.name} (lähennä karttaa)` : def.name;
            control.addOverlay(layer, label);
        });
        control.addTo(map);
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

    return { addTo };
})();
