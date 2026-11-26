use geo::{
    ConvexHull, CoordsIter, Geometry, InteriorPoint, Intersects, LineString, MultiPoint, Point,
    Polygon,
};
use serde::Serialize;

/// Mean Earth radius in metres, matching `@turf/distance` and `@turf/length`.
pub const EARTH_RADIUS_M: f64 = 6_371_008.8;
/// WGS84 equatorial Earth radius in metres, matching `@turf/area` (Chamberlain-Duquette).
pub const WGS84_RADIUS_M: f64 = 6_378_137.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasureResult {
    pub area_m2: Option<f64>,
    pub length_m: Option<f64>,
    pub perimeter_m: Option<f64>,
}

#[inline]
pub fn haversine_distance_m(lon1: f64, lat1: f64, lon2: f64, lat2: f64) -> f64 {
    let dlat = (lat2 - lat1).to_radians();
    let dlon = (lon2 - lon1).to_radians();
    let lat1_r = lat1.to_radians();
    let lat2_r = lat2.to_radians();
    let s1 = (dlat * 0.5).sin();
    let s2 = (dlon * 0.5).sin();
    let a = s1 * s1 + lat1_r.cos() * lat2_r.cos() * s2 * s2;
    let c = 2.0 * a.clamp(0.0, 1.0).sqrt().asin();
    EARTH_RADIUS_M * c
}

pub fn linestring_haversine_length_m(ls: &LineString<f64>) -> f64 {
    let mut total = 0.0;
    for w in ls.0.windows(2) {
        total += haversine_distance_m(w[0].x, w[0].y, w[1].x, w[1].y);
    }
    total
}

/// Winding-independent Chamberlain-Duquette ring area in m² (matches `@turf/area`).
pub fn ring_spherical_area_m2(ring: &LineString<f64>) -> f64 {
    let coords = &ring.0;
    let n = coords.len();
    if n < 4 {
        return 0.0;
    }
    // Exclude closing duplicate vertex if present (n_unique vertices)
    let len = if coords.first() == coords.last() {
        n - 1
    } else {
        n
    };
    if len < 3 {
        return 0.0;
    }
    let mut total = 0.0;
    for i in 0..len {
        let p1 = coords[i];
        let p2 = coords[(i + 1) % len];
        let p3 = coords[(i + 2) % len];
        total += (p3.x.to_radians() - p1.x.to_radians()) * p2.y.to_radians().sin();
    }
    (total * WGS84_RADIUS_M * WGS84_RADIUS_M * 0.5).abs()
}

pub fn polygon_area_m2(poly: &Polygon<f64>) -> f64 {
    let ext = ring_spherical_area_m2(poly.exterior());
    let holes: f64 = poly.interiors().iter().map(ring_spherical_area_m2).sum();
    (ext - holes).max(0.0)
}

/// Spherical polygon area (Chamberlain-Duquette, WGS84 radius 6378137 m, holes always subtracted).
pub fn spherical_area_m2(geom: &Geometry<f64>) -> f64 {
    match geom {
        Geometry::Polygon(p) => polygon_area_m2(p),
        Geometry::MultiPolygon(mp) => mp.0.iter().map(polygon_area_m2).sum(),
        _ => 0.0,
    }
}

pub fn measure_geometry(geom: &Geometry<f64>) -> MeasureResult {
    match geom {
        Geometry::Point(_) | Geometry::MultiPoint(_) => MeasureResult {
            area_m2: None,
            length_m: None,
            perimeter_m: None,
        },
        Geometry::LineString(ls) => MeasureResult {
            area_m2: None,
            length_m: Some(linestring_haversine_length_m(ls)),
            perimeter_m: None,
        },
        Geometry::MultiLineString(mls) => {
            let len: f64 = mls.0.iter().map(linestring_haversine_length_m).sum();
            MeasureResult {
                area_m2: None,
                length_m: Some(len),
                perimeter_m: None,
            }
        }
        Geometry::Polygon(p) => {
            let mut perim = linestring_haversine_length_m(p.exterior());
            for h in p.interiors() {
                perim += linestring_haversine_length_m(h);
            }
            MeasureResult {
                area_m2: Some(polygon_area_m2(p)),
                length_m: None,
                perimeter_m: Some(perim),
            }
        }
        Geometry::MultiPolygon(mp) => {
            let mut perim = 0.0;
            for p in &mp.0 {
                perim += linestring_haversine_length_m(p.exterior());
                for h in p.interiors() {
                    perim += linestring_haversine_length_m(h);
                }
            }
            MeasureResult {
                area_m2: Some(mp.0.iter().map(polygon_area_m2).sum()),
                length_m: None,
                perimeter_m: Some(perim),
            }
        }
        _ => MeasureResult {
            area_m2: None,
            length_m: None,
            perimeter_m: None,
        },
    }
}

