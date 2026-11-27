use geo::algorithm::orient::{Direction, Orient};
use geo::{
    BooleanOps, BoundingRect, Geometry, Intersects, MapCoordsInPlace, MultiLineString, MultiPoint,
    MultiPolygon, Rect,
};
use rstar::{RTree, RTreeObject, AABB};
use serde::Serialize;

use crate::geojson_io::{
    multipolygon_to_geojson, rect_polygon, Bounds, GeoJsonGeometry,
};
use crate::measure::spherical_area_m2;

/// Clamps output coordinates to exact mathematical bounding-box limits so fixed-point
/// `i_overlay` rounding (~1e-9) never pushes clipped vertices outside input bounds.
fn clamp_multipolygon(mut mp: MultiPolygon<f64>, limit: Rect<f64>) -> MultiPolygon<f64> {
    let min = limit.min();
    let max = limit.max();
    mp.map_coords_in_place(|c| geo::Coord {
        x: c.x.clamp(min.x, max.x),
        y: c.y.clamp(min.y, max.y),
    });
    mp
}

fn clamp_geometry(mut geom: Geometry<f64>, limit: Rect<f64>) -> Geometry<f64> {
    let min = limit.min();
    let max = limit.max();
    geom.map_coords_in_place(|c| geo::Coord {
        x: c.x.clamp(min.x, max.x),
        y: c.y.clamp(min.y, max.y),
    });
    geom
}

fn union_rect(a: Option<Rect<f64>>, b: Option<Rect<f64>>) -> Option<Rect<f64>> {
    match (a, b) {
        (Some(ra), Some(rb)) => Some(Rect::new(
            geo::Coord {
                x: ra.min().x.min(rb.min().x),
                y: ra.min().y.min(rb.min().y),
            },
            geo::Coord {
                x: ra.max().x.max(rb.max().x),
                y: ra.max().y.max(rb.max().y),
            },
        )),
        (Some(r), None) | (None, Some(r)) => Some(r),
        (None, None) => None,
    }
}

fn intersect_rect(a: Option<Rect<f64>>, b: Option<Rect<f64>>) -> Option<Rect<f64>> {
    let (ra, rb) = (a?, b?);
    let min_x = ra.min().x.max(rb.min().x);
    let min_y = ra.min().y.max(rb.min().y);
    let max_x = ra.max().x.min(rb.max().x);
    let max_y = ra.max().y.min(rb.max().y);
    if min_x <= max_x && min_y <= max_y {
        Some(Rect::new(
            geo::Coord { x: min_x, y: min_y },
            geo::Coord { x: max_x, y: max_y },
        ))
    } else {
        None
    }
}

/// Spreads lower 16 bits into even bit positions for 2D Morton Z-order sorting.
#[inline]
fn part1by1(mut x: u32) -> u32 {
    x &= 0x0000_ffff;
    x = (x | (x << 8)) & 0x00ff_00ff;
    x = (x | (x << 4)) & 0x0f0f_0f0f;
    x = (x | (x << 2)) & 0x3333_3333;
    x = (x | (x << 1)) & 0x5555_5555;
    x
}

#[inline]
fn morton_key(lon: f64, lat: f64) -> u32 {
    let x = (((lon + 180.0) / 360.0).clamp(0.0, 1.0) * 65535.0) as u32;
    let y = (((lat + 90.0) / 180.0).clamp(0.0, 1.0) * 65535.0) as u32;
    part1by1(x) | (part1by1(y) << 1)
}

/// Balanced-tree O(N log N) cascaded polygon union / dissolve.
/// Spatially sorts inputs by Morton Z-order so overlapping polygons collapse early at the leaves.
pub fn balanced_union(polygons: Vec<MultiPolygon<f64>>) -> MultiPolygon<f64> {
    let mut items: Vec<(u32, MultiPolygon<f64>)> = polygons
        .into_iter()
        .filter(|mp| !mp.0.is_empty())
        .map(|mp| {
            let oriented = MultiPolygon::new(
                mp.0.into_iter()
                    .map(|p| p.orient(Direction::Default))
                    .collect(),
            );
            let key = oriented
                .bounding_rect()
                .map(|r| {
                    let c = r.center();
                    morton_key(c.x, c.y)
                })
                .unwrap_or(0);
            (key, oriented)
        })
        .collect();

    if items.is_empty() {
        return MultiPolygon::new(vec![]);
    }
    if items.len() == 1 {
        return items.pop().unwrap().1;
    }

    let overall_rect = items
        .iter()
        .fold(None, |acc, (_, mp)| union_rect(acc, mp.bounding_rect()));

    // Spatially order polygons so neighboring/overlapping shapes merge first.
    items.sort_unstable_by_key(|(k, _)| *k);
    let mut level: Vec<MultiPolygon<f64>> = items.into_iter().map(|(_, mp)| mp).collect();

    // Balanced radix-2 tree union: O(log N) depth, keeping intermediate shapes compact.
    while level.len() > 1 {
        let mut next = Vec::with_capacity(level.len().div_ceil(2));
        let mut iter = level.into_iter();
        while let Some(a) = iter.next() {
            if let Some(b) = iter.next() {
                next.push(a.union(&b));
            } else {
                next.push(a);
            }
        }
        level = next;
    }

    let merged = level.pop().unwrap_or_else(|| MultiPolygon::new(vec![]));
    match overall_rect {
        Some(limit) if !merged.0.is_empty() => clamp_multipolygon(merged, limit),
        _ => merged,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayMode {
    Union,
    Intersection,
    Difference,
}

impl OverlayMode {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "union" => Ok(OverlayMode::Union),
            "intersection" => Ok(OverlayMode::Intersection),
            "difference" => Ok(OverlayMode::Difference),
            _ => Err(format!("Unknown overlay mode: {s}")),
        }
    }
}

