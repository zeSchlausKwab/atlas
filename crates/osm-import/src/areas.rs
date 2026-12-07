use osmpbfreader::{NodeId, OsmId, Ref, Relation, RelationId, Tags, WayId};
use std::collections::{HashMap, HashSet};
type Ring = Vec<[f64; 2]>;
/// Area semantics are shared by closed ways and multipolygon relations.
pub fn class(tags: &Tags) -> Option<u8> {
    let tag = |key: &str| tags.get(key).map(|v| v.as_str()).unwrap_or("");
    if tag("boundary") == "administrative" {
        Some(9)
    } else if ["building", "building:part"]
        .iter()
        .any(|key| !tag(key).is_empty() && tag(key) != "no")
    {
        Some(2)
    } else if tag("natural") == "water"
        || matches!(tag("landuse"), "reservoir" | "basin")
        || matches!(tag("waterway"), "riverbank" | "dock")
        || tag("leisure") == "swimming_pool"
    {
        Some(1)
    } else if [
        "wood",
        "scrub",
        "grassland",
        "heath",
        "fell",
        "tundra",
        "bare_rock",
        "scree",
        "rock",
        "shingle",
        "glacier",
        "sand",
        "beach",
        "dune",
        "wetland",
    ]
    .contains(&tag("natural"))
        || [
            "forest",
            "meadow",
            "grass",
            "village_green",
            "farmland",
            "orchard",
            "vineyard",
            "allotments",
            "plant_nursery",
            "residential",
            "commercial",
            "retail",
            "industrial",
            "quarry",
            "railway",
            "brownfield",
            "cemetery",
            "military",
            "recreation_ground",
        ]
        .contains(&tag("landuse"))
        || tag("amenity") == "grave_yard"
        || matches!(tag("aeroway"), "aerodrome" | "apron" | "runway")
        || [
            "park",
            "garden",
            "golf_course",
            "pitch",
            "stadium",
            "playground",
            "sports_centre",
            "track",
            "nature_reserve",
        ]
        .contains(&tag("leisure"))
        || matches!(tag("boundary"), "protected_area" | "national_park")
    {
        Some(0)
    } else if [
        "addr:housenumber",
        "amenity",
        "tourism",
        "shop",
        "historic",
        "public_transport",
        "leisure",
        "office",
        "craft",
        "healthcare",
    ]
    .iter()
    .any(|key| !tag(key).is_empty())
    {
        // Retain semantic polygons without introducing a visual map class.
        Some(8)
    } else {
        None
    }
}
/// Expand nested multipolygons, composing inner/outer roles by parity.
/// A sand-island relation used as an inner must remain a hole in the river.
pub fn flatten(
    relation: &Relation,
    relations: &HashMap<RelationId, Relation>,
) -> Result<Relation, &'static str> {
    fn visit(
        r: &Relation,
        inverted: bool,
        relations: &HashMap<RelationId, Relation>,
        path: &mut HashSet<RelationId>,
        refs: &mut Vec<Ref>,
    ) -> Result<(), &'static str> {
        if path.len() >= 32 || !path.insert(r.id) {
            return Err("Cyclic or overly deep area relation");
        }
        for m in &r.refs {
            if !["outer", "inner", ""].contains(&m.role.as_str()) {
                continue;
            }
            let inner = inverted ^ (m.role == "inner");
            match m.member {
                OsmId::Way(_) => {
                    if refs.len() >= 100_000 {
                        return Err("Area member limit exceeded");
                    }
                    refs.push(Ref {
                        member: m.member,
                        role: if inner { "inner" } else { "outer" }.into(),
                    });
                }
                OsmId::Relation(id) => visit(
                    relations.get(&id).ok_or("Missing nested area relation")?,
                    inner,
                    relations,
                    path,
                    refs,
                )?,
                _ => return Err("Unsupported area member"),
            }
        }
        path.remove(&r.id);
        Ok(())
    }
    let mut result = relation.clone();
    result.refs.clear();
    visit(
        relation,
        false,
        relations,
        &mut HashSet::new(),
        &mut result.refs,
    )?;
    Ok(result)
}
fn stitch(parts: Vec<Vec<NodeId>>) -> Result<Vec<Vec<NodeId>>, &'static str> {
    let mut adjacent: HashMap<NodeId, Vec<usize>> = HashMap::new();
    for (i, part) in parts.iter().enumerate() {
        if part.len() < 2 {
            return Err("Short member");
        }
        adjacent.entry(part[0]).or_default().push(i);
        adjacent.entry(*part.last().unwrap()).or_default().push(i);
    }
    if adjacent.values().any(|edges| edges.len() % 2 != 0) {
        return Err("Open or ambiguous ring");
    }
    let touching = adjacent.values().any(|edges| edges.len() > 2);
    for edges in adjacent.values_mut() {
        edges.reverse();
    }
    let mut used = vec![false; parts.len()];
    let mut result = Vec::new();
    for i in 0..parts.len() {
        if used[i] {
            continue;
        }
        let mut path = vec![parts[i][0]];
        let mut positions = HashMap::from([(parts[i][0], 0)]);
        let mut edge = i;
        loop {
            used[edge] = true;
            let part = &parts[edge];
            let forward = part.first() == path.last();
            for k in 1..part.len() {
                let node = part[if forward { k } else { part.len() - 1 - k }];
                if let Some(&at) = positions.get(&node) {
                    // Point-touching rings share a junction, not their interiors.
                    // Close each simple cycle instead of rejecting a degree-four
                    // junction or producing a self-touching figure-eight ring.
                    let mut ring = path[at..].to_vec();
                    ring.push(node);
                    if ring.len() < 4 {
                        return Err("Degenerate ring");
                    }
                    for removed in path.drain(at + 1..) {
                        positions.remove(&removed);
                    }
                    result.push(ring);
                } else {
                    positions.insert(node, path.len());
                    path.push(node);
                }
            }
            if path.len() == 1 {
                break;
            }
            let edges = adjacent.get_mut(path.last().unwrap()).unwrap();
            edge = loop {
                let next = edges.pop().ok_or("Open or ambiguous ring")?;
                if !used[next] {
                    break next;
                }
            };
        }
    }
    if touching {
        // Only recover point-touching cycle components. A cycle in the ring/
        // junction incidence graph has competing decompositions (e.g. four
        // distinct paths between two junctions); do not guess its filled area.
        fn root(parents: &mut [usize], mut n: usize) -> usize {
            while parents[n] != n {
                parents[n] = parents[parents[n]];
                n = parents[n];
            }
            n
        }
        let mut parents: Vec<_> = (0..result.len()).collect();
        let mut owners = HashMap::new();
        for (i, ring) in result.iter().enumerate() {
            for node in &ring[..ring.len() - 1] {
                if let Some(&owner) = owners.get(node) {
                    let a = root(&mut parents, i);
                    let b = root(&mut parents, owner);
                    if a == b {
                        return Err("Ambiguous intersecting rings");
                    }
                    parents[a] = b;
                } else {
                    owners.insert(*node, i);
                }
            }
        }
    }
    Ok(result)
}
fn area(ring: &Ring) -> f64 {
    let origin = ring[0];
    ring.windows(2)
        .map(|p| {
            (p[0][0] - origin[0]) * (p[1][1] - origin[1])
                - (p[1][0] - origin[0]) * (p[0][1] - origin[1])
        })
        .sum::<f64>()
        / 2.
}
fn contains(ring: &Ring, p: [f64; 2]) -> bool {
    let mut yes = false;
    for edge in ring.windows(2) {
        let (a, b) = (edge[0], edge[1]);
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]
        {
            yes = !yes;
        }
    }
    yes
}
fn ring_bbox(ring: &Ring) -> [f64; 4] {
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for p in ring {
        b[0] = b[0].min(p[0]);
        b[1] = b[1].min(p[1]);
        b[2] = b[2].max(p[0]);
        b[3] = b[3].max(p[1]);
    }
    b
}
fn bbox_contains(b: [f64; 4], p: [f64; 2]) -> bool {
    p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]
}
fn point_on_ring_boundary(ring: &Ring, p: [f64; 2]) -> bool {
    const EPS: f64 = 1e-12;
    for edge in ring.windows(2) {
        let (a, b) = (edge[0], edge[1]);
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len_sq = dx * dx + dy * dy;
        if len_sq == 0.0 {
            if (p[0] - a[0]).hypot(p[1] - a[1]) <= EPS {
                return true;
            }
            continue;
        }
        let min_x = a[0].min(b[0]) - EPS;
        let max_x = a[0].max(b[0]) + EPS;
        let min_y = a[1].min(b[1]) - EPS;
        let max_y = a[1].max(b[1]) + EPS;
        if p[0] < min_x || p[0] > max_x || p[1] < min_y || p[1] > max_y {
            continue;
        }
        let cross = ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx).abs();
        if cross <= EPS * len_sq.sqrt() {
            return true;
        }
    }
    false
}
fn strictly_inside(ring: &Ring, p: [f64; 2]) -> bool {
    !point_on_ring_boundary(ring, p) && contains(ring, p)
}
/// Compute a guaranteed strictly interior point of a simple polygon ring so
/// hole-to-outer containment never suffers boundary-vertex ray-cast ambiguity.
fn interior_point(ring: &Ring) -> [f64; 2] {
    let b = ring_bbox(ring);
    let center = [(b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5];
    if strictly_inside(ring, center) {
        return center;
    }
    let mut ys: Vec<f64> = ring.iter().map(|p| p[1]).filter(|y| y.is_finite()).collect();
    ys.sort_by(|a, b| a.total_cmp(b));
    let mut unique_ys: Vec<f64> = Vec::with_capacity(ys.len());
    for y in ys {
        if unique_ys
            .last()
            .is_none_or(|prev| (y - *prev).abs() > 1e-12)
        {
            unique_ys.push(y);
        }
    }
    let mut intervals: Vec<(f64, f64)> = unique_ys
        .windows(2)
        .map(|w| (w[1] - w[0], (w[0] + w[1]) * 0.5))
        .collect();
    // Try largest vertical strips first to maximize numerical margin from vertices.
    intervals.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut xs = Vec::new();
    for &(_, y_mid) in &intervals {
        xs.clear();
        for edge in ring.windows(2) {
            let (a, b) = (edge[0], edge[1]);
            if (a[1] > y_mid) != (b[1] > y_mid) {
                let x = a[0] + (b[0] - a[0]) * (y_mid - a[1]) / (b[1] - a[1]);
                xs.push(x);
            }
        }
        if xs.len() < 2 {
            continue;
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        let mut best: Option<(f64, [f64; 2])> = None;
        for pair in xs.chunks_exact(2) {
            let width = pair[1] - pair[0];
            if width > 0.0 {
                let cand = [(pair[0] + pair[1]) * 0.5, y_mid];
                if best.is_none_or(|(w, _)| width > w) && strictly_inside(ring, cand) {
                    best = Some((width, cand));
                }
            }
        }
        if let Some((_, pt)) = best {
            return pt;
        }
    }
    ring[0]
}
pub fn assemble(
    relation: &Relation,
    ways: &HashMap<WayId, Vec<NodeId>>,
    nodes: &impl Fn(&NodeId) -> Option<[f64; 2]>,
) -> Result<Vec<Vec<Ring>>, &'static str> {
    let mut outer = Vec::new();
    let mut inner = Vec::new();
    let mut seen = HashSet::new();
    for member in &relation.refs {
        if !["outer", "inner", ""].contains(&member.role.as_str()) {
            continue;
        }
        let OsmId::Way(id) = member.member else {
            return Err("Nested area member unsupported");
        };
        if !seen.insert(id) {
            return Err("Duplicate member");
        }
        let way = ways.get(&id).ok_or("Missing member way")?.clone();
        if member.role == "inner" {
            inner.push(way);
        } else {
            outer.push(way);
        }
    }
    fn coordinates(
        parts: Vec<Vec<NodeId>>,
        nodes: &impl Fn(&NodeId) -> Option<[f64; 2]>,
        positive: bool,
    ) -> Result<Vec<Ring>, &'static str> {
        stitch(parts)?
            .into_iter()
            .map(|ids| {
                let mut ring: Ring = ids
                    .iter()
                    .map(|id| nodes(id).ok_or("Missing member node"))
                    .collect::<Result<_, _>>()?;
                let a = area(&ring);
                if a.abs() < 1e-16 {
                    return Err("Zero area");
                }
                if (a > 0.) != positive {
                    ring.reverse();
                }
                Ok(ring)
            })
            .collect()
    }
    let mut polygons: Vec<Vec<Ring>> = coordinates(outer, nodes, true)?
        .into_iter()
        .map(|ring| vec![ring])
        .collect();
    if polygons.is_empty() {
        return Err("Missing outer");
    }
    let outer_meta: Vec<([f64; 4], f64)> = polygons
        .iter()
        .map(|p| (ring_bbox(&p[0]), area(&p[0]).abs()))
        .collect();
    for hole in coordinates(inner, nodes, false)? {
        let pt = interior_point(&hole);
        let candidate = polygons
            .iter()
            .enumerate()
            .filter(|(i, p)| bbox_contains(outer_meta[*i].0, pt) && contains(&p[0], pt))
            .min_by(|(i, _), (j, _)| outer_meta[*i].1.total_cmp(&outer_meta[*j].1))
            .map(|(i, _)| i)
            .ok_or("Hole outside outer")?;
        polygons[candidate].push(hole);
    }
    Ok(polygons)
}
#[cfg(test)]
mod tests {
    use super::*;
    use osmpbfreader::{Ref, RelationId};
    #[test]
    fn nested_roles_compose_and_cycles_or_missing_children_are_rejected() {
        let child = Relation {
            id: RelationId(2),
            tags: Tags::new(),
            refs: vec![
                Ref {
                    member: OsmId::Way(WayId(10)),
                    role: "outer".into(),
                },
                Ref {
                    member: OsmId::Way(WayId(11)),
                    role: "inner".into(),
                },
            ],
        };
        let parent = Relation {
            id: RelationId(1),
            tags: Tags::new(),
            refs: vec![Ref {
                member: OsmId::Relation(child.id),
                role: "inner".into(),
            }],
        };
        let mut relations = HashMap::from([(child.id, child)]);
        let flat = flatten(&parent, &relations).unwrap();
        assert_eq!(flat.refs[0].role.as_str(), "inner");
        assert_eq!(flat.refs[1].role.as_str(), "outer");
        relations.get_mut(&RelationId(2)).unwrap().refs.push(Ref {
            member: OsmId::Relation(parent.id),
            role: "outer".into(),
        });
        relations.insert(parent.id, parent.clone());
        assert!(flatten(&parent, &relations).is_err());
        relations.remove(&RelationId(2));
        assert!(flatten(&parent, &relations).is_err());
    }
    #[test]
    fn joins_reversed_ways_and_keeps_courtyard_and_separate_outer() {
        let nodes = HashMap::from([
            (NodeId(1), [0., 0.]),
            (NodeId(2), [4., 0.]),
            (NodeId(3), [4., 4.]),
            (NodeId(4), [0., 4.]),
            (NodeId(5), [1., 1.]),
            (NodeId(6), [2., 1.]),
            (NodeId(7), [2., 2.]),
            (NodeId(8), [1., 2.]),
            (NodeId(9), [6., 0.]),
            (NodeId(10), [7., 0.]),
            (NodeId(11), [7., 1.]),
            (NodeId(12), [6., 1.]),
        ]);
        let way = |ids: &[i64]| ids.iter().copied().map(NodeId).collect();
        let mut ways = HashMap::from([
            (WayId(1), way(&[1, 2, 3])),
            (WayId(2), way(&[1, 4, 3])),
            (WayId(3), way(&[5, 6, 7, 8, 5])),
            (WayId(4), way(&[9, 10, 11, 12, 9])),
        ]);
        let relation = Relation {
            id: RelationId(1),
            tags: Tags::new(),
            refs: vec![(1, "outer"), (2, "outer"), (3, "inner"), (4, "outer")]
                .into_iter()
                .map(|(id, role)| Ref {
                    member: OsmId::Way(WayId(id)),
                    role: role.into(),
                })
                .collect(),
        };
        let polygons = assemble(&relation, &ways, &|id| nodes.get(id).copied()).unwrap();
        assert_eq!(polygons.len(), 2);
        assert_eq!(polygons[0].len(), 2);
        assert_eq!(area(&polygons[0][0]), 16.);
        assert_eq!(area(&polygons[0][1]), -1.);
        ways.remove(&WayId(2));
        assert!(assemble(&relation, &ways, &|id| nodes.get(id).copied()).is_err());
    }
    #[test]
    fn point_touching_holes_keep_both_rings_independent_of_member_order() {
        use geo::{LineString, Polygon, Validation};
        // The Netherlands country relation contains this topology: two inner
        // rings meet at one node, giving four possible member ends there.
        let nodes: HashMap<_, _> = [
            [0., 0.],
            [10., 0.],
            [10., 10.],
            [0., 10.],
            [2., 2.],
            [4., 2.],
            [4., 4.],
            [2., 4.],
            [6., 4.],
            [6., 6.],
            [4., 6.],
        ]
        .into_iter()
        .enumerate()
        .map(|(i, p)| (NodeId(i as i64 + 1), p))
        .collect();
        let ids = |v: &[i64]| v.iter().copied().map(NodeId).collect::<Vec<_>>();
        for order in [[11, 12, 13, 14], [11, 13, 14, 12], [14, 12, 11, 13]] {
            for reversed in 0..16 {
                let mut ways = HashMap::from([
                    (WayId(1), ids(&[1, 2, 3, 4, 1])),
                    (WayId(11), ids(&[5, 6, 7])),
                    (WayId(12), ids(&[7, 8, 5])),
                    (WayId(13), ids(&[7, 9, 10])),
                    (WayId(14), ids(&[10, 11, 7])),
                ]);
                for bit in 0..4 {
                    if reversed & (1 << bit) != 0 {
                        ways.get_mut(&WayId(11 + bit)).unwrap().reverse();
                    }
                }
                let relation = Relation {
                    id: RelationId(1),
                    tags: Tags::new(),
                    refs: std::iter::once((1, "outer"))
                        .chain(order.map(|id| (id, "inner")))
                        .map(|(id, role)| Ref {
                            member: OsmId::Way(WayId(id)),
                            role: role.into(),
                        })
                        .collect(),
                };
                let p = assemble(&relation, &ways, &|id| nodes.get(id).copied()).unwrap();
                assert_eq!(p.len(), 1);
                assert_eq!(p[0].len(), 3);
                assert_eq!(area(&p[0][0]), 100.);
                assert_eq!(area(&p[0][1]), -4.);
                assert_eq!(area(&p[0][2]), -4.);
                assert!(Polygon::new(
                    LineString::from(p[0][0].clone()),
                    p[0][1..].iter().cloned().map(LineString::from).collect(),
                )
                .is_valid());
            }
        }
    }
    #[test]
    fn competing_cycles_are_rejected_instead_of_guessing_filled_area() {
        let parts = [[1, 3, 2], [1, 4, 2], [1, 5, 2], [1, 6, 2]]
            .into_iter()
            .map(|v| v.into_iter().map(NodeId).collect())
            .collect();
        assert_eq!(stitch(parts), Err("Ambiguous intersecting rings"));
        assert!(stitch(vec![vec![NodeId(1), NodeId(2), NodeId(1)]]).is_err());
    }
    #[test]
    fn hole_touching_outer_vertex_and_concave_hole_assign_to_smallest_enclosing_outer() {
        // Outer A: [0,0]..[10,10], Hole touching outer corner (0,0) and concave C-shaped hole
        // whose bbox center lies outside the hole, plus smaller nested outer B inside big hole.
        let nodes = HashMap::from([
            // Big outer [0..20, 0..20]
            (NodeId(1), [0., 0.]),
            (NodeId(2), [20., 0.]),
            (NodeId(3), [20., 20.]),
            (NodeId(4), [0., 20.]),
            // Hole 1 touches outer corner (0,0) as its first vertex
            (NodeId(5), [4., 0.]),
            (NodeId(6), [4., 4.]),
            (NodeId(7), [0., 4.]),
            // Concave C-shaped hole in [6..16, 6..16] (bbox center (11,11) is outside!)
            (NodeId(10), [6., 6.]),
            (NodeId(11), [16., 6.]),
            (NodeId(12), [16., 8.]),
            (NodeId(13), [8., 8.]),
            (NodeId(14), [8., 14.]),
            (NodeId(15), [16., 14.]),
            (NodeId(16), [16., 16.]),
            (NodeId(17), [6., 16.]),
            // Inner nested outer inside [9..15, 9..13] (inside the concavity of the C-hole, inside big outer)
            (NodeId(20), [9., 9.]),
            (NodeId(21), [15., 9.]),
            (NodeId(22), [15., 13.]),
            (NodeId(23), [9., 13.]),
            // Hole inside the smaller outer [10..12, 10..12]
            (NodeId(30), [10., 10.]),
            (NodeId(31), [12., 10.]),
            (NodeId(32), [12., 12.]),
            (NodeId(33), [10., 12.]),
        ]);
        let ids = |v: &[i64]| v.iter().copied().map(NodeId).collect::<Vec<_>>();
        let ways = HashMap::from([
            (WayId(1), ids(&[1, 2, 3, 4, 1])),
            (WayId(2), ids(&[1, 5, 6, 7, 1])),
            (WayId(3), ids(&[10, 11, 12, 13, 14, 15, 16, 17, 10])),
            (WayId(4), ids(&[20, 21, 22, 23, 20])),
            (WayId(5), ids(&[30, 31, 32, 33, 30])),
        ]);
        let relation = Relation {
            id: RelationId(10),
            tags: Tags::new(),
            refs: [
                (1, "outer"),
                (2, "inner"),
                (3, "inner"),
                (4, "outer"),
                (5, "inner"),
            ]
            .into_iter()
            .map(|(id, role)| Ref {
                member: OsmId::Way(WayId(id)),
                role: role.into(),
            })
            .collect(),
        };
        let polygons = assemble(&relation, &ways, &|id| nodes.get(id).copied()).unwrap();
        assert_eq!(polygons.len(), 2);
        // Big outer gets both the corner-touching hole and the concave C-hole.
        let big = polygons
            .iter()
            .find(|p| (area(&p[0]) - 400.).abs() < 1e-6)
            .unwrap();
        assert_eq!(big.len(), 3);
        // Small outer gets its own hole (area 24 outer, -4 hole).
        let small = polygons
            .iter()
            .find(|p| (area(&p[0]) - 24.).abs() < 1e-6)
            .unwrap();
        assert_eq!(small.len(), 2);
        assert!((area(&small[1]) + 4.).abs() < 1e-6);
    }
}

/// Explicit place links, never subarea members or inferred hierarchy.
pub fn place_members(r: &Relation) -> Vec<String> {
    r.refs
        .iter()
        .filter_map(|m| match m.member {
            OsmId::Node(id) if ["label", "admin_centre"].contains(&m.role.as_str()) => {
                Some(format!("node/{}", id.0))
            }
            _ => None,
        })
        .collect()
}
