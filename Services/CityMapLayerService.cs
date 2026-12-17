using System.Globalization;
using System.Text.Json.Nodes;
using System.Xml.Linq;
using Microsoft.Extensions.Caching.Memory;

namespace CityPortal.Services;

// ─── Layer definitions ───────────────────────────────────────────────────────

public enum CityMapLayerType
{
    /// <summary>Server-rendered image tiles, loaded by the browser directly from the city.</summary>
    Wms,
    /// <summary>WFS 2.0 that can return GeoJSON (e.g. GeoServer — Vantaa).</summary>
    WfsGeoJson,
    /// <summary>WFS 1.0 that returns GML2 only (e.g. Trimble Locus "teklaogcweb" — Espoo, Lahti).</summary>
    WfsGml2,
    /// <summary>Helsinki region Service Map REST API; ServiceUrl is the unit query, LayerName the service id.</summary>
    ServiceMap
}

/// <summary>What the layer is used for; decides which maps show it and how.</summary>
public enum CityMapLayerRole
{
    /// <summary>Plain overlay in the layer control of the form and case maps.</summary>
    Overlay,
    /// <summary>As Overlay, and also searched for parking near a place on the city map page.</summary>
    Parking,
    /// <summary>City district boundaries (city map page only).</summary>
    District,
    /// <summary>City-run places: playgrounds, sports fields, sports halls (city map page only).</summary>
    Place
}

public record CityMapLayer(
    string Key,
    string Name,
    CityMapLayerType Type,
    string ServiceUrl,
    string LayerName,
    string Attribution,
    string Color = "#0d6efd",
    int MinZoom = 0,
    IReadOnlyDictionary<string, string>? InfoFields = null, // attribute → Finnish label
    CityMapLayerRole Role = CityMapLayerRole.Overlay,
    string? NameField = null,    // attribute holding the feature's name
    string? SpacesField = null,  // Parking: attribute holding the number of spaces
    string? CqlFilter = null,    // WfsGeoJson (GeoServer): server-side attribute filter
    IReadOnlyList<string>? DetailFields = null,                // Parking: attributes shown in the nearby list
    IReadOnlyDictionary<string, string>? ValueLabels = null);  // raw attribute value → Finnish text

/// <summary>
/// A background map from the city's own WMS, offered next to OpenStreetMap.
/// The service must support EPSG:3857, the coordinate system of web maps.
/// </summary>
public record CityBaseMap(
    string Key,
    string Name,
    string ServiceUrl,
    string LayerName,
    string Attribution,
    bool IsAerial = false); // photos are requested as JPEG, drawn maps as PNG

public record CityMapConfig(
    double[] Center,
    IReadOnlyList<CityBaseMap> BaseMaps,
    IReadOnlyList<CityMapLayer> Layers);

/// <summary>
/// Map layers per tenant. Hard-coded for the demo so that no migration is needed;
/// in production this belongs in a TenantMapLayers table.
/// </summary>
public static class CityMapLayerCatalog
{
    private const string VantaaWfs = "https://gis.vantaa.fi/geoserver/wfs";
    private const string EspooOgc = "https://kartat.espoo.fi/teklaogcweb";
    private const string Vantaa = "&copy; Vantaan kaupunki";
    private const string Espoo = "&copy; Espoon kaupunki";
    private const string VantaaWms = "https://gis.vantaa.fi/geoserver/wms";
    private const string LahtiWfs = "https://lahti.asiointi.fi/teklaogcweb/wfs.ashx";
    private const string LahtiWms = "https://lahti.asiointi.fi/teklaogcweb/wms.ashx";
    private const string Lahti = "&copy; Lahden kaupunki";

    private static readonly Dictionary<string, string> VantaaParkingFields = new()
    {
        ["katu"] = "Katu", ["tyyppi"] = "Tyyppi", ["aikarajoitus"] = "Aikarajoitus",
        ["voimassaoloaika"] = "Voimassa", ["kiekkopaikka"] = "Kiekkopaikka",
        ["paikkamaara"] = "Paikkoja", ["lisatiedot"] = "Lisätiedot"
    };

