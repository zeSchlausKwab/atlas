use geo::algorithm::orient::{Direction, Orient};
use geo::{
    BoundingRect, Coord, Geometry, LineString, MultiLineString, MultiPoint, MultiPolygon, Point,
    Polygon, Rect,
};
use serde::{Deserialize, Serialize};

pub type Bounds = [f64; 4];

/// Lightweight GeoJSON Geometry representation matching RFC 7946.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum GeoJsonGeometry {
    Point { coordinates: Vec<f64> },
    MultiPoint { coordinates: Vec<Vec<f64>> },
    LineString { coordinates: Vec<Vec<f64>> },
    MultiLineString { coordinates: Vec<Vec<Vec<f64>>> },
    Polygon { coordinates: Vec<Vec<Vec<f64>>> },
    MultiPolygon { coordinates: Vec<Vec<Vec<Vec<f64>>>> },
}

#[inline]
fn parse_coord(pos: &[f64]) -> Result<Coord<f64>, String> {
    if pos.len() < 2 || !pos[0].is_finite() || !pos[1].is_finite() {
        return Err("Invalid coordinate: expected finite [lon, lat]".into());
    }
    Ok(Coord {
        x: pos[0],
        y: pos[1],
    })
}

fn parse_ring(ring: &[Vec<f64>]) -> Result<LineString<f64>, String> {
    if ring.len() < 3 {
        return Err("Polygon ring must have at least 3 positions".into());
    }
    let mut coords = Vec::with_capacity(ring.len() + 1);
    for p in ring {
        coords.push(parse_coord(p)?);
    }
    if coords.first() != coords.last() {
        if let Some(&first) = coords.first() {
            coords.push(first);
        }
    }
    Ok(LineString::new(coords))
}

fn parse_polygon_rings(rings: &[Vec<Vec<f64>>]) -> Result<Polygon<f64>, String> {
    if rings.is_empty() {
        return Err("Polygon must have an exterior ring".into());
    }
    let exterior = parse_ring(&rings[0])?;
    let mut interiors = Vec::with_capacity(rings.len().saturating_sub(1));
    for r in &rings[1..] {
        interiors.push(parse_ring(r)?);
    }
    Ok(Polygon::new(exterior, interiors).orient(Direction::Default))
}

impl GeoJsonGeometry {
    pub fn to_geo(&self) -> Result<Geometry<f64>, String> {
        match self {
            GeoJsonGeometry::Point { coordinates } => {
                Ok(Geometry::Point(Point::from(parse_coord(coordinates)?)))
            }
            GeoJsonGeometry::MultiPoint { coordinates } => {
                if coordinates.is_empty() {
                    return Err("Empty MultiPoint geometry".into());
                }
                let pts = coordinates
                    .iter()
                    .map(|p| parse_coord(p).map(Point::from))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(Geometry::MultiPoint(MultiPoint::new(pts)))
            }
            GeoJsonGeometry::LineString { coordinates } => {
                if coordinates.len() < 2 {
                    return Err("LineString must have at least 2 positions".into());
                }
                let coords = coordinates
                    .iter()
                    .map(|p| parse_coord(p))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(Geometry::LineString(LineString::new(coords)))
            }
            GeoJsonGeometry::MultiLineString { coordinates } => {
                if coordinates.is_empty() {
                    return Err("Empty MultiLineString geometry".into());
                }
                let mut lines = Vec::with_capacity(coordinates.len());
                for line in coordinates {
                    if line.len() < 2 {
                        return Err("MultiLineString part must have at least 2 positions".into());
                    }
                    let coords = line
                        .iter()
                        .map(|p| parse_coord(p))
                        .collect::<Result<Vec<_>, _>>()?;
                    lines.push(LineString::new(coords));
                }
                Ok(Geometry::MultiLineString(MultiLineString::new(lines)))
            }
            GeoJsonGeometry::Polygon { coordinates } => {
                Ok(Geometry::Polygon(parse_polygon_rings(coordinates)?))
            }
            GeoJsonGeometry::MultiPolygon { coordinates } => {
                if coordinates.is_empty() {
                    return Err("Empty MultiPolygon geometry".into());
                }
                let mut polys = Vec::with_capacity(coordinates.len());
                for poly in coordinates {
                    polys.push(parse_polygon_rings(poly)?);
                }
                Ok(Geometry::MultiPolygon(MultiPolygon::new(polys)))
            }
        }
    }

