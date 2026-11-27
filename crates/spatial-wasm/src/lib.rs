//! Operation-only WASM facade for `atlas-spatial`. No browser or I/O dependencies.

use atlas_spatial::buffer::{bounded_quadrant_steps, buffer_and_dissolve, buffer_geometry};
use atlas_spatial::checks::{check_polygons, validate_authored_polygon};
use atlas_spatial::fields::{
    compute_density_field, compute_distance_field, extract_contour_bands, extract_contour_lines,
};
use atlas_spatial::geo::{self, Contains, Intersects};
use atlas_spatial::geojson_io::{
    multipolygon_to_geojson, polygon_to_geojson, Bounds, GeoJsonGeometry,
};
use atlas_spatial::grid::{build_grid, GridShape};
use atlas_spatial::index::{SpatialIndex, SpatialPredicate};
use atlas_spatial::measure::{
    closest_point_on_geometry, convex_hull_geometries, measure_geometry, representative_point,
    spherical_area_m2, vertex_centroid,
};
use atlas_spatial::overlay::{
    balanced_union, clip_geometry_by_mask, covers_bounds, overlay_dissolved,
    overlay_preserve_attributes, OverlayMode,
};
use serde::Serialize;
use wasm_bindgen::prelude::*;

fn js_err(msg: impl ToString) -> JsValue {
    JsValue::from_str(&msg.to_string())
}

fn parse_geoms(json: &str) -> Result<Vec<geo::Geometry<f64>>, JsValue> {
    let raw: Vec<GeoJsonGeometry> = serde_json::from_str(json).map_err(js_err)?;
    raw.iter()
        .map(|g| g.to_geo().map_err(js_err))
        .collect()
}

fn parse_multipolys(json: &str) -> Result<Vec<geo::MultiPolygon<f64>>, JsValue> {
    let raw: Vec<GeoJsonGeometry> = serde_json::from_str(json).map_err(js_err)?;
    raw.iter()
        .map(|g| g.to_multipolygon().map_err(js_err))
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PolygonAreaOutput {
    geometry: Option<GeoJsonGeometry>,
    area_m2: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    clamped: Option<bool>,
}

#[wasm_bindgen]
pub fn measure_batch(geoms_json: &str) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let results: Vec<_> = geoms.iter().map(measure_geometry).collect();
    serde_json::to_string(&results).map_err(js_err)
}

#[wasm_bindgen]
pub fn points_batch(geoms_json: &str, mode: &str) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let use_centroid = mode == "centroid";
    let pts: Vec<Option<[f64; 2]>> = geoms
        .iter()
        .map(|g| {
            if use_centroid {
                vertex_centroid(g)
            } else {
                representative_point(g)
            }
        })
        .collect();
    serde_json::to_string(&pts).map_err(js_err)
}

#[wasm_bindgen]
pub fn bounded_buffer_steps(radius_m: f64, tolerance_m: f64) -> Result<u32, JsValue> {
    let (steps, _) = bounded_quadrant_steps(radius_m, tolerance_m).map_err(js_err)?;
    Ok(steps as u32)
}