    private static readonly Dictionary<string, CityMapConfig> ByTenant = new(StringComparer.OrdinalIgnoreCase)
    {
        ["vantaa"] = new([60.2934, 25.0378], // Tikkurila
        [
            new("kaupunkikartta", "Vantaan kaupunkikartta", VantaaWms, "taustakartta:kaupunkikartta", Vantaa),
            new("ilmakuva", "Ilmakuva", VantaaWms, "taustakartta:ortoilmakuva", Vantaa, IsAerial: true)
        ],
        [
            new("maksuvyohykkeet", "Pysäköinnin maksuvyöhykkeet", CityMapLayerType.WfsGeoJson,
                VantaaWfs, "gis:pysakoinnin_maksuvyohykkeet", Vantaa, "#dc3545",
                InfoFields: new Dictionary<string, string> { ["maksuvyohyke"] = "Vyöhyke", ["hinta"] = "Hinta" }),
            new("pysakointialueet", "Pysäköintialueet", CityMapLayerType.WfsGeoJson,
                VantaaWfs, "gis:pysakointialueet", Vantaa, "#0d6efd", InfoFields: VantaaParkingFields,
                Role: CityMapLayerRole.Parking, NameField: "katu", SpacesField: "paikkamaara",
                DetailFields: ["tyyppi", "aikarajoitus"]),
            new("kadunvarsi", "Kadunvarsipysäköinti", CityMapLayerType.WfsGeoJson,
                VantaaWfs, "gis:kadunvarsipysakointi", Vantaa, "#198754", MinZoom: 14, InfoFields: VantaaParkingFields),
            new("kaupunginosat", "Kaupunginosat", CityMapLayerType.WfsGeoJson,
                VantaaWfs, "indeksit:kaupunginosat", Vantaa, "#495057",
                Role: CityMapLayerRole.District, NameField: "kosanimi"),
            Playgrounds("vantaa"),
            .. SportsPlaces(92)
        ]),
        ["espoo"] = new([60.2055, 24.6559], // Espoon keskus
        [
            // Guide map that turns into an address map and a detailed base map when zoomed in
            new("karttayhdistelma", "Espoon opas- ja kantakartta", $"{EspooOgc}/wms.ashx", "Karttayhdistelma", Espoo),
            new("ilmakuva", "Ilmakuva 2024", $"{EspooOgc}/wms.ashx", "Ortokartta_2024", Espoo, IsAerial: true)
        ],
        [
            new("pysakointipaikat", "Pysäköintipaikat", CityMapLayerType.WfsGml2,
                $"{EspooOgc}/wfs.ashx", "GIS:PKSEspooPysakointialueet", Espoo, "#0d6efd",
                InfoFields: new Dictionary<string, string>
                {
                    ["name_fi"] = "Nimi", ["street_address_fi"] = "Osoite", ["parking_spaces"] = "Paikkoja"
                },
                Role: CityMapLayerRole.Parking, NameField: "name_fi", SpacesField: "parking_spaces"),
            new("tonttijako", "Tonttijako (WMS)", CityMapLayerType.Wms,
                $"{EspooOgc}/wms.ashx", "Tonttijako", Espoo),
            new("kaupunginosat", "Kaupunginosat", CityMapLayerType.WfsGml2,
                $"{EspooOgc}/wfs.ashx", "GIS:Kaupunginosat", Espoo, "#495057",
                Role: CityMapLayerRole.District, NameField: "KAUPUNGINOSANNIMI_FI"),
            Playgrounds("espoo"),
            .. SportsPlaces(49)
        ]),
        // Lahti's own sports layers (GIS:LP...) require credentials, so LIPAS is used.
        // No playgrounds: the Service Map only covers the Helsinki region.
        ["lahti"] = new([60.9827, 25.6612], // Kauppatori
        [
            new("opaskartta", "Lahden opaskartta", LahtiWms, "Opaskartta", Lahti),
            new("opaskartta-harmaa", "Lahden opaskartta, harmaa", LahtiWms, "OpaskarttaHarmaa", Lahti),
            new("ilmakuva", "Ilmakuva 2024", LahtiWms, "OrtoIlmakuva_2024", Lahti, IsAerial: true)
        ],
        [
            new("pysakointialueet", "Pysäköintialueet", CityMapLayerType.WfsGml2,
                LahtiWfs, "GIS:Pysakointialueet", Lahti, "#0d6efd",
                InfoFields: new Dictionary<string, string>
                {
                    ["Lajiselitys"] = "Tyyppi", ["PysakointiKesto"] = "Enimmäisaika",
                    ["PysakointiVyohyke"] = "Vyöhyke", ["PysakointiVoimassaoloArk"] = "Voimassa arkisin",
                    ["PysakointiVoimassaoloLa"] = "Voimassa lauantaisin",
                    ["PysakointiVoimassaoloSu"] = "Voimassa sunnuntaisin",
                    ["PysakointiPaikkamaara"] = "Paikkoja"
                },
                Role: CityMapLayerRole.Parking, SpacesField: "PysakointiPaikkamaara",
                DetailFields: ["Lajiselitys", "PysakointiKesto"],
                ValueLabels: new Dictionary<string, string>
                {
                    ["PysakointialueMaksullinen"] = "Maksullinen", ["PysakointialueKiekko"] = "Kiekkopysäköinti",
                    ["PysakointialueVapaa"] = "Vapaa"
                }),
            new("kaupunginosat", "Kaupunginosat", CityMapLayerType.WfsGml2,
                LahtiWfs, "GIS:Kaupunginosat", Lahti, "#495057",
                Role: CityMapLayerRole.District, NameField: "Nimi"),
            .. SportsPlaces(398)
        ])
    };

