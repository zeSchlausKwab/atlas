//! Smooth marching-squares reachability contours (isochrones and isodistances).
//! Uses a tight continuous distance-to-network scalar field (no 3x3 dilation / barrier inflation)
//! and bbox-filtered, precomputed-area hole assignment.
use crate::{hash::FastMap, Snap};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum IsochroneUnit {
    #[default]
    Seconds,
    Meters,
}

#[derive(Clone, Copy)]
pub struct Piece {
    pub a: [f64; 2],
    pub b: [f64; 2],
    pub start: f64,
    pub duration: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reachability {
    pub status: &'static str,
    pub start: Snap,
    pub visited: usize,
    pub contours: FeatureCollection,
    pub resolution_meters: f64,
    pub segments: usize,
    pub unit: IsochroneUnit,
}

#[derive(Serialize)]
pub struct FeatureCollection {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub features: Vec<Feature>,
}

#[derive(Serialize)]
pub struct Feature {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub properties: Properties,
    pub geometry: Geometry,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Properties {
    pub seconds: f64,
    pub minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meters: Option<f64>,
    pub unit: IsochroneUnit,
    pub area_km2: f64,
    pub approximate: bool,
}

#[derive(Serialize)]
pub struct Geometry {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub coordinates: Vec<Vec<Vec<[f64; 2]>>>,
}

pub fn build(start: Snap, bands: &[f64], pieces: Vec<Piece>, visited: usize) -> Reachability {
    build_with_unit(start, bands, pieces, visited, IsochroneUnit::Seconds)
}

pub fn build_with_unit(
    start: Snap,
    bands: &[f64],
    pieces: Vec<Piece>,
    visited: usize,
    unit: IsochroneUnit,
) -> Reachability {
    let origin = start.coordinates;
    let scale = [
        111_195.080_233_532_9 * origin[1].to_radians().cos(),
        111_195.080_233_532_9,
    ];
    let project = |p: [f64; 2]| [(p[0] - origin[0]) * scale[0], (p[1] - origin[1]) * scale[1]];
    let max_band = *bands.last().unwrap();
    let min_band = bands[0];
    let mut bounds = [0_f64; 4];
    let clipped: Vec<_> = pieces
        .iter()
        .filter(|p| p.start <= max_band)
        .map(|p| {
            let t = if p.duration <= 0.0 {
                1.0
            } else {
                ((max_band - p.start) / p.duration).clamp(0.0, 1.0)
            };
            let a = project(p.a);
            let full = project(p.b);
            let b = [a[0] + (full[0] - a[0]) * t, a[1] + (full[1] - a[1]) * t];
            for q in [a, b] {
                bounds[0] = bounds[0].min(q[0]);
                bounds[1] = bounds[1].min(q[1]);
                bounds[2] = bounds[2].max(q[0]);
                bounds[3] = bounds[3].max(q[1]);
            }
            (a, b, p.start, p.duration * t)
        })
        .collect();

    let span = (bounds[2] - bounds[0]).max(bounds[3] - bounds[1]);
    let resolution = (span / 350.0).clamp(5.0, 200.0);
    // Keep 3 grid cells of empty border so every contour is strictly closed inside the grid.
    let margin = resolution * 3.0;
    let x0 = bounds[0] - margin;
    let y0 = bounds[1] - margin;
    let gw = ((bounds[2] - bounds[0] + margin * 2.0) / resolution).ceil() as usize + 2;
    let gh = ((bounds[3] - bounds[1] + margin * 2.0) / resolution).ceil() as usize + 2;

    let slope = (min_band * 0.15).min(max_band * 0.05).max(1e-6);
    let r_inner = 0.78 * resolution;
    let r_ramp = 0.35 * resolution;
    let r_splat = 1.45 * resolution;
    let outside_sentinel = max_band * 3.0 + slope * 2.0 + 1.0;

    let mut grid = vec![outside_sentinel; gw * gh];

    // Splat continuous Euclidean distance-to-segment field into nearby grid vertices only.
    for &(a, b, start_cost, duration) in &clipped {
        let min_x = a[0].min(b[0]) - r_splat;
        let max_x = a[0].max(b[0]) + r_splat;
        let min_y = a[1].min(b[1]) - r_splat;
        let max_y = a[1].max(b[1]) + r_splat;
        let gx0 = (((min_x - x0) / resolution).floor().max(1.0) as usize).min(gw - 2);
        let gx1 = (((max_x - x0) / resolution).ceil().max(1.0) as usize).min(gw - 2);
        let gy0 = (((min_y - y0) / resolution).floor().max(1.0) as usize).min(gh - 2);
        let gy1 = (((max_y - y0) / resolution).ceil().max(1.0) as usize).min(gh - 2);

        let abx = b[0] - a[0];
        let aby = b[1] - a[1];
        let ab_len2 = abx * abx + aby * aby;
        let r_splat2 = r_splat * r_splat;

        for gy in gy0..=gy1 {
            let py = y0 + gy as f64 * resolution;
            let row = gy * gw;
            for gx in gx0..=gx1 {
                let px = x0 + gx as f64 * resolution;
                let u = if ab_len2 == 0.0 {
                    0.0
                } else {
                    (((px - a[0]) * abx + (py - a[1]) * aby) / ab_len2).clamp(0.0, 1.0)
                };
                let cx = a[0] + abx * u;
                let cy = a[1] + aby * u;
                let d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
                if d2 > r_splat2 {
                    continue;
                }
                let d = d2.sqrt();
                let c_seg = start_cost + duration * u;
                let val = if d <= r_inner {
                    c_seg + (d / r_inner) * slope
                } else {
                    c_seg + slope + ((d - r_inner) / r_ramp) * (max_band * 1.25 + slope)
                };
                let slot = &mut grid[row + gx];
                if val < *slot {
                    *slot = val;
                }
            }
        }
    }

    let unproject = |p: [f64; 2]| {
        [
            origin[0] + (x0 + p[0] * resolution) / scale[0],
            origin[1] + (y0 + p[1] * resolution) / scale[1],
        ]
    };

    let features = bands
        .iter()
        .map(|&threshold| {
            let rings = marching_squares(&grid, gw, gh, threshold);
            let mut outers: Vec<(Vec<Vec<[f64; 2]>>, f64, [f64; 4])> = Vec::new();
            let mut holes: Vec<(Vec<[f64; 2]>, f64, [f64; 4])> = Vec::new();
            for ring in rings {
                let area = signed_area(&ring);
                if area.abs() < 1e-9 {
                    continue;
                }
                let bbox = ring_bbox(&ring);
                if area > 0.0 {
                    outers.push((vec![ring], area, bbox));
                } else {
                    holes.push((ring, area, bbox));
                }
            }
            // Pre-sort outer polygons by precomputed area ascending so the first bbox+PIP hit
            // is guaranteed to be the tightest enclosing outer polygon.
            outers.sort_by(|a, b| a.1.total_cmp(&b.1));

            let mut net_grid_area = outers.iter().map(|o| o.1).sum::<f64>();
            for (hole, hole_area, hole_bbox) in holes {
                let test_pt = hole[0];
                for (poly, _outer_area, outer_bbox) in &mut outers {
                    if hole_bbox[0] < outer_bbox[0]
                        || hole_bbox[2] > outer_bbox[2]
                        || hole_bbox[1] < outer_bbox[1]
                        || hole_bbox[3] > outer_bbox[3]
                    {
                        continue;
                    }
                    if contains(test_pt, &poly[0]) {
                        poly.push(hole);
                        net_grid_area += hole_area; // hole_area is negative
                        break;
                    }
                }
            }

            let area_km2 = (net_grid_area.max(0.0) * resolution * resolution) / 1e6;
            let polygons: Vec<Vec<Vec<[f64; 2]>>> = outers
                .into_iter()
                .map(|(mut poly, _, _)| {
                    for ring in &mut poly {
                        for p in ring {
                            *p = unproject(*p);
                        }
                    }
                    poly
                })
                .collect();

            let (seconds, minutes, meters) = match unit {
                IsochroneUnit::Seconds => (threshold, threshold / 60.0, None),
                IsochroneUnit::Meters => (0.0, 0.0, Some(threshold)),
            };

            Feature {
                kind: "Feature",
                properties: Properties {
                    seconds,
                    minutes,
                    meters,
                    unit,
                    area_km2,
                    approximate: true,
                },
                geometry: Geometry {
                    kind: "MultiPolygon",
                    coordinates: polygons,
                },
            }
        })
        .collect();

    Reachability {
        status: "reachable",
        start,
        visited,
        contours: FeatureCollection {
            kind: "FeatureCollection",
            features,
        },
        resolution_meters: resolution,
        segments: clipped.len(),
        unit,
    }
}

#[inline]
fn ring_bbox(ring: &[[f64; 2]]) -> [f64; 4] {
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for p in ring {
        if p[0] < b[0] {
            b[0] = p[0];
        }
        if p[1] < b[1] {
            b[1] = p[1];
        }
        if p[0] > b[2] {
            b[2] = p[0];
        }
        if p[1] > b[3] {
            b[3] = p[1];
        }
    }
    b
}

fn signed_area(ring: &[[f64; 2]]) -> f64 {
    ring.windows(2)
        .map(|v| v[0][0] * v[1][1] - v[1][0] * v[0][1])
        .sum::<f64>()
        / 2.0
}

fn contains(p: [f64; 2], ring: &[[f64; 2]]) -> bool {
    let mut inside = false;
    for v in ring.windows(2) {
        let (a, b) = (v[0], v[1]);
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]
        {
            inside = !inside;
        }
    }
    inside
}

#[inline]
fn interp(v0: f64, v1: f64, threshold: f64) -> f64 {
    let denom = v1 - v0;
    if denom.abs() < 1e-12 {
        0.5
    } else {
        ((threshold - v0) / denom).clamp(1e-4, 1.0 - 1e-4)
    }
}

/// Extract closed CCW outer rings (positive area) and CW hole rings (negative area)
/// for `{ p : field(p) <= threshold }` using marching squares with asymptotic saddle decider.
pub(crate) fn marching_squares(
    grid: &[f64],
    gw: usize,
    gh: usize,
    threshold: f64,
) -> Vec<Vec<[f64; 2]>> {
    if gw < 2 || gh < 2 {
        return Vec::new();
    }
    // Unique integer edge IDs:
    // Horizontal edge (x, y) -> (x+1, y): 2 * (y * gw + x)
    // Vertical edge   (x, y) -> (x, y+1): 2 * (y * gw + x) + 1
    let h_edge = |x: usize, y: usize| -> usize { 2 * (y * gw + x) };
    let v_edge = |x: usize, y: usize| -> usize { 2 * (y * gw + x) + 1 };

    let mut next_edge = FastMap::<usize, (usize, [f64; 2])>::default();
    let mut edge_order = Vec::<usize>::new();

    for y in 0..gh - 1 {
        let row0 = y * gw;
        let row1 = (y + 1) * gw;
        for x in 0..gw - 1 {
            let v00 = grid[row0 + x];
            let v10 = grid[row0 + x + 1];
            let v11 = grid[row1 + x + 1];
            let v01 = grid[row1 + x];
            let mask = (u8::from(v00 <= threshold))
                | (u8::from(v10 <= threshold) << 1)
                | (u8::from(v11 <= threshold) << 2)
                | (u8::from(v01 <= threshold) << 3);
            if mask == 0 || mask == 15 {
                continue;
            }
            let xf = x as f64;
            let yf = y as f64;
            let bottom = || (h_edge(x, y), [xf + interp(v00, v10, threshold), yf]);
            let right = || {
                (
                    v_edge(x + 1, y),
                    [xf + 1.0, yf + interp(v10, v11, threshold)],
                )
            };
            let top = || {
                (
                    h_edge(x, y + 1),
                    [xf + interp(v01, v11, threshold), yf + 1.0],
                )
            };
            let left = || (v_edge(x, y), [xf, yf + interp(v00, v01, threshold)]);

            let mut add = |a: (usize, [f64; 2]), b: (usize, [f64; 2])| {
                next_edge.insert(a.0, (b.0, a.1));
                edge_order.push(a.0);
            };

            // Inside (<= threshold) stays strictly on the LEFT of each directed segment a -> b.
            match mask {
                1 => add(bottom(), left()),
                2 => add(right(), bottom()),
                3 => add(right(), left()),
                4 => add(top(), right()),
                5 => {
                    let center = 0.25 * (v00 + v10 + v11 + v01);
                    if center <= threshold {
                        add(top(), left());
                        add(bottom(), right());
                    } else {
                        add(bottom(), left());
                        add(top(), right());
                    }
                }
                6 => add(top(), bottom()),
                7 => add(top(), left()),
                8 => add(left(), top()),
                9 => add(bottom(), top()),
                10 => {
                    let center = 0.25 * (v00 + v10 + v11 + v01);
                    if center <= threshold {
                        add(left(), bottom());
                        add(right(), top());
                    } else {
                        add(right(), bottom());
                        add(left(), top());
                    }
                }
                11 => add(right(), top()),
                12 => add(left(), right()),
                13 => add(bottom(), right()),
                14 => add(left(), bottom()),
                _ => {}
            }
        }
    }

    // Deterministic ring stitching order.
    edge_order.sort_unstable();
    let mut rings = Vec::new();
    for start in edge_order {
        if !next_edge.contains_key(&start) {
            continue;
        }
        let mut ring = Vec::new();
        let mut cur = start;
        while let Some((nxt, pt)) = next_edge.remove(&cur) {
            push_simplified(&mut ring, pt);
            cur = nxt;
            if cur == start {
                break;
            }
        }
        if cur == start && ring.len() >= 3 {
            let first = ring[0];
            ring.push(first);
            rings.push(ring);
        }
    }
    rings
}

#[inline]
fn push_simplified(ring: &mut Vec<[f64; 2]>, pt: [f64; 2]) {
    if let Some(&last) = ring.last() {
        if (last[0] - pt[0]).abs() < 1e-9 && (last[1] - pt[1]).abs() < 1e-9 {
            return;
        }
    }
    if ring.len() >= 2 {
        let a = ring[ring.len() - 2];
        let b = ring[ring.len() - 1];
        let cross = (b[0] - a[0]) * (pt[1] - a[1]) - (b[1] - a[1]) * (pt[0] - a[0]);
        let len = (pt[0] - a[0]).hypot(pt[1] - a[1]);
        if len > 0.0 && (cross.abs() / len) < 1e-4 {
            ring.pop();
        }
    }
    ring.push(pt);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marching_squares_keeps_holes_and_disconnected_components() {
        // 7x7 grid with 1-cell outside border, 5x5 inside ring, and center hole.
        let gw = 7;
        let gh = 7;
        let mut g = vec![10.0; gw * gh];
        for y in 1..6 {
            for x in 1..6 {
                g[y * gw + x] = 0.0;
            }
        }
        g[3 * gw + 3] = 10.0; // hole at center
        let rings = marching_squares(&g, gw, gh, 5.0);
        assert_eq!(rings.len(), 2);
        let mut areas: Vec<f64> = rings.iter().map(|r| signed_area(r)).collect();
        areas.sort_by(|a, b| a.total_cmp(b));
        assert!(areas[0] < 0.0, "expected CW hole ring");
        assert!(areas[1] > 0.0, "expected CCW outer ring");

        // Disconnected diagonal peaks with saddle center above threshold.
        let mut d = vec![10.0; 16];
        d[1 * 4 + 1] = 0.0;
        d[2 * 4 + 2] = 0.0;
        let dr = marching_squares(&d, 4, 4, 2.0);
        assert_eq!(dr.len(), 2);
        assert!(dr.iter().all(|p| signed_area(p) > 0.0));
    }

    #[test]
    fn marching_squares_produces_smooth_diagonal_without_barrier_inflation() {
        // Two parallel north-south streets separated by a 150m river barrier.
        let start = Snap {
            coordinates: [16.0, 48.0],
            distance_meters: 0.0,
            way_id: "way/1".into(),
            segment: 0,
            t: 0.0,
        };
        let r = build(
            start,
            &[60.0, 120.0],
            vec![
                // Diagonal street northeast
                Piece {
                    a: [16.0, 48.0],
                    b: [16.002, 48.002],
                    start: 0.0,
                    duration: 100.0,
                },
                // Separate street ~200m east across barrier
                Piece {
                    a: [16.005, 48.0],
                    b: [16.005, 48.002],
                    start: 20.0,
                    duration: 80.0,
                },
            ],
            4,
        );
        // Outer band must remain 2 disconnected polygons (no 3x3 barrier merge across 200m!).
        let outer = &r.contours.features[1];
        assert_eq!(
            outer.geometry.coordinates.len(),
            2,
            "barrier gap should keep parallel corridors separate"
        );
        // Diagonal corridor must have diagonal (non-axis-aligned) contour segments.
        let has_diagonal = outer.geometry.coordinates.iter().any(|poly| {
            poly[0].windows(2).any(|w| {
                let dx = (w[1][0] - w[0][0]).abs();
                let dy = (w[1][1] - w[0][1]).abs();
                dx > 1e-6 && dy > 1e-6
            })
        });
        assert!(has_diagonal, "expected smooth diagonal marching-squares edges");
    }

    #[test]
    fn bands_are_nested_clip_partial_edges_and_support_isodistance() {
        let a = [16.0, 48.0];
        let b = [16.01, 48.0];
        let snap = Snap {
            coordinates: a,
            distance_meters: 0.0,
            way_id: "way/1".into(),
            segment: 0,
            t: 0.0,
        };
        let r = build(
            snap.clone(),
            &[60.0, 120.0],
            vec![Piece {
                a,
                b,
                start: 0.0,
                duration: 300.0,
            }],
            2,
        );
        assert_eq!(r.contours.features.len(), 2);
        assert!(
            r.contours.features[1].properties.area_km2
                > r.contours.features[0].properties.area_km2
        );
        let max = r.contours.features[1]
            .geometry
            .coordinates
            .iter()
            .flatten()
            .flatten()
            .map(|p| p[0])
            .fold(0.0, f64::max);
        assert!(max < 16.007);
        assert!(crate::distance(a, b) > 500.0);

        let dist = build_with_unit(
            snap,
            &[150.0, 400.0],
            vec![Piece {
                a,
                b,
                start: 0.0,
                duration: crate::distance(a, b),
            }],
            2,
            IsochroneUnit::Meters,
        );
        assert_eq!(dist.unit, IsochroneUnit::Meters);
        assert_eq!(dist.contours.features[0].properties.meters, Some(150.0));
        assert_eq!(dist.contours.features[1].properties.meters, Some(400.0));
        assert!(
            dist.contours.features[1].properties.area_km2
                > dist.contours.features[0].properties.area_km2
        );
    }
}