/// Representative surface point guaranteed on/inside geometry (outside polygon holes).
pub fn representative_point(geom: &Geometry<f64>) -> Option<[f64; 2]> {
    if let Some(pt) = geom.interior_point() {
        return Some([pt.x(), pt.y()]);
    }
    // Fallback to first coordinate if geometry is degenerate
    geom.coords_iter().next().map(|c| [c.x, c.y])
}

/// Vertex-mean centroid matching `@turf/centroid` (may lie outside concave polygons or in holes).
pub fn vertex_centroid(geom: &Geometry<f64>) -> Option<[f64; 2]> {
    let mut sx = 0.0;
    let mut sy = 0.0;
    let mut n = 0usize;
    match geom {
        Geometry::Polygon(p) => {
            // Exclude duplicate closing vertex on each ring to match Turf centroid behavior
            for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                let len = ring.0.len();
                let take = if len > 1 && ring.0.first() == ring.0.last() {
                    len - 1
                } else {
                    len
                };
                for c in &ring.0[..take] {
                    sx += c.x;
                    sy += c.y;
                    n += 1;
                }
            }
        }
        Geometry::MultiPolygon(mp) => {
            for p in &mp.0 {
                for ring in std::iter::once(p.exterior()).chain(p.interiors().iter()) {
                    let len = ring.0.len();
                    let take = if len > 1 && ring.0.first() == ring.0.last() {
                        len - 1
                    } else {
                        len
                    };
                    for c in &ring.0[..take] {
                        sx += c.x;
                        sy += c.y;
                        n += 1;
                    }
                }
            }
        }
        _ => {
            for c in geom.coords_iter() {
                sx += c.x;
                sy += c.y;
                n += 1;
            }
        }
    }
    if n == 0 {
        None
    } else {
        Some([sx / n as f64, sy / n as f64])
    }
}

/// Convex hull of all coordinates in a set of geometries. Returns None for collinear / <3 points.
pub fn convex_hull_geometries(geoms: &[Geometry<f64>]) -> Option<Polygon<f64>> {
    let mut pts = Vec::new();
    for g in geoms {
        for c in g.coords_iter() {
            pts.push(Point::from(c));
        }
    }
    if pts.len() < 3 {
        return None;
    }
    let hull = MultiPoint::new(pts).convex_hull();
    if hull.exterior().0.len() < 4 || polygon_area_m2(&hull) <= 0.0 {
        None
    } else {
        Some(hull)
    }
}

#[inline]
fn lon_lat_to_unit(lon: f64, lat: f64) -> [f64; 3] {
    let lo = lon.to_radians();
    let la = lat.to_radians();
    let cla = la.cos();
    [cla * lo.cos(), cla * lo.sin(), la.sin()]
}

#[inline]
fn unit_to_lon_lat(v: [f64; 3]) -> [f64; 2] {
    let lat = v[2].clamp(-1.0, 1.0).asin().to_degrees();
    let lon = v[1].atan2(v[0]).to_degrees();
    [lon, lat]
}

#[inline]
fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

