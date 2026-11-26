use geo::algorithm::orient::{Direction, Orient};
use geo::{BooleanOps, BoundingRect, Geometry, Intersects, MultiLineString, MultiPoint, MultiPolygon};
use rstar::{RTree, RTreeObject, AABB};
use serde::Serialize;

use crate::geojson_io::{
    multipolygon_to_geojson, rect_polygon, Bounds, GeoJsonGeometry,
};
use crate::measure::spherical_area_m2;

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

    level.pop().unwrap_or_else(|| MultiPolygon::new(vec![]))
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
    match mode {
        OverlayMode::Union => {
            if a.0.is_empty() {
                b
            } else if b.0.is_empty() {
                a
            } else {
                a.union(&b)
            }
        }
        OverlayMode::Intersection => {
            if a.0.is_empty() || b.0.is_empty() {
                MultiPolygon::new(vec![])
            } else {
                a.intersection(&b)
            }
        }
        OverlayMode::Difference => {
            if a.0.is_empty() || b.0.is_empty() {
                a
            } else {
                a.difference(&b)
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
                    let inter = src.intersection(&targets[ti]);
                    if !inter.0.is_empty() {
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
                let result = if candidates.is_empty() {
                    src.clone()
                } else {
                    let mask = balanced_union(candidates);
                    src.difference(&mask)
                };
                if !result.0.is_empty() {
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
    if let Some(g_rect) = geom.bounding_rect() {
        if g_rect.max().x < mask_rect.min().x
            || g_rect.min().x > mask_rect.max().x
            || g_rect.max().y < mask_rect.min().y
            || g_rect.min().y > mask_rect.max().y
        {
            return None;
        }
    }

    match geom {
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
    }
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
