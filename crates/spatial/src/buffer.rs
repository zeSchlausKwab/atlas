use std::f64::consts::{FRAC_PI_2, PI};

use geo::algorithm::buffer::{Buffer, BufferStyle, LineCap, LineJoin};
use geo::algorithm::orient::{Direction, Orient};
use geo::{
    BoundingRect, Coord, Geometry, LineString, MapCoords, MultiPolygon, Polygon,
};

use crate::measure::EARTH_RADIUS_M;
use crate::overlay::balanced_union;

/// Hard upper bound on round-join steps per quarter-circle (256 vertices max for a full circle).
/// Prevents unbounded vertex explosion when tolerance << radius.
pub const MIN_QUADRANT_STEPS: usize = 8;
pub const MAX_QUADRANT_STEPS: usize = 64;

/// Computes bounded quarter-circle step count from sagitta tolerance.
pub fn bounded_quadrant_steps(radius_m: f64, tolerance_m: f64) -> Result<(usize, bool), String> {
    if !radius_m.is_finite() || radius_m <= 0.0 {
        return Err("radiusMeters must be a positive finite number".into());
    }
    if !tolerance_m.is_finite() || tolerance_m <= 0.0 {
        return Err("toleranceMeters must be a positive finite number".into());
    }
    let ratio = (tolerance_m / radius_m).min(1.0);
    let cos_val = (1.0 - ratio).clamp(-1.0, 1.0);
    let angle = cos_val.acos();
    if !angle.is_finite() || angle <= 0.0 {
        return Ok((MAX_QUADRANT_STEPS, true));
    }
    let raw = (PI / (4.0 * angle)).ceil();
    if !raw.is_finite() || raw >= MAX_QUADRANT_STEPS as f64 {
        Ok((MAX_QUADRANT_STEPS, raw > MAX_QUADRANT_STEPS as f64))
    } else {
        Ok(((raw as usize).max(MIN_QUADRANT_STEPS), false))
    }
}

/// Spherical Azimuthal Equidistant (AEQD) local tangent-plane projection centered at `(lon0, lat0)`.
/// Radial distances from the center are exact great-circle distances on the sphere `R = 6371008.8 m`.
#[derive(Debug, Clone, Copy)]
struct LocalAeqd {
    lon0: f64,
    lat0: f64,
    sin_lat0: f64,
    cos_lat0: f64,
}

impl LocalAeqd {
    fn new(lon_deg: f64, lat_deg: f64) -> Self {
        let lon0 = lon_deg.to_radians();
        let lat0 = lat_deg.to_radians();
        Self {
            lon0,
            lat0,
            sin_lat0: lat0.sin(),
            cos_lat0: lat0.cos(),
        }
    }

    #[inline]
    fn forward(&self, c: Coord<f64>) -> Coord<f64> {
        let lon = c.x.to_radians();
        let lat = c.y.to_radians();
        let dlon = lon - self.lon0;
        let dlat = lat - self.lat0;
        let sin_lat = lat.sin();
        let cos_lat = lat.cos();
        let s1 = (dlat * 0.5).sin();
        let s2 = (dlon * 0.5).sin();
        let a = s1 * s1 + self.cos_lat0 * cos_lat * s2 * s2;
        let central = 2.0 * a.clamp(0.0, 1.0).sqrt().asin();
        if central < 1e-12 {
            return Coord { x: 0.0, y: 0.0 };
        }
        let k = EARTH_RADIUS_M * central / central.sin();
        let x = k * cos_lat * dlon.sin();
        let y = k * (self.cos_lat0 * sin_lat - self.sin_lat0 * cos_lat * dlon.cos());
        Coord { x, y }
    }

    #[inline]
    fn inverse(&self, c: Coord<f64>) -> Coord<f64> {
        let rho = c.x.hypot(c.y);
        if rho < 1e-12 {
            return Coord {
                x: self.lon0.to_degrees(),
                y: self.lat0.to_degrees(),
            };
        }
        let central = rho / EARTH_RADIUS_M;
        let sin_c = central.sin();
        let cos_c = central.cos();
        let lat = (cos_c * self.sin_lat0 + (c.y * sin_c * self.cos_lat0) / rho)
            .clamp(-1.0, 1.0)
            .asin();
        let lon = self.lon0
            + (c.x * sin_c).atan2(rho * self.cos_lat0 * cos_c - c.y * self.sin_lat0 * sin_c);
        Coord {
            x: lon.to_degrees(),
            y: lat.to_degrees(),
        }
    }
}

