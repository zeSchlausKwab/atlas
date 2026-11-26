use std::collections::BTreeMap;
use std::f64::consts::PI;

use geo::algorithm::orient::{Direction, Orient};
use geo::{Coord, Geometry, LineString, Polygon};
use serde::Serialize;

use crate::geojson_io::{polygon_to_geojson, rect_polygon, Bounds, GeoJsonGeometry};
use crate::measure::{polygon_area_m2, representative_point, EARTH_RADIUS_M};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GridShape {
    Rect,
    Hex,
}

impl GridShape {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "" | "rect" | "square" => Ok(GridShape::Rect),
            "hex" | "hexagon" => Ok(GridShape::Hex),
            _ => Err(format!("Unknown grid mode: {s}")),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GridCell {
    pub id: String,
    pub geometry: GeoJsonGeometry,
    pub feature_indices: Vec<usize>,
    pub area_m2: f64,
    pub density_per_km2: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GridOutput {
    pub cells: Vec<GridCell>,
    pub assigned: usize,
    pub outside: usize,
    pub columns: usize,
    pub rows: usize,
    pub sparse: bool,
    pub shape: String,
}

/// Axial cube rounding for O(1) pointy-top hexagonal bin lookup.
#[inline]
fn axial_round(qf: f64, rf: f64) -> (i64, i64) {
    let sf = -qf - rf;
    let mut q = qf.round();
    let mut r = rf.round();
    let s = sf.round();

    let dq = (q - qf).abs();
    let dr = (r - rf).abs();
    let ds = (s - sf).abs();

    if dq > dr && dq > ds {
        q = -r - s;
    } else if dr > ds {
        r = -q - s;
    }
    (q as i64, r as i64)
}

fn hex_polygon(
    q: i64,
    r: i64,
    hex_radius_m: f64,
    lon0: f64,
    lat0: f64,
    mx: f64,
    my: f64,
) -> Polygon<f64> {
    let sqrt3 = 3.0_f64.sqrt();
    let cx = hex_radius_m * (sqrt3 * (q as f64) + (sqrt3 * 0.5) * (r as f64));
    let cy = hex_radius_m * (1.5 * (r as f64));
    let mut ring = Vec::with_capacity(7);
    for i in 0..6 {
        // Pointy-top vertices at 30°, 90°, 150°, 210°, 270°, 330°
        let angle = (60.0 * (i as f64) + 30.0).to_radians();
        let vx = cx + hex_radius_m * angle.cos();
        let vy = cy + hex_radius_m * angle.sin();
        ring.push(Coord {
            x: lon0 + vx / mx,
            y: (lat0 + vy / my).clamp(-85.0, 85.0),
        });
    }
    ring.push(ring[0]);
    Polygon::new(LineString::new(ring), vec![]).orient(Direction::Default)
}

/// Computes rectangular or hexagonal grids with optional sparse mode (omitting empty cells).
pub fn build_grid(
    geometries: &[Geometry<f64>],
    bounds: Bounds,
    cell_meters: f64,
    shape: GridShape,
    sparse: bool,
) -> Result<GridOutput, String> {
    if !cell_meters.is_finite() || cell_meters <= 0.0 {
        return Err("cellMeters must be a positive finite number".into());
    }
    let mid_lat = (bounds[1] + bounds[3]) * 0.5;
    let mid_lon = (bounds[0] + bounds[2]) * 0.5;
    let lat_rad = mid_lat.to_radians();
    let dy = ((cell_meters / EARTH_RADIUS_M) * 180.0) / PI;
    let dx = dy / lat_rad.cos();

    match shape {
        GridShape::Rect => {
            let cols_f = ((bounds[2] - bounds[0]) / dx).ceil();
            let rows_f = ((bounds[3] - bounds[1]) / dy).ceil();
            if !cols_f.is_finite() || !rows_f.is_finite() || cols_f <= 0.0 || rows_f <= 0.0 {
                return Err("Grid dimensions exceed numeric precision".into());
            }
            let total_f = cols_f * rows_f;
            if !total_f.is_finite() || total_f > (1u64 << 53) as f64 {
                return Err("Grid dimensions exceed numeric precision".into());
            }
            let cols = cols_f as usize;
            let rows = rows_f as usize;

            let mut buckets: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
            let mut outside = 0usize;
            for (i, g) in geometries.iter().enumerate() {
                let Some(p) = representative_point(g) else {
                    outside += 1;
                    continue;
                };
                if p[0] < bounds[0] || p[0] > bounds[2] || p[1] < bounds[1] || p[1] > bounds[3] {
                    outside += 1;
                } else {
                    let x = (((p[0] - bounds[0]) / dx).floor() as isize)
                        .clamp(0, (cols - 1) as isize) as usize;
                    let y = (((p[1] - bounds[1]) / dy).floor() as isize)
                        .clamp(0, (rows - 1) as isize) as usize;
                    buckets.entry((y, x)).or_default().push(i);
                }
            }

            let mut cells = Vec::new();
            if sparse {
                cells.reserve(buckets.len());
                for ((y, x), ids) in buckets {
                    let cell_poly = rect_polygon([
                        bounds[0] + (x as f64) * dx,
                        bounds[1] + (y as f64) * dy,
                        bounds[2].min(bounds[0] + ((x + 1) as f64) * dx),
                        bounds[3].min(bounds[1] + ((y + 1) as f64) * dy),
                    ]);
                    let area_m2 = polygon_area_m2(&cell_poly);
                    let density = if area_m2 > 0.0 {
                        (ids.len() as f64) / (area_m2 / 1e6)
                    } else {
                        0.0
                    };
                    if let Some(geometry) = polygon_to_geojson(&cell_poly) {
                        cells.push(GridCell {
                            id: format!("cell-{x}-{y}"),
                            geometry,
                            feature_indices: ids,
                            area_m2,
                            density_per_km2: density,
                        });
                    }
                }
            } else {
                cells.reserve(cols.saturating_mul(rows));
                for y in 0..rows {
                    for x in 0..cols {
                        let cell_poly = rect_polygon([
                            bounds[0] + (x as f64) * dx,
                            bounds[1] + (y as f64) * dy,
                            bounds[2].min(bounds[0] + ((x + 1) as f64) * dx),
                            bounds[3].min(bounds[1] + ((y + 1) as f64) * dy),
                        ]);
                        let ids = buckets.remove(&(y, x)).unwrap_or_default();
                        let area_m2 = polygon_area_m2(&cell_poly);
                        let density = if area_m2 > 0.0 {
                            (ids.len() as f64) / (area_m2 / 1e6)
                        } else {
                            0.0
                        };
                        if let Some(geometry) = polygon_to_geojson(&cell_poly) {
                            cells.push(GridCell {
                                id: format!("cell-{x}-{y}"),
                                geometry,
                                feature_indices: ids,
                                area_m2,
                                density_per_km2: density,
                            });
                        }
                    }
                }
            }

            Ok(GridOutput {
                cells,
                assigned: geometries.len() - outside,
                outside,
                columns: cols,
                rows,
                sparse,
                shape: "rect".into(),
            })
        }
        GridShape::Hex => {
            // Pointy-top hexagons where center-to-center spacing = cell_meters
            // => circumradius R = cell_meters / sqrt(3)
            let sqrt3 = 3.0_f64.sqrt();
            let hex_radius = cell_meters / sqrt3;
            let my = EARTH_RADIUS_M * (PI / 180.0);
            let mx = my * lat_rad.cos();

            let width_m = (bounds[2] - bounds[0]) * mx;
            let height_m = (bounds[3] - bounds[1]) * my;
            let cols = (width_m / cell_meters).ceil().max(1.0) as usize;
            let rows = (height_m / (1.5 * hex_radius)).ceil().max(1.0) as usize;

            let mut buckets: BTreeMap<(i64, i64), Vec<usize>> = BTreeMap::new();
            let mut outside = 0usize;

            for (i, g) in geometries.iter().enumerate() {
                let Some(p) = representative_point(g) else {
                    outside += 1;
                    continue;
                };
                if p[0] < bounds[0] || p[0] > bounds[2] || p[1] < bounds[1] || p[1] > bounds[3] {
                    outside += 1;
                } else {
                    let px = (p[0] - mid_lon) * mx;
                    let py = (p[1] - mid_lat) * my;
                    let qf = ((sqrt3 / 3.0) * px - (1.0 / 3.0) * py) / hex_radius;
                    let rf = ((2.0 / 3.0) * py) / hex_radius;
                    let (q, r) = axial_round(qf, rf);
                    buckets.entry((r, q)).or_default().push(i);
                }
            }

            let mut cells = Vec::new();
            if sparse {
                cells.reserve(buckets.len());
                for ((r, q), ids) in buckets {
                    let poly = hex_polygon(q, r, hex_radius, mid_lon, mid_lat, mx, my);
                    let area_m2 = polygon_area_m2(&poly);
                    let density = if area_m2 > 0.0 {
                        (ids.len() as f64) / (area_m2 / 1e6)
                    } else {
                        0.0
                    };
                    if let Some(geometry) = polygon_to_geojson(&poly) {
                        cells.push(GridCell {
                            id: format!("hex-{q}-{r}"),
                            geometry,
                            feature_indices: ids,
                            area_m2,
                            density_per_km2: density,
                        });
                    }
                }
            } else {
                // Dense hex grid covering bounds
                let half_w = width_m * 0.5;
                let half_h = height_m * 0.5;
                let r_min = ((-half_h) / (1.5 * hex_radius)).floor() as i64 - 1;
                let r_max = ((half_h) / (1.5 * hex_radius)).ceil() as i64 + 1;
                for r in r_min..=r_max {
                    let cy = hex_radius * 1.5 * (r as f64);
                    if cy + hex_radius < -half_h || cy - hex_radius > half_h {
                        continue;
                    }
                    let q_offset = (r as f64) * 0.5;
                    let q_min = ((-half_w) / (sqrt3 * hex_radius) - q_offset).floor() as i64 - 1;
                    let q_max = ((half_w) / (sqrt3 * hex_radius) - q_offset).ceil() as i64 + 1;
                    for q in q_min..=q_max {
                        let cx = hex_radius * (sqrt3 * (q as f64) + (sqrt3 * 0.5) * (r as f64));
                        if cx + hex_radius < -half_w || cx - hex_radius > half_w {
                            continue;
                        }
                        let poly = hex_polygon(q, r, hex_radius, mid_lon, mid_lat, mx, my);
                        let ids = buckets.remove(&(r, q)).unwrap_or_default();
                        let area_m2 = polygon_area_m2(&poly);
                        let density = if area_m2 > 0.0 {
                            (ids.len() as f64) / (area_m2 / 1e6)
                        } else {
                            0.0
                        };
                        if let Some(geometry) = polygon_to_geojson(&poly) {
                            cells.push(GridCell {
                                id: format!("hex-{q}-{r}"),
                                geometry,
                                feature_indices: ids,
                                area_m2,
                                density_per_km2: density,
                            });
                        }
                    }
                }
            }

            Ok(GridOutput {
                cells,
                assigned: geometries.len() - outside,
                outside,
                columns: cols,
                rows,
                sparse,
                shape: "hex".into(),
            })
        }
    }
}
