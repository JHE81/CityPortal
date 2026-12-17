using CityPortal.Services;
using Microsoft.AspNetCore.Mvc;

namespace CityPortal.Controllers;

/// <summary>City map: districts, city-run places and parking near them.</summary>
[Route("{tenantSlug}/kartta")]
public class CityMapController : Controller
{
    private readonly TenantResolver _tenantResolver;

    public CityMapController(TenantResolver tenantResolver) => _tenantResolver = tenantResolver;

    [HttpGet("")]
    public IActionResult Index(string tenantSlug)
    {
        var tenant = _tenantResolver.Resolve(tenantSlug);
        if (tenant == null) return NotFound();

        ViewBag.TenantSlug = tenant.TenantSlug;
        ViewBag.TenantName = tenant.TenantName;
        ViewBag.HasPlaygrounds = CityMapLayerCatalog.Get(tenant.TenantSlug)?.Layers
            .Any(l => l.Key == CityMapLayerCatalog.PlaygroundsKey) ?? false;
        return View();
    }
}