    public const string PlaygroundsKey = "leikkipaikat";

    /// <summary>
    /// City-run playgrounds from the Service Map. Helsinki region cities only
    /// (Helsinki, Espoo, Vantaa, Kauniainen).
    /// </summary>
    private static CityMapLayer Playgrounds(string municipality) =>
        new(PlaygroundsKey, "Leikkipaikat", CityMapLayerType.ServiceMap,
            $"https://api.hel.fi/servicemap/v2/unit/?municipality={municipality}", "389",
            "Pääkaupunkiseudun Palvelukartta, CC BY 4.0", "#d9480f",
            InfoFields: new Dictionary<string, string> { ["osoite"] = "Osoite" },
            Role: CityMapLayerRole.Place, NameField: "nimi");

    /// <summary>
    /// Sports places maintained by the municipality, from the national LIPAS register:
    /// works for any Finnish city with its municipality code.
    /// </summary>
    private static IEnumerable<CityMapLayer> SportsPlaces(int municipalityCode)
    {
        const string lipas = "https://lipas.fi/geoserver/lipas/ows";
        const string lipasAttribution = "LIPAS / Jyväskylän yliopisto, CC BY 4.0";
        var cityRun = $"kuntanumero={municipalityCode} AND yllapitaja LIKE 'Kunta /%'";
        var sportsFields = new Dictionary<string, string>
        {
            ["tyyppi_nimi_fi"] = "Tyyppi", ["katuosoite"] = "Osoite", ["yllapitaja"] = "Ylläpitäjä"
        };

        // LIPAS type codes: 1xxx outdoor fields and sports parks, 2xxx indoor, 311x-313x swimming halls and pools
        yield return new("ulkokentat", "Ulkokentät ja liikuntapuistot", CityMapLayerType.WfsGeoJson,
            lipas, "lipas:lipas_kaikki_pisteet", lipasAttribution, "#2b8a3e", InfoFields: sportsFields,
            Role: CityMapLayerRole.Place, NameField: "nimi_fi",
            CqlFilter: $"{cityRun} AND tyyppikoodi BETWEEN 1000 AND 1999");

        yield return new("sisaliikunta", "Sisäliikunta ja uimahallit", CityMapLayerType.WfsGeoJson,
            lipas, "lipas:lipas_kaikki_pisteet", lipasAttribution, "#7048e8", InfoFields: sportsFields,
            Role: CityMapLayerRole.Place, NameField: "nimi_fi",
            CqlFilter: $"{cityRun} AND (tyyppikoodi BETWEEN 2000 AND 2999 OR tyyppikoodi IN (3110,3120,3130))");
    }

