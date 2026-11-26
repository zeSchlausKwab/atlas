//! Turn-by-turn maneuver extraction from reconstructed route legs.
use crate::{hash::FastMap, RoadClass, WayMeta};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ManeuverType {
    Depart,
    Left,
    SlightLeft,
    Straight,
    SlightRight,
    Right,
    UTurn,
    Arrive,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Maneuver {
    #[serde(rename = "type")]
    pub kind: ManeuverType,
    pub instruction: String,
    pub coordinates: [f64; 2],
    pub coordinate_index: usize,
    pub bearing_before: f64,
    pub bearing_after: f64,
    pub bearing_delta: f64,
    pub meters: f64,
    pub seconds: f64,
    pub way_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub street_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub road_class: Option<RoadClass>,
}

/// One traversed elementary step along the route polyline.
#[derive(Clone, Debug)]
pub struct RouteEdge {
    pub from: [f64; 2],
    pub to: [f64; 2],
    pub meters: f64,
    pub seconds: f64,
    pub way: i64,
}

/// Initial great-circle bearing in degrees clockwise from true north: [0, 360).
pub fn bearing(a: [f64; 2], b: [f64; 2]) -> f64 {
    let lat1 = a[1].to_radians();
    let lat2 = b[1].to_radians();
    let dlon = (b[0] - a[0]).to_radians();
    let y = dlon.sin() * lat2.cos();
    let x = lat1.cos() * lat2.sin() - lat1.sin() * lat2.cos() * dlon.cos();
    if x == 0.0 && y == 0.0 {
        return 0.0;
    }
    let deg = y.atan2(x).to_degrees();
    if deg < 0.0 {
        deg + 360.0
    } else if deg >= 360.0 {
        deg - 360.0
    } else {
        deg
    }
}

/// Signed turn angle in (-180, 180]. Positive is right (clockwise), negative is left.
pub fn bearing_delta(before: f64, after: f64) -> f64 {
    let mut d = (after - before + 540.0).rem_euclid(360.0) - 180.0;
    if d <= -180.0 {
        d += 360.0;
    }
    d
}

pub fn classify_turn(delta: f64) -> ManeuverType {
    let abs = delta.abs();
    if abs <= 20.0 {
        ManeuverType::Straight
    } else if abs <= 55.0 {
        if delta > 0.0 {
            ManeuverType::SlightRight
        } else {
            ManeuverType::SlightLeft
        }
    } else if abs < 155.0 {
        if delta > 0.0 {
            ManeuverType::Right
        } else {
            ManeuverType::Left
        }
    } else {
        ManeuverType::UTurn
    }
}

fn compass_direction(deg: f64) -> &'static str {
    const DIRS: [&str; 8] = [
        "north",
        "northeast",
        "east",
        "southeast",
        "south",
        "southwest",
        "west",
        "northwest",
    ];
    let idx = (((deg + 22.5).rem_euclid(360.0)) / 45.0).floor() as usize;
    DIRS[idx % 8]
}

fn format_instruction(kind: ManeuverType, bearing_after: f64, street_name: Option<&str>) -> String {
    let onto = street_name
        .filter(|s| !s.is_empty())
        .map(|name| format!(" onto {name}"))
        .unwrap_or_default();
    let on = street_name
        .filter(|s| !s.is_empty())
        .map(|name| format!(" on {name}"))
        .unwrap_or_default();
    match kind {
        ManeuverType::Depart => format!("Head {}{}", compass_direction(bearing_after), on),
        ManeuverType::Straight => {
            if onto.is_empty() {
                "Continue straight".into()
            } else {
                format!("Continue{onto}")
            }
        }
        ManeuverType::SlightLeft => format!("Keep slight left{onto}"),
        ManeuverType::Left => format!("Turn left{onto}"),
        ManeuverType::SlightRight => format!("Keep slight right{onto}"),
        ManeuverType::Right => format!("Turn right{onto}"),
        ManeuverType::UTurn => format!("Make a U-turn{onto}"),
        ManeuverType::Arrive => "Arrive at destination".into(),
    }
}

