//! Explicit, lossy overview profile. Ordinary source imports never use it.
use geo::{
    Area, Coord, LineString, MapCoords, MultiPolygon, Polygon, Simplify, SimplifyVwPreserve,
    Validation,
};
use osmpbfreader::{Node, OsmObj, Relation, Tags, Way};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
type Error = Box<dyn std::error::Error>;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldProfile {
    pub version: u8,
    pub max_zoom: u8,
    pub max_admin_level: u8,
    pub water: bool,
    pub places: bool,
}
impl WorldProfile {
    pub fn parse(value: &str) -> Result<Self, Error> {
        let p: Self = serde_json::from_str(value)?;
        if p.version != 1 || p.max_zoom > 6 || p.max_admin_level > 12 {
            return Err("Invalid compact world profile".into());
        }
        Ok(p)
    }
    pub fn env() -> Result<Option<Self>, Error> {
        std::env::var("ATLAS_WORLD_PROFILE")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|s| Self::parse(&s))
            .transpose()
    }
    pub fn pixel(&self) -> f64 {
        2. * std::f64::consts::PI * 6378137. / (256. * 2_f64.powi(self.max_zoom as i32))
    }
    pub fn boundary(&self, tags: &Tags) -> bool {
        tag(tags, "boundary") == "administrative"
            && tags
                .get("admin_level")
                .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
                .and_then(|s| s.parse::<u8>().ok())
                .is_some_and(|v| v > 0 && v <= self.max_admin_level)
    }
    pub fn water(&self, tags: &Tags) -> bool {
        self.water
            && ((tag(tags, "natural") == "water"
                && matches!(tag(tags, "water"), "" | "lake" | "reservoir" | "river"))
                || tag(tags, "landuse") == "reservoir"
                || (tag(tags, "waterway") == "river" && !tag(tags, "name").is_empty()))
    }
    pub fn selected_node(&self, n: &Node) -> bool {
        self.places
            && matches!(tag(&n.tags, "place"), "city" | "town")
            && !tag(&n.tags, "name").is_empty()
    }
    pub fn selected_way(&self, w: &Way) -> bool {
        self.boundary(&w.tags) || self.water(&w.tags)
    }
    pub fn selected_relation(&self, r: &Relation) -> bool {
        matches!(tag(&r.tags, "type"), "multipolygon" | "boundary")
            && (self.boundary(&r.tags) || self.water(&r.tags))
    }
    pub fn selected(&self, object: &OsmObj) -> bool {
        match object {
            OsmObj::Node(n) => self.selected_node(n),
            OsmObj::Way(w) => self.selected_way(w),
            OsmObj::Relation(r) => self.selected_relation(r),
        }
    }
    /// Simplify before SQLite packing/tiling. Keep every polygon component and
    /// hole; invalid candidates fall back to source geometry. This is per-feature
    /// topology validation, not a globally topology-preserving coverage.
    pub fn reduce(&self, feature: &Value) -> Result<Option<Value>, Error> {
        let class = feature["properties"]["class"].as_u64().unwrap_or(99);
        if class != 1 && class != 9 {
            return Ok(None);
        }
        let tags: Tags = serde_json::from_value(feature["properties"]["tags"].clone())?;
        if (class == 9 && !self.boundary(&tags)) || (class == 1 && !self.water(&tags)) {
            return Ok(None);
        }
        let g = &feature["geometry"];
        let mut result = feature.clone();
        result["properties"]["geometryPrecision"] = json!({"schema":"generalized-geometry-v1","method":"visvalingam-whyatt","projection":"EPSG:3857","areaTolerance":(self.pixel()/4.).powi(2),"maxZoom":self.max_zoom,"coverageTopology":"per-feature"});
        if g["type"] == "LineString" {
            result["properties"]["geometryPrecision"] = json!({"schema":"generalized-geometry-v1","method":"douglas-peucker","projection":"EPSG:3857","distanceTolerance":self.pixel()/4.,"maxZoom":self.max_zoom,"coverageTopology":"per-feature"});
        }
        // Do not project across the date line or clamp polar source coordinates.
        // Those geometries keep source detail until the existing clipping stage.
        if unsafe_projection(&g["coordinates"]) {
            result["properties"]["geometryPrecision"]["sourceRetained"] = json!(true);
            return Ok(Some(result));
        }
        let reduced = match g["type"].as_str() {
            Some("LineString") => {
                let line: Vec<[f64; 2]> = serde_json::from_value(g["coordinates"].clone())?;
                let line = LineString::from(line).map_coords(project);
                let reduced = line.simplify(self.pixel() / 4.).map_coords(unproject);
                json!({"type":"LineString","coordinates":ring_json(&reduced)})
            }
            Some("Polygon" | "MultiPolygon") => {
                let multi = g["type"] == "MultiPolygon";
                let raw: Vec<Vec<Vec<[f64; 2]>>> = if multi {
                    serde_json::from_value(g["coordinates"].clone())?
                } else {
                    vec![serde_json::from_value(g["coordinates"].clone())?]
                };
                let polygons = MultiPolygon(
                    raw.into_iter()
                        .map(|mut rings| {
                            let exterior = if rings.is_empty() {
                                vec![]
                            } else {
                                rings.remove(0)
                            };
                            Polygon::new(
                                LineString::from(exterior),
                                rings.into_iter().map(LineString::from).collect(),
                            )
                        })
                        .collect(),
                )
                .map_coords(project);
                if class == 1 && polygons.unsigned_area() < self.pixel().powi(2) {
                    return Ok(None);
                }
                let candidate = polygons.simplify_vw_preserve((self.pixel() / 4.).powi(2));
                let unchanged_parts = candidate.0.len() == polygons.0.len()
                    && candidate.0.iter().zip(&polygons.0).all(|(a, b)| {
                        a.interiors().len() == b.interiors().len()
                            && a.exterior().0.len() >= 4
                            && a.interiors().iter().all(|r| r.0.len() >= 4)
                    });
                if !unchanged_parts || !candidate.is_valid() {
                    result["properties"]["geometryPrecision"]["sourceRetained"] = json!(true);
                    return Ok(Some(result));
                }
                let candidate = candidate.map_coords(unproject);
                let coordinates: Vec<Vec<Vec<[f64; 2]>>> = candidate
                    .0
                    .iter()
                    .map(|p| {
                        std::iter::once(p.exterior())
                            .chain(p.interiors())
                            .map(ring_json)
                            .collect()
                    })
                    .collect();
                if multi {
                    json!({"type":"MultiPolygon","coordinates":coordinates})
                } else {
                    json!({"type":"Polygon","coordinates":coordinates[0]})
                }
            }
            _ => return Ok(None),
        };
        result["geometry"] = reduced;
        Ok(Some(result))
    }
}
fn tag<'a>(tags: &'a Tags, key: &str) -> &'a str {
    tags.get(key).map(|s| s.as_str()).unwrap_or("")
}
fn project(c: Coord<f64>) -> Coord<f64> {
    Coord {
        x: 6378137. * c.x.to_radians(),
        y: 6378137.
            * (std::f64::consts::FRAC_PI_4 + c.y.to_radians() / 2.)
                .tan()
                .ln(),
    }
}
fn unproject(c: Coord<f64>) -> Coord<f64> {
    Coord {
        x: (c.x / 6378137.).to_degrees().clamp(-180., 180.),
        y: (2. * (c.y / 6378137.).exp().atan() - std::f64::consts::FRAC_PI_2)
            .to_degrees()
            .clamp(-85., 85.),
    }
}
fn ring_json(r: &LineString<f64>) -> Vec<[f64; 2]> {
    r.0.iter().map(|c| [c.x, c.y]).collect()
}
pub fn points(v: &Value) -> u64 {
    match v.as_array() {
        Some(a) if a.first().is_some_and(Value::is_number) => 1,
        Some(a) => a.iter().map(points).sum(),
        None => 0,
    }
}