    public static CityMapConfig? Get(string tenantSlug) => ByTenant.GetValueOrDefault(tenantSlug);
}

// ─── Fetching ────────────────────────────────────────────────────────────────

/// <summary>
/// Fetches a city's WFS layer server-side, normalises it to GeoJSON (WGS84 lon/lat)
/// and caches it, so the city's server gets one request per layer per cache period.
/// </summary>
public class CityMapLayerService
{
    public const string HttpClientName = "CityMapLayers";
    private static readonly TimeSpan CacheTime = TimeSpan.FromHours(6);

    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IMemoryCache _cache;

    public CityMapLayerService(IHttpClientFactory httpClientFactory, IMemoryCache cache)
    {
        _httpClientFactory = httpClientFactory;
        _cache = cache;
    }

    public async Task<string> GetGeoJsonAsync(string tenantSlug, CityMapLayer layer, CancellationToken ct)
    {
        // Tenant is part of the key: two cities can use the same layer key
        var cacheKey = $"city-map-layer:{tenantSlug.ToLowerInvariant()}:{layer.Key}";
        if (_cache.TryGetValue(cacheKey, out string? cached)) return cached!;

        var client = _httpClientFactory.CreateClient(HttpClientName);
        var name = Uri.EscapeDataString(layer.LayerName);

        var geoJson = layer.Type switch
        {
            CityMapLayerType.WfsGeoJson => CheckComplete(await client.GetStringAsync(
                $"{layer.ServiceUrl}?service=WFS&version=2.0.0&request=GetFeature&typeNames={name}"
                + "&outputFormat=application/json&srsName=EPSG:4326"
                + (layer.CqlFilter == null ? "" : $"&cql_filter={Uri.EscapeDataString(layer.CqlFilter)}"), ct)),

            CityMapLayerType.WfsGml2 => Gml2ToGeoJson(await client.GetStringAsync(
                $"{layer.ServiceUrl}?service=WFS&version=1.0.0&request=GetFeature&typeName={name}"
                + "&outputFormat=GML2&srsName=EPSG:4326", ct)),

            CityMapLayerType.ServiceMap => await GetServiceMapUnitsAsync(client, layer, ct),

            _ => throw new NotSupportedException($"{layer.Type} is not a vector layer")
        };

        _cache.Set(cacheKey, geoJson, CacheTime);
        return geoJson;
    }

    /// <summary>Fails if the body is not GeoJSON or the server truncated the result.</summary>
    private static string CheckComplete(string json)
    {
        var root = JsonNode.Parse(json);
        if (root?["features"] is not JsonArray features)
            throw new FormatException("WFS response is not a GeoJSON FeatureCollection");
        if (root["numberMatched"] is JsonValue v && v.TryGetValue(out int matched) && matched > features.Count)
            throw new FormatException($"WFS returned {features.Count} of {matched} features");
        return json;
    }

    // ─── Service Map → GeoJSON ───────────────────────────────────────────────