/// Exact closest point on great-circle minor arc AB to query point P on the unit sphere.
pub fn closest_point_on_spherical_segment(
    p: [f64; 2],
    a: [f64; 2],
    b: [f64; 2],
) -> (f64, [f64; 2]) {
    let pv = lon_lat_to_unit(p[0], p[1]);
    let av = lon_lat_to_unit(a[0], a[1]);
    let bv = lon_lat_to_unit(b[0], b[1]);
    let n = cross3(av, bv);
    let n_len2 = dot3(n, n);
    if n_len2 < 1e-24 {
        let da = haversine_distance_m(p[0], p[1], a[0], a[1]);
        return (da, a);
    }
    let inv_n = 1.0 / n_len2.sqrt();
    let n_hat = [n[0] * inv_n, n[1] * inv_n, n[2] * inv_n];
    let p_dot_n = dot3(pv, n_hat);
    let q = [
        pv[0] - p_dot_n * n_hat[0],
        pv[1] - p_dot_n * n_hat[1],
        pv[2] - p_dot_n * n_hat[2],
    ];
    let q_len2 = dot3(q, q);
    if q_len2 > 1e-24 {
        let inv_q = 1.0 / q_len2.sqrt();
        let q_hat = [q[0] * inv_q, q[1] * inv_q, q[2] * inv_q];
        // Check if q_hat lies on the minor arc from av to bv
        if dot3(cross3(av, q_hat), n) >= 0.0 && dot3(cross3(q_hat, bv), n) >= 0.0 {
            let ll = unit_to_lon_lat(q_hat);
            let d = haversine_distance_m(p[0], p[1], ll[0], ll[1]);
            return (d, ll);
        }
    }
    let da = haversine_distance_m(p[0], p[1], a[0], a[1]);
    let db = haversine_distance_m(p[0], p[1], b[0], b[1]);
    if da <= db {
        (da, a)
    } else {
        (db, b)
    }
}

/// Exact spherical distance and closest point from query [lon, lat] to any geometry.
/// Points inside/on a polygon (excluding holes) return distance 0.0 at p.
pub fn closest_point_on_geometry(p: [f64; 2], geom: &Geometry<f64>) -> (f64, [f64; 2]) {
    let pt = Point::new(p[0], p[1]);
    match geom {
        Geometry::Point(q) => (haversine_distance_m(p[0], p[1], q.x(), q.y()), [q.x(), q.y()]),
        Geometry::MultiPoint(mp) => {
            let mut best_d = f64::INFINITY;
            let mut best_p = p;
            for q in &mp.0 {
                let d = haversine_distance_m(p[0], p[1], q.x(), q.y());
                if d < best_d {
                    best_d = d;
                    best_p = [q.x(), q.y()];
                }
            }
            (best_d, best_p)
        }
        Geometry::LineString(ls) => closest_on_linestring(p, ls),
        Geometry::MultiLineString(mls) => {
            let mut best_d = f64::INFINITY;
            let mut best_p = p;
            for ls in &mls.0 {
                let (d, q) = closest_on_linestring(p, ls);
                if d < best_d {
                    best_d = d;
                    best_p = q;
                }
            }
            (best_d, best_p)
        }
        Geometry::Polygon(poly) => {
            if poly.intersects(&pt) {
                return (0.0, p);
            }
            let (mut best_d, mut best_p) = closest_on_linestring(p, poly.exterior());
            for hole in poly.interiors() {
                let (d, q) = closest_on_linestring(p, hole);
                if d < best_d {
                    best_d = d;
                    best_p = q;
                }
            }
            (best_d, best_p)
        }
        Geometry::MultiPolygon(mp) => {
            if mp.intersects(&pt) {
                return (0.0, p);
            }
            let mut best_d = f64::INFINITY;
            let mut best_p = p;
            for poly in &mp.0 {
                let (d, q) = closest_on_linestring(p, poly.exterior());
                if d < best_d {
                    best_d = d;
                    best_p = q;
                }
                for hole in poly.interiors() {
                    let (dh, qh) = closest_on_linestring(p, hole);
                    if dh < best_d {
                        best_d = dh;
                        best_p = qh;
                    }
                }
            }
            (best_d, best_p)
        }
        _ => (f64::INFINITY, p),
    }
}

fn closest_on_linestring(p: [f64; 2], ls: &LineString<f64>) -> (f64, [f64; 2]) {
    if ls.0.len() == 1 {
        let c = ls.0[0];
        return (haversine_distance_m(p[0], p[1], c.x, c.y), [c.x, c.y]);
    }
    let mut best_d = f64::INFINITY;
    let mut best_p = p;
    for w in ls.0.windows(2) {
        let (d, q) = closest_point_on_spherical_segment(p, [w[0].x, w[0].y], [w[1].x, w[1].y]);
        if d < best_d {
            best_d = d;
            best_p = q;
        }
    }
    (best_d, best_p)
}