/// Dissolves each side with balanced O(N log N) union, then runs the requested boolean op.
pub fn overlay_dissolved(
    source: Vec<MultiPolygon<f64>>,
    target: Vec<MultiPolygon<f64>>,
    mode: OverlayMode,
) -> MultiPolygon<f64> {
    let a = balanced_union(source);
    let b = balanced_union(target);
    let ra = a.bounding_rect();
    let rb = b.bounding_rect();
    match mode {
        OverlayMode::Union => {
            if a.0.is_empty() {
                b
            } else if b.0.is_empty() {
                a
            } else {
                let out = a.union(&b);
                match union_rect(ra, rb) {
                    Some(limit) if !out.0.is_empty() => clamp_multipolygon(out, limit),
                    _ => out,
                }
            }
        }
        OverlayMode::Intersection => {
            if a.0.is_empty() || b.0.is_empty() {
                MultiPolygon::new(vec![])
            } else {
                let out = a.intersection(&b);
                match intersect_rect(ra, rb) {
                    Some(limit) if !out.0.is_empty() => clamp_multipolygon(out, limit),
                    _ => out,
                }
            }
        }
        OverlayMode::Difference => {
            if a.0.is_empty() || b.0.is_empty() {
                a
            } else {
                let out = a.difference(&b);
                match ra {
                    Some(limit) if !out.0.is_empty() => clamp_multipolygon(out, limit),
                    _ => out,
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct IndexedPoly {
    index: usize,
    envelope: AABB<[f64; 2]>,
}

impl RTreeObject for IndexedPoly {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        self.envelope
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPiece {
    pub source_index: usize,
    pub target_index: Option<usize>,
    pub geometry: GeoJsonGeometry,
    pub area_m2: f64,
}

/// Attribute-preserving pairwise polygon intersection or difference backed by an R-tree.
/// - For `Intersection`: emits one piece per overlapping `(source[i], target[j])` pair.
/// - For `Difference`: subtracts the union of all overlapping targets from each `source[i]`.
pub fn overlay_preserve_attributes(
    sources: &[MultiPolygon<f64>],
    targets: &[MultiPolygon<f64>],
    mode: OverlayMode,
) -> Result<Vec<OverlayPiece>, String> {
    let entries: Vec<IndexedPoly> = targets
        .iter()
        .enumerate()
        .filter_map(|(index, mp)| {
            mp.bounding_rect().map(|r| IndexedPoly {
                index,
                envelope: AABB::from_corners([r.min().x, r.min().y], [r.max().x, r.max().y]),
            })
        })
        .collect();
    let tree = RTree::bulk_load(entries);
    let mut pieces = Vec::new();

    match mode {
        OverlayMode::Intersection => {
            for (si, src) in sources.iter().enumerate() {
                let Some(rect) = src.bounding_rect() else {
                    continue;
                };
                let query =
                    AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]);
                let mut candidates: Vec<usize> = tree
                    .locate_in_envelope_intersecting(&query)
                    .map(|e| e.index)
                    .collect();
                candidates.sort_unstable();
                for ti in candidates {
                    let mut inter = src.intersection(&targets[ti]);
                    if !inter.0.is_empty() {
                        if let Some(limit) = intersect_rect(Some(rect), targets[ti].bounding_rect())
                        {
                            inter = clamp_multipolygon(inter, limit);
                        }
                        let area = spherical_area_m2(&Geometry::MultiPolygon(inter.clone()));
                        if area > 0.0 {
                            if let Some(geometry) = multipolygon_to_geojson(&inter) {
                                pieces.push(OverlayPiece {
                                    source_index: si,
                                    target_index: Some(ti),
                                    geometry,
                                    area_m2: area,
                                });
                            }
                        }
                    }
                }
            }
        }
        OverlayMode::Difference => {
            for (si, src) in sources.iter().enumerate() {
                let Some(rect) = src.bounding_rect() else {
                    continue;
                };
                let query =
                    AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]);
                let candidates: Vec<MultiPolygon<f64>> = tree
                    .locate_in_envelope_intersecting(&query)
                    .map(|e| targets[e.index].clone())
                    .collect();
                let mut result = if candidates.is_empty() {
                    src.clone()
                } else {
                    let mask = balanced_union(candidates);
                    src.difference(&mask)
                };
                if !result.0.is_empty() {
                    result = clamp_multipolygon(result, rect);
                    let area = spherical_area_m2(&Geometry::MultiPolygon(result.clone()));
                    if area > 0.0 {
                        if let Some(geometry) = multipolygon_to_geojson(&result) {
                            pieces.push(OverlayPiece {
                                source_index: si,
                                target_index: None,
                                geometry,
                                area_m2: area,
                            });
                        }
                    }
                }
            }
        }
        OverlayMode::Union => {
            return Err("Attribute-preserving overlay supports intersection and difference".into());
        }
    }
    Ok(pieces)
}

/// Clips any geometry (Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon)
/// to an arbitrary MultiPolygon mask (rectangles, concave polygons, polygons with holes, isochrones).
pub fn clip_geometry_by_mask(
    geom: &Geometry<f64>,
    mask: &MultiPolygon<f64>,
) -> Option<Geometry<f64>> {
    if mask.0.is_empty() {
        return None;
    }
    let mask_rect = mask.bounding_rect()?;
    let g_rect = geom.bounding_rect();
    if let Some(r) = g_rect {
        if r.max().x < mask_rect.min().x
            || r.min().x > mask_rect.max().x
            || r.max().y < mask_rect.min().y
            || r.min().y > mask_rect.max().y
        {
            return None;
        }
    }
    let clip_limit = intersect_rect(g_rect, Some(mask_rect)).unwrap_or(mask_rect);

    let out = match geom {
        Geometry::Point(pt) => {
            if mask.intersects(pt) {
                Some(Geometry::Point(*pt))
            } else {
                None
            }
        }
        Geometry::MultiPoint(mp) => {
            let kept: Vec<_> = mp.0.iter().copied().filter(|p| mask.intersects(p)).collect();
            if kept.is_empty() {
                None
            } else {
                Some(Geometry::MultiPoint(MultiPoint::new(kept)))
            }
        }
        Geometry::LineString(ls) => {
            let mls = MultiLineString::new(vec![ls.clone()]);
            let clipped = mask.clip(&mls, false);
            if clipped.0.is_empty() {
                None
            } else if clipped.0.len() == 1 {
                Some(Geometry::LineString(clipped.0.into_iter().next().unwrap()))
            } else {
                Some(Geometry::MultiLineString(clipped))
            }
        }
        Geometry::MultiLineString(mls) => {
            let clipped = mask.clip(mls, false);
            if clipped.0.is_empty() {
                None
            } else if clipped.0.len() == 1 {
                Some(Geometry::LineString(clipped.0.into_iter().next().unwrap()))
            } else {
                Some(Geometry::MultiLineString(clipped))
            }
        }
        Geometry::Polygon(p) => {
            let oriented = p.orient(Direction::Default);
            let clipped = oriented.intersection(mask);
            if clipped.0.is_empty() {
                None
            } else if clipped.0.len() == 1 {
                Some(Geometry::Polygon(clipped.0.into_iter().next().unwrap()))
            } else {
                Some(Geometry::MultiPolygon(clipped))
            }
        }
        Geometry::MultiPolygon(mp) => {
            let oriented = MultiPolygon::new(
                mp.0.iter()
                    .map(|p| p.orient(Direction::Default))
                    .collect(),
            );
            let clipped = oriented.intersection(mask);
            if clipped.0.is_empty() {
                None
            } else if clipped.0.len() == 1 {
                Some(Geometry::Polygon(clipped.0.into_iter().next().unwrap()))
            } else {
                Some(Geometry::MultiPolygon(clipped))
            }
        }
        _ => None,
    };
    out.map(|g| clamp_geometry(g, clip_limit))
}

/// Checks whether the union of `regions` completely covers `bounds`.
pub fn covers_bounds(regions: Vec<MultiPolygon<f64>>, bounds: Bounds) -> bool {
    let target = MultiPolygon::new(vec![rect_polygon(bounds)]);
    if regions.is_empty() {
        return false;
    }
    let unioned = balanced_union(regions);
    let rem = target.difference(&unioned);
    rem.0.is_empty() || spherical_area_m2(&Geometry::MultiPolygon(rem)) <= 1e-6
}