    private static async Task<string> GetServiceMapUnitsAsync(HttpClient client, CityMapLayer layer, CancellationToken ct)
    {
        var features = new JsonArray();
        const int maxPages = 50;
        for (var page = 1; page <= maxPages; page++)
        {
            var root = JsonNode.Parse(await client.GetStringAsync(
                $"{layer.ServiceUrl}&service={Uri.EscapeDataString(layer.LayerName)}"
                + "&only=name,location,street_address,displayed_service_owner_type"
                + $"&format=json&page_size=200&page={page}", ct));
            if (root?["results"] is not JsonArray units)
                throw new FormatException("Service Map response has no results");

            foreach (var unit in units)
            {
                // Keep only the city's own places that have a point location
                if ((string?)unit?["displayed_service_owner_type"] != "MUNICIPAL_SERVICE") continue;
                if (unit["location"] is not JsonObject location || (string?)location["type"] != "Point") continue;

                features.Add(new JsonObject
                {
                    ["type"] = "Feature",
                    ["properties"] = new JsonObject
                    {
                        ["nimi"] = (string?)unit["name"]?["fi"],
                        ["osoite"] = (string?)unit["street_address"]?["fi"]
                    },
                    ["geometry"] = location.DeepClone()
                });
            }
            if (root["next"] == null)
                return new JsonObject { ["type"] = "FeatureCollection", ["features"] = features }.ToJsonString();
        }
        throw new FormatException($"Service Map returned more than {maxPages} pages");
    }

    // ─── GML2 → GeoJSON ──────────────────────────────────────────────────────

    public static string Gml2ToGeoJson(string xml)
    {
        var root = XDocument.Parse(xml).Root!;
        if (root.Name.LocalName != "FeatureCollection")
            throw new FormatException($"WFS returned <{root.Name.LocalName}> instead of a FeatureCollection");

        var features = new JsonArray();
        foreach (var feature in root.Elements().Where(e => e.Name.LocalName == "featureMember")
                                    .SelectMany(m => m.Elements()))
        {
            var properties = new JsonObject();
            JsonNode? geometry = null;

            foreach (var prop in feature.Elements())
            {
                if (!prop.HasElements)
                    properties[prop.Name.LocalName] = prop.Value;
                else if (prop.Name.LocalName != "boundedBy")
                    geometry ??= ToGeometry(prop.Elements().First());
            }

            if (geometry != null)
                features.Add(new JsonObject
                {
                    ["type"] = "Feature", ["properties"] = properties, ["geometry"] = geometry
                });
        }

        return new JsonObject { ["type"] = "FeatureCollection", ["features"] = features }.ToJsonString();
    }

    private static JsonObject? ToGeometry(XElement g) => g.Name.LocalName switch
    {
        "Point"           => Geometry("Point", Coordinates(g)[0]!.DeepClone()),
        "LineString"      => Geometry("LineString", Coordinates(g)),
        "Polygon"         => Geometry("Polygon", Rings(g)),
        "MultiPoint"      => Geometry("MultiPoint", Members(g, "Point", p => Coordinates(p)[0]!.DeepClone())),
        "MultiLineString" => Geometry("MultiLineString", Members(g, "LineString", Coordinates)),
        "MultiPolygon"    => Geometry("MultiPolygon", Members(g, "Polygon", Rings)),
        _ => null // unsupported geometry: skip the feature
    };

    private static JsonObject Geometry(string type, JsonNode coordinates) =>
        new() { ["type"] = type, ["coordinates"] = coordinates };

    private static JsonArray Members(XElement g, string name, Func<XElement, JsonNode> convert) =>
        new(g.Descendants().Where(e => e.Name.LocalName == name).Select(convert).ToArray());

    // Outer ring must come first in GeoJSON
    private static JsonArray Rings(XElement polygon) =>
        new(polygon.Elements()
            .Where(e => e.Name.LocalName is "outerBoundaryIs" or "innerBoundaryIs")
            .OrderBy(e => e.Name.LocalName == "outerBoundaryIs" ? 0 : 1)
            .Select(b => (JsonNode)Coordinates(b)).ToArray());

    /// <summary>Parses "lon,lat[,z] lon,lat[,z] ...".</summary>
    private static JsonArray Coordinates(XElement g)
    {
        var text = g.Descendants().First(e => e.Name.LocalName == "coordinates").Value;
        return new(text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Select(pair =>
        {
            var p = pair.Split(',');
            return (JsonNode)new JsonArray(
                double.Parse(p[0], CultureInfo.InvariantCulture),
                double.Parse(p[1], CultureInfo.InvariantCulture));
        }).ToArray());
    }
}
