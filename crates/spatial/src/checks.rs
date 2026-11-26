use geo::{
    BooleanOps, BoundingRect, Contains, Coord, Geometry, Intersects, LineString, MultiPolygon,
    Point, Polygon, Validation,
};
use rstar::{RTree, RTreeObject, AABB};
use serde::Serialize;

use crate::geojson_io::{rect_polygon, Bounds};
use crate::measure::spherical_area_m2;
use crate::overlay::balanced_union;

/// Validates an authored polygon's outer ring and optional holes (matching `constructShape`).
pub fn validate_authored_polygon(rings: &[Vec<[f64; 2]>]) -> Result<Polygon<f64>, String> {
    if rings.is_empty() || rings.iter().any(|r| r.len() < 3) {
        return Err(
            "Provide an outer ring and optional holes, each with at least three vertices".into(),
        );
    }
    let build_ring = |pts: &[[f64; 2]]| -> Result<LineString<f64>, String> {
        let mut coords: Vec<Coord<f64>> = Vec::with_capacity(pts.len() + 1);
        for &[x, y] in pts {
            if !x.is_finite() || !y.is_finite() || x.abs() > 180.0 || y.abs() > 85.0 {
                return Err(
                    "Use finite [longitude,latitude] coordinates within ±85° latitude".into(),
                );
            }
            coords.push(Coord { x, y });
        }
        if coords.first() != coords.last() {
            coords.push(coords[0]);
        }
        Ok(LineString::new(coords))
    };

    let ext = build_ring(&rings[0])?;
    let mut holes = Vec::with_capacity(rings.len().saturating_sub(1));
    for r in &rings[1..] {
        holes.push(build_ring(r)?);
    }

    let shell = Polygon::new(ext.clone(), vec![]);
    if !shell.is_valid() || spherical_area_m2(&Geometry::Polygon(shell.clone())) <= 0.0 {
        return Err("Polygon has a degenerate or self-intersecting ring".into());
    }

    let mut hole_polys: Vec<Polygon<f64>> = Vec::with_capacity(holes.len());
    for h in &holes {
        let hp = Polygon::new(h.clone(), vec![]);
        if !hp.is_valid() || spherical_area_m2(&Geometry::Polygon(hp.clone())) <= 0.0 {
            return Err("Polygon has a degenerate or self-intersecting ring".into());
        }
        // Hole must be strictly inside outer ring (first vertex strictly inside + whole hole contained)
        if !shell.contains(&Point::from(h.0[0])) || !shell.contains(&hp) {
            return Err("Polygon holes must be strictly inside the outer ring".into());
        }
        for prev in &hole_polys {
            if hp.intersects(prev) {
                return Err("Polygon holes must not overlap or contain one another".into());
            }
        }
        hole_polys.push(hp);
    }

    let full = Polygon::new(ext, holes);
    if !full.is_valid() || spherical_area_m2(&Geometry::Polygon(full.clone())) <= 0.0 {
        return Err("Polygon has a degenerate or self-intersecting ring".into());
    }
    Ok(full)
}

#[derive(Debug, Clone)]
struct PolyBox {
    index: usize,
    envelope: AABB<[f64; 2]>,
}

impl RTreeObject for PolyBox {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        self.envelope
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolygonCheckReport {
    pub passed: bool,
    pub polygon_count: usize,
    pub area_m2: f64,
    pub invalid: usize,
    pub overlaps_m2: Option<f64>,
    pub outside_bounds_m2: Option<f64>,
    pub excluded_overlap_m2: Option<f64>,
    pub tolerance_m2: f64,
    pub empty: bool,
}

/// Checks polygon validity, pairwise overlaps via R-tree, mask exclusion, and bounds containment.
pub fn check_polygons(
    shapes: &[MultiPolygon<f64>],
    disjoint: bool,
    bounds: Option<Bounds>,
    mask: Option<&[MultiPolygon<f64>]>,
    tolerance_m2: f64,
) -> Result<PolygonCheckReport, String> {
    if !tolerance_m2.is_finite() || tolerance_m2 < 0.0 {
        return Err("Invalid area tolerance".into());
    }
    let tree = if disjoint {
        let entries: Vec<PolyBox> = shapes
            .iter()
            .enumerate()
            .filter_map(|(index, mp)| {
                mp.bounding_rect().map(|r| PolyBox {
                    index,
                    envelope: AABB::from_corners([r.min().x, r.min().y], [r.max().x, r.max().y]),
                })
            })
            .collect();
        Some(RTree::bulk_load(entries))
    } else {
        None
    };

    let mask_union = mask.map(|m| balanced_union(m.to_vec()));
    let bounds_poly = bounds.map(|b| MultiPolygon::new(vec![rect_polygon(b)]));

    let mut area_m2 = 0.0;
    let mut invalid = 0usize;
    let mut overlaps_m2 = 0.0;
    let mut outside_bounds_m2 = 0.0;
    let mut excluded_overlap_m2 = 0.0;

    for (i, shape) in shapes.iter().enumerate() {
        area_m2 += spherical_area_m2(&Geometry::MultiPolygon(shape.clone()));
        if !shape.is_valid() {
            invalid += 1;
        }
        if let Some(ref rt) = tree {
            if let Some(rect) = shape.bounding_rect() {
                let env =
                    AABB::from_corners([rect.min().x, rect.min().y], [rect.max().x, rect.max().y]);
                for entry in rt.locate_in_envelope_intersecting(&env) {
                    let j = entry.index;
                    if j > i {
                        let inter = shape.intersection(&shapes[j]);
                        if !inter.0.is_empty() {
                            overlaps_m2 +=
                                spherical_area_m2(&Geometry::MultiPolygon(inter));
                        }
                    }
                }
            }
        }
        if let Some(ref mu) = mask_union {
            if !mu.0.is_empty() {
                let inter = shape.intersection(mu);
                if !inter.0.is_empty() {
                    excluded_overlap_m2 += spherical_area_m2(&Geometry::MultiPolygon(inter));
                }
            }
        }
        if let Some(ref bp) = bounds_poly {
            let diff = shape.difference(bp);
            if !diff.0.is_empty() {
                outside_bounds_m2 += spherical_area_m2(&Geometry::MultiPolygon(diff));
            }
        }
    }

    let passed = invalid == 0
        && overlaps_m2 <= tolerance_m2
        && outside_bounds_m2 <= tolerance_m2
        && excluded_overlap_m2 <= tolerance_m2;

    Ok(PolygonCheckReport {
        passed,
        polygon_count: shapes.len(),
        area_m2,
        invalid,
        overlaps_m2: if disjoint { Some(overlaps_m2) } else { None },
        outside_bounds_m2: if bounds.is_some() {
            Some(outside_bounds_m2)
        } else {
            None
        },
        excluded_overlap_m2: if mask.is_some() {
            Some(excluded_overlap_m2)
        } else {
            None
        },
        tolerance_m2,
        empty: shapes.is_empty(),
    })
}