    /// Parse polygon or multipolygon into a normalized, oriented MultiPolygon.
    pub fn to_multipolygon(&self) -> Result<MultiPolygon<f64>, String> {
        match self.to_geo()? {
            Geometry::Polygon(p) => Ok(MultiPolygon::new(vec![p])),
            Geometry::MultiPolygon(mp) => Ok(mp),
            _ => Err("Expected Polygon or MultiPolygon geometry".into()),
        }
    }

    pub fn from_geo(geom: &Geometry<f64>) -> Option<Self> {
        match geom {
            Geometry::Point(p) => Some(GeoJsonGeometry::Point {
                coordinates: vec![p.x(), p.y()],
            }),
            Geometry::MultiPoint(mp) => {
                if mp.0.is_empty() {
                    None
                } else {
                    Some(GeoJsonGeometry::MultiPoint {
                        coordinates: mp.0.iter().map(|p| vec![p.x(), p.y()]).collect(),
                    })
                }
            }
            Geometry::LineString(ls) => {
                if ls.0.len() < 2 {
                    None
                } else {
                    Some(GeoJsonGeometry::LineString {
                        coordinates: ls.0.iter().map(|c| vec![c.x, c.y]).collect(),
                    })
                }
            }
            Geometry::MultiLineString(mls) => {
                let parts: Vec<Vec<Vec<f64>>> = mls
                    .0
                    .iter()
                    .filter(|ls| ls.0.len() >= 2)
                    .map(|ls| ls.0.iter().map(|c| vec![c.x, c.y]).collect())
                    .collect();
                if parts.is_empty() {
                    None
                } else if parts.len() == 1 {
                    Some(GeoJsonGeometry::LineString {
                        coordinates: parts.into_iter().next().unwrap(),
                    })
                } else {
                    Some(GeoJsonGeometry::MultiLineString { coordinates: parts })
                }
            }
            Geometry::Polygon(p) => polygon_to_geojson(p),
            Geometry::MultiPolygon(mp) => multipolygon_to_geojson(mp),
            _ => None,
        }
    }
}

fn ring_to_vec(ring: &LineString<f64>) -> Option<Vec<Vec<f64>>> {
    if ring.0.len() < 4 {
        return None;
    }
    let mut out: Vec<Vec<f64>> = ring.0.iter().map(|c| vec![c.x, c.y]).collect();
    if out.first() != out.last() {
        if let Some(first) = out.first().cloned() {
            out.push(first);
        }
    }
    if out.len() < 4 {
        None
    } else {
        Some(out)
    }
}

fn polygon_rings_to_vec(poly: &Polygon<f64>) -> Option<Vec<Vec<Vec<f64>>>> {
    let oriented = poly.orient(Direction::Default);
    let ext = ring_to_vec(oriented.exterior())?;
    let mut rings = Vec::with_capacity(1 + oriented.interiors().len());
    rings.push(ext);
    for hole in oriented.interiors() {
        if let Some(h) = ring_to_vec(hole) {
            rings.push(h);
        }
    }
    Some(rings)
}

pub fn polygon_to_geojson(poly: &Polygon<f64>) -> Option<GeoJsonGeometry> {
    polygon_rings_to_vec(poly).map(|coordinates| GeoJsonGeometry::Polygon { coordinates })
}

pub fn multipolygon_to_geojson(mp: &MultiPolygon<f64>) -> Option<GeoJsonGeometry> {
    let mut polys: Vec<Vec<Vec<Vec<f64>>>> = Vec::with_capacity(mp.0.len());
    for p in &mp.0 {
        if let Some(rings) = polygon_rings_to_vec(p) {
            polys.push(rings);
        }
    }
    match polys.len() {
        0 => None,
        1 => Some(GeoJsonGeometry::Polygon {
            coordinates: polys.into_iter().next().unwrap(),
        }),
        _ => Some(GeoJsonGeometry::MultiPolygon { coordinates: polys }),
    }
}

pub fn rect_polygon(bounds: Bounds) -> Polygon<f64> {
    Rect::new(
        Coord {
            x: bounds[0],
            y: bounds[1],
        },
        Coord {
            x: bounds[2],
            y: bounds[3],
        },
    )
    .to_polygon()
    .orient(Direction::Default)
}

pub fn geometry_bounds(geom: &Geometry<f64>) -> Option<Bounds> {
    geom.bounding_rect()
        .map(|r| [r.min().x, r.min().y, r.max().x, r.max().y])
}

#[inline]
pub fn bounds_overlap(a: Bounds, b: Bounds) -> bool {
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}
