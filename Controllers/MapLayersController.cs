using System.Xml;
using System.Text.Json;
using CityPortal.Services;
using Microsoft.AspNetCore.Mvc;

namespace CityPortal.Controllers;

/// <summary>
/// Serves the tenant's city map layers. The browser can only ask for a layer key
/// from the catalog, never a URL, so this cannot be used as an open proxy.
/// </summary>
[Route("{tenantSlug}/api/map-layers")]
public class MapLayersController : Controller
{
    private readonly TenantResolver _tenantResolver;
    private readonly CityMapLayerService _layers;
    private readonly ILogger<MapLayersController> _logger;

    public MapLayersController(TenantResolver tenantResolver, CityMapLayerService layers,
        ILogger<MapLayersController> logger)
    {
        _tenantResolver = tenantResolver;
        _layers = layers;
        _logger = logger;
    }

    [HttpGet("")]
    public IActionResult List(string tenantSlug)
    {
        var tenant = _tenantResolver.Resolve(tenantSlug);
        if (tenant == null) return NotFound();

        var config = CityMapLayerCatalog.Get(tenant.TenantSlug);
        return Json(new
        {
            center = config?.Center,
            // Loaded directly by the browser as WMS images
            baseMaps = (config?.BaseMaps ?? []).Select(b => new
            {
                b.Key, b.Name, b.Attribution, b.IsAerial, url = b.ServiceUrl, layers = b.LayerName
            }),
            layers = (config?.Layers ?? []).Select(l => new
            {
                l.Key, l.Name, l.Attribution, l.Color, l.MinZoom, l.InfoFields, l.NameField, l.SpacesField,
                l.DetailFields, l.ValueLabels,
                role = l.Role.ToString().ToLowerInvariant(),
                // WMS is loaded directly by the browser, vector layers through this API
                wms = l.Type == CityMapLayerType.Wms ? new { url = l.ServiceUrl, layers = l.LayerName } : null,
                dataUrl = l.Type == CityMapLayerType.Wms
                    ? null : $"/{tenant.TenantSlug}/api/map-layers/{l.Key}/geojson"
            })
        });
    }

    [HttpGet("{key}/geojson")]
    public async Task<IActionResult> GeoJson(string tenantSlug, string key, CancellationToken ct)
    {
        var tenant = _tenantResolver.Resolve(tenantSlug);
        if (tenant == null) return NotFound();

        var layer = CityMapLayerCatalog.Get(tenant.TenantSlug)?.Layers.FirstOrDefault(l => l.Key == key);
        if (layer == null || layer.Type == CityMapLayerType.Wms) return NotFound();

        try
        {
            var geoJson = await _layers.GetGeoJsonAsync(tenant.TenantSlug, layer, ct);
            Response.Headers.CacheControl = "public, max-age=3600"; // open data, same for everyone
            return Content(geoJson, "application/geo+json");
        }
        catch (Exception ex) when (!ct.IsCancellationRequested
            && ex is HttpRequestException or TaskCanceledException or XmlException or JsonException or FormatException)
        {
            _logger.LogWarning(ex, "Map layer {Layer} of tenant {Tenant} could not be loaded", key, tenant.TenantSlug);
            return StatusCode(502, "Kaupungin karttapalvelu ei vastannut.");
        }
    }
}