/// Generates an exact metric circle around a point in AEQD with `4 * quadrant_steps` vertices.
fn buffer_point_aeqd(lon: f64, lat: f64, radius_m: f64, quadrant_steps: usize) -> Polygon<f64> {
    let proj = LocalAeqd::new(lon, lat);
    let n = quadrant_steps * 4;
    let mut ring = Vec::with_capacity(n + 1);
    for i in 0..n {
        let theta = (i as f64) * (2.0 * PI / n as f64);
        let xy = Coord {
            x: radius_m * theta.cos(),
            y: radius_m * theta.sin(),
        };
        ring.push(proj.inverse(xy));
    }
    if let Some(&first) = ring.first() {
        ring.push(first);
    }
    Polygon::new(LineString::new(ring), vec![]).orient(Direction::Default)
}

/// Buffers a single geometry by `radius_m` metres using local spherical AEQD projection
/// and capped round-join steps per corner (`steps_per_quadrant` clamped to [8, 64]).
pub fn buffer_geometry(
    geom: &Geometry<f64>,
    radius_m: f64,
    quadrant_steps: usize,
) -> Result<MultiPolygon<f64>, String> {
    if !radius_m.is_finite() || radius_m <= 0.0 {
        return Err("distanceMeters must be a positive finite number".into());
    }
    let steps = quadrant_steps.clamp(MIN_QUADRANT_STEPS, MAX_QUADRANT_STEPS);

    match geom {
        Geometry::Point(pt) => Ok(MultiPolygon::new(vec![buffer_point_aeqd(
            pt.x(),
            pt.y(),
            radius_m,
            steps,
        )])),
        Geometry::MultiPoint(mp) => {
            let parts: Vec<MultiPolygon<f64>> = mp
                .0
                .iter()
                .map(|pt| {
                    MultiPolygon::new(vec![buffer_point_aeqd(pt.x(), pt.y(), radius_m, steps)])
                })
                .collect();
            Ok(balanced_union(parts))
        }
        _ => {
            let rect = geom
                .bounding_rect()
                .ok_or_else(|| "Cannot buffer empty geometry".to_string())?;
            let center = rect.center();
            let proj = LocalAeqd::new(center.x, center.y);
            let projected = geom.map_coords(|c| proj.forward(c));
            let join_angle = FRAC_PI_2 / (steps as f64);
            let style = BufferStyle::new(radius_m)
                .line_cap(LineCap::Round(join_angle))
                .line_join(LineJoin::Round(join_angle));

            let buffered_planar = match projected {
                Geometry::LineString(ls) => ls.buffer_with_style(style),
                Geometry::MultiLineString(mls) => mls.buffer_with_style(style),
                Geometry::Polygon(p) => p.orient(Direction::Default).buffer_with_style(style),
                Geometry::MultiPolygon(mp) => {
                    let oriented = MultiPolygon::new(
                        mp.0.into_iter()
                            .map(|p| p.orient(Direction::Default))
                            .collect(),
                    );
                    oriented.buffer_with_style(style)
                }
                _ => return Err("Unsupported geometry for buffer".into()),
            };

            let unprojected = buffered_planar.map_coords(|c| proj.inverse(c));
            let oriented = MultiPolygon::new(
                unprojected
                    .0
                    .into_iter()
                    .map(|p| p.orient(Direction::Default))
                    .collect(),
            );
            Ok(oriented)
        }
    }
}

/// Buffers all geometries and dissolves them with balanced O(N log N) union.
pub fn buffer_and_dissolve(
    geoms: &[Geometry<f64>],
    radius_m: f64,
    tolerance_m: f64,
) -> Result<(MultiPolygon<f64>, bool), String> {
    let (steps, clamped) = bounded_quadrant_steps(radius_m, tolerance_m)?;
    let mut parts = Vec::with_capacity(geoms.len());
    for g in geoms {
        parts.push(buffer_geometry(g, radius_m, steps)?);
    }
    Ok((balanced_union(parts), clamped))
}