fn unsafe_projection(v: &Value) -> bool {
    let Some(a) = v.as_array() else {
        return true;
    };
    if a.first().is_some_and(Value::is_number) {
        return a.len() != 2
            || !a[0]
                .as_f64()
                .is_some_and(|x| x.is_finite() && x.abs() <= 180.)
            || !a[1]
                .as_f64()
                .is_some_and(|y| y.is_finite() && y.abs() <= 85.);
    }
    a.iter().any(unsafe_projection)
        || a.windows(2).any(|p| {
            p[0][0]
                .as_f64()
                .zip(p[1][0].as_f64())
                .is_some_and(|(x, y)| (x - y).abs() > 180.)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn profile() -> WorldProfile {
        WorldProfile {
            version: 1,
            max_zoom: 6,
            max_admin_level: 10,
            water: true,
            places: true,
        }
    }
    fn feature(coordinates: Value, water: bool) -> Value {
        json!({"type":"Feature","geometry":{"type":"Polygon","coordinates":coordinates},"properties":{"id":"relation/123","class":if water {1} else {9},"tags":if water {json!({"natural":"water","water":"lake"})} else {json!({"boundary":"administrative","admin_level":"8","custom:tag":"unchanged"})}}})
    }
    #[test]
    fn simplified_polygons_keep_holes_ids_tags_and_small_admin_areas() {
        let dense: Vec<[f64; 2]> = (0..=720)
            .map(|n| {
                let a = (n % 720) as f64 * std::f64::consts::TAU / 720.;
                [16. + a.cos() * 0.1, 48. + a.sin() * 0.1]
            })
            .collect();
        let f = feature(
            json!([
                dense,
                [
                    [15.99, 47.99],
                    [16.01, 47.99],
                    [16.01, 48.01],
                    [15.99, 48.01],
                    [15.99, 47.99]
                ]
            ]),
            false,
        );
        let result = profile().reduce(&f).unwrap().unwrap();
        assert!(
            points(&result["geometry"]["coordinates"]) < points(&f["geometry"]["coordinates"]) / 4
        );
        assert_eq!(
            result["geometry"]["coordinates"].as_array().unwrap().len(),
            2
        );
        assert_eq!(result["properties"]["id"], f["properties"]["id"]);
        assert_eq!(result["properties"]["tags"], f["properties"]["tags"]);
        let tiny = json!([[
            [16., 48.],
            [16.00001, 48.],
            [16.00001, 48.00001],
            [16., 48.00001],
            [16., 48.]
        ]]);
        assert!(profile()
            .reduce(&feature(tiny.clone(), false))
            .unwrap()
            .is_some());
        assert!(profile().reduce(&feature(tiny, true)).unwrap().is_none());
    }
    #[test]
    fn unsafe_projection_and_invalid_topology_keep_source_coordinates() {
        for ring in [
            json!([[179., 1.], [-179., 1.], [-179., 2.], [179., 2.], [179., 1.]]),
            json!([[1., 86.], [2., 86.], [2., 87.], [1., 87.], [1., 86.]]),
            json!([[1., 1.], [2., 2.], [2., 1.], [1., 2.], [1., 1.]]),
        ] {
            let f = feature(json!([ring]), false);
            let result = profile().reduce(&f).unwrap().unwrap();
            assert_eq!(result["geometry"], f["geometry"]);
            assert_eq!(
                result["properties"]["geometryPrecision"]["sourceRetained"],
                true
            );
        }
    }
    #[test]
    fn root_filter_requires_valid_selected_depth_and_rejects_minor_water() {
        for depth in ["", "+2", "2;4", "0", "11"] {
            let t: Tags =
                serde_json::from_value(json!({"boundary":"administrative","admin_level":depth}))
                    .unwrap();
            assert!(!profile().boundary(&t));
        }
        let t: Tags = serde_json::from_value(json!({"natural":"water","water":"pond"})).unwrap();
        assert!(!profile().water(&t));
        assert!(WorldProfile::parse(
            r#"{"version":1,"maxZoom":7,"maxAdminLevel":2,"water":true,"places":true}"#
        )
        .is_err());
    }
}