/// Build turn-by-turn maneuvers from elementary route edges and optional way metadata.
/// Guarantees `sum(maneuver.meters) == sum(edge.meters)` and `sum(maneuver.seconds) == sum(edge.seconds)`.
pub fn build_maneuvers(
    edges: &[RouteEdge],
    coordinates: &[[f64; 2]],
    start_pos: [f64; 2],
    end_pos: [f64; 2],
    start_way: i64,
    end_way: i64,
    way_meta: &FastMap<i64, WayMeta>,
) -> Vec<Maneuver> {
    let meta_for = |way: i64| -> (Option<String>, Option<RoadClass>) {
        way_meta
            .get(&way)
            .map(|m| {
                (
                    m.name.clone(),
                    if m.road_class == RoadClass::Unknown {
                        None
                    } else {
                        Some(m.road_class)
                    },
                )
            })
            .unwrap_or((None, None))
    };

    // Filter out zero-length degenerate steps unless every step is zero-length.
    let active: Vec<&RouteEdge> = edges
        .iter()
        .filter(|e| e.meters > 1e-6 || e.seconds > 1e-6)
        .collect();
    if active.is_empty() {
        let b = bearing(start_pos, end_pos);
        let (start_name, start_cls) = meta_for(start_way);
        let (end_name, end_cls) = meta_for(end_way);
        let last_idx = coordinates.len().saturating_sub(1);
        return vec![
            Maneuver {
                kind: ManeuverType::Depart,
                instruction: format_instruction(ManeuverType::Depart, b, start_name.as_deref()),
                coordinates: start_pos,
                coordinate_index: 0,
                bearing_before: b,
                bearing_after: b,
                bearing_delta: 0.0,
                meters: 0.0,
                seconds: 0.0,
                way_id: format!("way/{start_way}"),
                street_name: start_name,
                road_class: start_cls,
            },
            Maneuver {
                kind: ManeuverType::Arrive,
                instruction: format_instruction(ManeuverType::Arrive, b, end_name.as_deref()),
                coordinates: end_pos,
                coordinate_index: last_idx,
                bearing_before: b,
                bearing_after: b,
                bearing_delta: 0.0,
                meters: 0.0,
                seconds: 0.0,
                way_id: format!("way/{end_way}"),
                street_name: end_name,
                road_class: end_cls,
            },
        ];
    }

    // Track coordinate index in deduplicated `coordinates` array.
    let mut coord_cursor = 0usize;
    let mut find_coord_index = |pos: [f64; 2]| -> usize {
        for (offset, p) in coordinates[coord_cursor..].iter().enumerate() {
            if *p == pos {
                coord_cursor += offset;
                return coord_cursor;
            }
        }
        coord_cursor
    };

    let first = active[0];
    let first_bearing = bearing(first.from, first.to);
    let (first_name, first_cls) = meta_for(first.way);
    let mut maneuvers = vec![Maneuver {
        kind: ManeuverType::Depart,
        instruction: format_instruction(
            ManeuverType::Depart,
            first_bearing,
            first_name.as_deref(),
        ),
        coordinates: first.from,
        coordinate_index: find_coord_index(first.from),
        bearing_before: first_bearing,
        bearing_after: first_bearing,
        bearing_delta: 0.0,
        meters: first.meters,
        seconds: first.seconds,
        way_id: format!("way/{}", first.way),
        street_name: first_name,
        road_class: first_cls,
    }];

    let mut prev_bearing = first_bearing;
    let mut prev_way = first.way;
    let mut prev_name = way_meta.get(&first.way).and_then(|m| m.name.as_deref());

    for edge in &active[1..] {
        let next_bearing = bearing(edge.from, edge.to);
        let delta = bearing_delta(prev_bearing, next_bearing);
        let turn = classify_turn(delta);
        let next_name = way_meta.get(&edge.way).and_then(|m| m.name.as_deref());
        let name_changed = match (prev_name, next_name) {
            (Some(a), Some(b)) => a != b,
            (None, Some(_)) => true,
            _ => false,
        };
        let same_road = edge.way == prev_way
            || (prev_name.is_some() && prev_name == next_name);
        // Merge gentle curves along the same road; emit turns or road-name changes.
        let emit = if name_changed {
            true
        } else if same_road {
            delta.abs() >= 45.0
        } else {
            turn != ManeuverType::Straight
        };

        if emit {
            let (street_name, road_class) = meta_for(edge.way);
            let idx = find_coord_index(edge.from);
            maneuvers.push(Maneuver {
                kind: turn,
                instruction: format_instruction(turn, next_bearing, street_name.as_deref()),
                coordinates: edge.from,
                coordinate_index: idx,
                bearing_before: prev_bearing,
                bearing_after: next_bearing,
                bearing_delta: delta,
                meters: edge.meters,
                seconds: edge.seconds,
                way_id: format!("way/{}", edge.way),
                street_name,
                road_class,
            });
        } else {
            let cur = maneuvers.last_mut().unwrap();
            cur.meters += edge.meters;
            cur.seconds += edge.seconds;
        }
        prev_bearing = next_bearing;
        prev_way = edge.way;
        prev_name = next_name;
    }

    let last = active.last().unwrap();
    let (end_name, end_cls) = meta_for(last.way);
    maneuvers.push(Maneuver {
        kind: ManeuverType::Arrive,
        instruction: format_instruction(ManeuverType::Arrive, prev_bearing, end_name.as_deref()),
        coordinates: last.to,
        coordinate_index: coordinates.len().saturating_sub(1),
        bearing_before: prev_bearing,
        bearing_after: prev_bearing,
        bearing_delta: 0.0,
        meters: 0.0,
        seconds: 0.0,
        way_id: format!("way/{}", last.way),
        street_name: end_name,
        road_class: end_cls,
    });
    maneuvers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearing_and_turn_classification_cover_all_directions() {
        let north = bearing([16.0, 48.0], [16.0, 48.01]);
        let east = bearing([16.0, 48.0], [16.01, 48.0]);
        let south = bearing([16.0, 48.0], [16.0, 47.99]);
        let west = bearing([16.0, 48.0], [15.99, 48.0]);
        assert!(north < 1.0 || north > 359.0);
        assert!((east - 90.0).abs() < 1.0);
        assert!((south - 180.0).abs() < 1.0);
        assert!((west - 270.0).abs() < 1.0);

        assert_eq!(classify_turn(bearing_delta(east, east)), ManeuverType::Straight);
        assert_eq!(classify_turn(bearing_delta(east, north)), ManeuverType::Left);
        assert_eq!(classify_turn(bearing_delta(east, south)), ManeuverType::Right);
        assert_eq!(classify_turn(bearing_delta(east, west)), ManeuverType::UTurn);
        assert_eq!(classify_turn(30.0), ManeuverType::SlightRight);
        assert_eq!(classify_turn(-30.0), ManeuverType::SlightLeft);
    }

    #[test]
    fn maneuvers_preserve_totals_and_emit_street_names() {
        let mut meta = FastMap::default();
        meta.insert(
            10,
            WayMeta {
                name: Some("Ringstrasse".into()),
                road_class: RoadClass::Primary,
                roundabout: false,
            },
        );
        meta.insert(
            20,
            WayMeta {
                name: Some("Kärntner Strasse".into()),
                road_class: RoadClass::Residential,
                roundabout: false,
            },
        );
        let edges = vec![
            RouteEdge {
                from: [16.0, 48.0],
                to: [16.01, 48.0],
                meters: 744.0,
                seconds: 60.0,
                way: 10,
            },
            RouteEdge {
                from: [16.01, 48.0],
                to: [16.01, 48.01],
                meters: 1112.0,
                seconds: 90.0,
                way: 20,
            },
        ];
        let coords = vec![[16.0, 48.0], [16.01, 48.0], [16.01, 48.01]];
        let m = build_maneuvers(&edges, &coords, coords[0], coords[2], 10, 20, &meta);
        assert_eq!(m.len(), 3);
        assert_eq!(m[0].kind, ManeuverType::Depart);
        assert_eq!(m[0].street_name.as_deref(), Some("Ringstrasse"));
        assert_eq!(m[0].road_class, Some(RoadClass::Primary));
        assert_eq!(m[1].kind, ManeuverType::Left);
        assert_eq!(m[1].street_name.as_deref(), Some("Kärntner Strasse"));
        assert_eq!(m[1].coordinate_index, 1);
        assert_eq!(m[2].kind, ManeuverType::Arrive);
        assert_eq!(m[2].coordinate_index, 2);
        let total_m: f64 = m.iter().map(|x| x.meters).sum();
        let total_s: f64 = m.iter().map(|x| x.seconds).sum();
        assert!((total_m - 1856.0).abs() < 1e-6);
        assert!((total_s - 150.0).abs() < 1e-6);
    }
}