#[wasm_bindgen]
pub fn buffer_batch(geoms_json: &str, radius_m: f64, quadrant_steps: u32) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let mut out = Vec::with_capacity(geoms.len());
    for g in &geoms {
        let mp = buffer_geometry(g, radius_m, quadrant_steps as usize).map_err(js_err)?;
        out.push(multipolygon_to_geojson(&mp));
    }
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn buffer_dissolve(geoms_json: &str, radius_m: f64, tolerance_m: f64) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let (mp, clamped) = buffer_and_dissolve(&geoms, radius_m, tolerance_m).map_err(js_err)?;
    let area_m2 = spherical_area_m2(&geo::Geometry::MultiPolygon(mp.clone()));
    let out = PolygonAreaOutput {
        geometry: multipolygon_to_geojson(&mp),
        area_m2,
        clamped: Some(clamped),
    };
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn dissolve_polygons(polys_json: &str) -> Result<String, JsValue> {
    let polys = parse_multipolys(polys_json)?;
    let mp = balanced_union(polys);
    let area_m2 = spherical_area_m2(&geo::Geometry::MultiPolygon(mp.clone()));
    let out = PolygonAreaOutput {
        geometry: multipolygon_to_geojson(&mp),
        area_m2,
        clamped: None,
    };
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn overlay_op(source_json: &str, target_json: &str, mode: &str) -> Result<String, JsValue> {
    let sources = parse_multipolys(source_json)?;
    let targets = parse_multipolys(target_json)?;
    let op_mode = OverlayMode::parse(mode).map_err(js_err)?;
    let mp = overlay_dissolved(sources, targets, op_mode);
    let area_m2 = spherical_area_m2(&geo::Geometry::MultiPolygon(mp.clone()));
    let out = PolygonAreaOutput {
        geometry: multipolygon_to_geojson(&mp),
        area_m2,
        clamped: None,
    };
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn overlay_preserve(
    source_json: &str,
    target_json: &str,
    mode: &str,
) -> Result<String, JsValue> {
    let sources = parse_multipolys(source_json)?;
    let targets = parse_multipolys(target_json)?;
    let op_mode = OverlayMode::parse(mode).map_err(js_err)?;
    let pieces = overlay_preserve_attributes(&sources, &targets, op_mode).map_err(js_err)?;
    serde_json::to_string(&pieces).map_err(js_err)
}

#[wasm_bindgen]
pub fn clip_batch(source_json: &str, mask_polys_json: &str) -> Result<String, JsValue> {
    let sources = parse_geoms(source_json)?;
    let masks = parse_multipolys(mask_polys_json)?;
    let mask = balanced_union(masks);
    let out: Vec<Option<GeoJsonGeometry>> = sources
        .iter()
        .map(|g| clip_geometry_by_mask(g, &mask).and_then(|c| GeoJsonGeometry::from_geo(&c)))
        .collect();
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn convex_hull_batch(geoms_json: &str) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let out = match convex_hull_geometries(&geoms) {
        Some(poly) => {
            let area_m2 = spherical_area_m2(&geo::Geometry::Polygon(poly.clone()));
            PolygonAreaOutput {
                geometry: polygon_to_geojson(&poly),
                area_m2,
                clamped: None,
            }
        }
        None => PolygonAreaOutput {
            geometry: None,
            area_m2: 0.0,
            clamped: None,
        },
    };
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn grid_aggregate(
    geoms_json: &str,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    cell_meters: f64,
    mode: &str,
    sparse: bool,
) -> Result<String, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    let shape = GridShape::parse(mode).map_err(js_err)?;
    let out = build_grid(&geoms, [west, south, east, north], cell_meters, shape, sparse)
        .map_err(js_err)?;
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn distance_field(
    geoms_json: &str,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    nx: u32,
    ny: u32,
) -> Result<Vec<f64>, JsValue> {
    let geoms = parse_geoms(geoms_json)?;
    Ok(compute_distance_field(
        &geoms,
        [west, south, east, north],
        nx as usize,
        ny as usize,
    ))
}

#[wasm_bindgen]
pub fn density_field(
    points_xyw: &[f64],
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    nx: u32,
    ny: u32,
    bandwidth_m: f64,
) -> Vec<f64> {
    compute_density_field(
        points_xyw,
        [west, south, east, north],
        nx as usize,
        ny as usize,
        bandwidth_m,
    )
}

#[wasm_bindgen]
pub fn contour_bands(
    values: &[f64],
    nx: u32,
    ny: u32,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    thresholds: &[f64],
) -> Result<String, JsValue> {
    let out = extract_contour_bands(
        values,
        nx as usize,
        ny as usize,
        [west, south, east, north],
        thresholds,
    );
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn contour_lines(
    values: &[f64],
    nx: u32,
    ny: u32,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    thresholds: &[f64],
) -> Result<String, JsValue> {
    let out = extract_contour_lines(
        values,
        nx as usize,
        ny as usize,
        [west, south, east, north],
        thresholds,
    );
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn validate_polygon_rings(rings_json: &str) -> Result<String, JsValue> {
    let rings: Vec<Vec<[f64; 2]>> = serde_json::from_str(rings_json).map_err(js_err)?;
    let poly = validate_authored_polygon(&rings).map_err(js_err)?;
    let area_m2 = spherical_area_m2(&geo::Geometry::Polygon(poly.clone()));
    let out = PolygonAreaOutput {
        geometry: polygon_to_geojson(&poly),
        area_m2,
        clamped: None,
    };
    serde_json::to_string(&out).map_err(js_err)
}

#[wasm_bindgen]
pub fn check_polygons_batch(
    shapes_json: &str,
    disjoint: bool,
    bounds_json: &str,
    mask_json: &str,
    tolerance_m2: f64,
) -> Result<String, JsValue> {
    let shapes = parse_multipolys(shapes_json)?;
    let bounds: Option<Bounds> = if bounds_json.is_empty() || bounds_json == "null" {
        None
    } else {
        Some(serde_json::from_str(bounds_json).map_err(js_err)?)
    };
    let mask_vec: Option<Vec<geo::MultiPolygon<f64>>> =
        if mask_json.is_empty() || mask_json == "null" {
            None
        } else {
            Some(parse_multipolys(mask_json)?)
        };
    let report = check_polygons(
        &shapes,
        disjoint,
        bounds,
        mask_vec.as_deref(),
        tolerance_m2,
    )
    .map_err(js_err)?;
    serde_json::to_string(&report).map_err(js_err)
}

#[wasm_bindgen]
pub fn covers_bounds_json(
    regions_json: &str,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
) -> Result<bool, JsValue> {
    let regions = parse_multipolys(regions_json)?;
    Ok(covers_bounds(regions, [west, south, east, north]))
}

#[wasm_bindgen]
pub fn spherical_area_json(geom_json: &str) -> Result<f64, JsValue> {
    let raw: GeoJsonGeometry = serde_json::from_str(geom_json).map_err(js_err)?;
    let g = raw.to_geo().map_err(js_err)?;
    Ok(spherical_area_m2(&g))
}

#[wasm_bindgen]
pub fn geometries_intersect(a_json: &str, b_json: &str) -> Result<bool, JsValue> {
    let a: GeoJsonGeometry = serde_json::from_str(a_json).map_err(js_err)?;
    let b: GeoJsonGeometry = serde_json::from_str(b_json).map_err(js_err)?;
    let ga = a.to_geo().map_err(js_err)?;
    let gb = b.to_geo().map_err(js_err)?;
    Ok(ga.intersects(&gb))
}

#[wasm_bindgen]
pub fn point_in_polygon_json(lon: f64, lat: f64, poly_json: &str) -> Result<bool, JsValue> {
    let p: GeoJsonGeometry = serde_json::from_str(poly_json).map_err(js_err)?;
    let mp = p.to_multipolygon().map_err(js_err)?;
    Ok(mp.intersects(&geo::Point::new(lon, lat)))
}

#[wasm_bindgen]
pub fn point_in_polygon_strict_json(lon: f64, lat: f64, poly_json: &str) -> Result<bool, JsValue> {
    let p: GeoJsonGeometry = serde_json::from_str(poly_json).map_err(js_err)?;
    let mp = p.to_multipolygon().map_err(js_err)?;
    Ok(mp.contains(&geo::Point::new(lon, lat)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClosestPointOutput {
    distance_m: f64,
    point: [f64; 2],
}

#[wasm_bindgen]
pub fn closest_point_json(lon: f64, lat: f64, geom_json: &str) -> Result<String, JsValue> {
    let raw: GeoJsonGeometry = serde_json::from_str(geom_json).map_err(js_err)?;
    let g = raw.to_geo().map_err(js_err)?;
    let (distance_m, point) = closest_point_on_geometry([lon, lat], &g);
    serde_json::to_string(&ClosestPointOutput { distance_m, point }).map_err(js_err)
}

#[wasm_bindgen]
pub struct WasmSpatialIndex {
    inner: SpatialIndex,
}

#[wasm_bindgen]
impl WasmSpatialIndex {
    #[wasm_bindgen(constructor)]
    pub fn new(geoms_json: &str, ids_json: &str) -> Result<WasmSpatialIndex, JsValue> {
        let geoms = parse_geoms(geoms_json)?;
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_err)?;
        Ok(Self {
            inner: SpatialIndex::build(geoms, ids),
        })
    }

    pub fn len(&self) -> u32 {
        self.inner.len() as u32
    }

    pub fn query_bounds(&self, west: f64, south: f64, east: f64, north: f64) -> Vec<u32> {
        self.inner
            .query_bounds([west, south, east, north])
            .into_iter()
            .map(|i| i as u32)
            .collect()
    }

    pub fn query_intersecting(&self, region_json: &str) -> Result<Vec<u32>, JsValue> {
        let raw: GeoJsonGeometry = serde_json::from_str(region_json).map_err(js_err)?;
        let region = raw.to_geo().map_err(js_err)?;
        Ok(self
            .inner
            .query_intersecting(&region)
            .into_iter()
            .map(|i| i as u32)
            .collect())
    }

    pub fn knn_batch(
        &self,
        sources_json: &str,
        source_ids_json: &str,
        k: u32,
        max_distance_m: f64,
        exclude_same_id: bool,
    ) -> Result<String, JsValue> {
        let sources = parse_geoms(sources_json)?;
        let source_ids: Vec<String> = serde_json::from_str(source_ids_json).map_err(js_err)?;
        let results = self.inner.knn_batch(
            &sources,
            &source_ids,
            k as usize,
            max_distance_m,
            exclude_same_id,
        );
        serde_json::to_string(&results).map_err(js_err)
    }

    pub fn spatial_join(
        &self,
        sources_json: &str,
        source_ids_json: &str,
        predicate: &str,
        distance_m: f64,
        exclude_same_id: bool,
    ) -> Result<String, JsValue> {
        let sources = parse_geoms(sources_json)?;
        let source_ids: Vec<String> = serde_json::from_str(source_ids_json).map_err(js_err)?;
        let pred = SpatialPredicate::parse(predicate).map_err(js_err)?;
        let res = self
            .inner
            .spatial_join(&sources, &source_ids, pred, distance_m, exclude_same_id)
            .map_err(js_err)?;
        serde_json::to_string(&res).map_err(js_err)
    }

    pub fn spatial_filter(
        &self,
        sources_json: &str,
        source_ids_json: &str,
        predicate: &str,
        distance_m: f64,
        exclude_same_id: bool,
        invert: bool,
    ) -> Result<String, JsValue> {
        let sources = parse_geoms(sources_json)?;
        let source_ids: Vec<String> = serde_json::from_str(source_ids_json).map_err(js_err)?;
        let pred = SpatialPredicate::parse(predicate).map_err(js_err)?;
        let res = self
            .inner
            .spatial_filter(
                &sources,
                &source_ids,
                pred,
                distance_m,
                exclude_same_id,
                invert,
            )
            .map_err(js_err)?;
        serde_json::to_string(&res).map_err(js_err)
    }
}
