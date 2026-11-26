use crate::transport;
use atlas_routing::{
    cells::{cell, extract_cell_v4, Cell},
    distance,
    hash::FastMap,
    mld::build_mld_overlay,
    Graph, Node, Segment, Turn, WayMeta,
};
use osmpbfreader::{OsmId, OsmObj, OsmPbfReader, Tags};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
};

/// Partition a transport graph into z14 `RCL4` cells and z11/z8 `MLD1` overlay blocks
/// keyed as `routing/{mode_name}/cells/{z}/{x}/{y}`.
pub fn build_rcl4_and_mld_blocks(
    graph: &Graph,
    mode_name: &str,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let profile = graph
        .profile
        .ok_or_else(|| "RCL4/MLD overlay requires a profiled transport graph".to_string())?;
    let mut by_cell: BTreeMap<(u32, u32), Vec<u32>> = BTreeMap::new();
    for (idx, seg) in graph.segments.iter().enumerate() {
        let a = cell(graph.nodes[seg.a as usize].position);
        let b = cell(graph.nodes[seg.b as usize].position);
        let (x0, x1) = (a.0.min(b.0), a.0.max(b.0));
        let (y0, y1) = (a.1.min(b.1), a.1.max(b.1));
        if (x1 - x0 + 1) as u64 * (y1 - y0 + 1) as u64 > 4096 {
            return Err("Routing segment spans too many cells".into());
        }
        for x in x0..=x1 {
            for y in y0..=y1 {
                by_cell.entry((x, y)).or_default().push(idx as u32);
            }
        }
    }
    let mut base_cells: Vec<Cell> = Vec::with_capacity(by_cell.len());
    let mut blocks: Vec<(String, Vec<u8>)> = Vec::with_capacity(by_cell.len());
    for (addr, ids) in by_cell {
        let c = extract_cell_v4(graph, addr, ids)?;
        blocks.push((
            format!("routing/{mode_name}/cells/14/{}/{}", addr.0, addr.1),
            c.encode(),
        ));
        base_cells.push(c);
    }
    let overlay = build_mld_overlay(&base_cells, profile)?;
    blocks.extend(overlay.blocks(mode_name));
    Ok(blocks)
}
fn tag<'a>(t: &'a Tags, k: &str) -> &'a str {
    t.get(k).map(|v| v.as_str()).unwrap_or("")
}
pub(crate) fn restriction(t: &Tags, mode: usize) -> Option<&str> {
    let exceptions = tag(t, "except")
        .split(';')
        .map(str::trim)
        .collect::<Vec<_>>();
    if exceptions.iter().any(|v| match mode {
        0 => *v == "foot",
        1 => ["bicycle", "vehicle"].contains(v),
        _ => ["motor_vehicle", "motorcar", "vehicle"].contains(v),
    }) {
        return None;
    }
    let relevant_condition = match mode {
        0 => !tag(t, "restriction:foot:conditional").is_empty(),
        1 => ["restriction:conditional", "restriction:bicycle:conditional"]
            .iter()
            .any(|k| !tag(t, k).is_empty()),
        _ => [
            "restriction:conditional",
            "restriction:motor_vehicle:conditional",
            "restriction:motorcar:conditional",
        ]
        .iter()
        .any(|k| !tag(t, k).is_empty()),
    };
    if relevant_condition {
        return Some("unsupported-conditional");
    }
    let specific = if mode == 0 {
        tag(t, "restriction:foot")
    } else if mode == 1 {
        tag(t, "restriction:bicycle")
    } else {
        let c = tag(t, "restriction:motorcar");
        if c.is_empty() {
            tag(t, "restriction:motor_vehicle")
        } else {
            c
        }
    };
    if !specific.is_empty() {
        Some(specific)
    } else if mode == 0 {
        None
    } else {
        let r = tag(t, "restriction");
        (!r.is_empty()).then_some(r)
    }
}
pub(crate) fn turn_kind(value: &str, from: i64, to: i64) -> u8 {
    u8::from(value.starts_with("only_"))
        + if value.ends_with("u_turn") && from == to {
            2
        } else {
            0
        }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn u_turn_identity_and_conditional_only_rules() {
        assert_eq!(turn_kind("no_u_turn", 1, 1), 2);
        assert_eq!(turn_kind("no_u_turn", 1, 2), 0);
        assert_eq!(turn_kind("only_u_turn", 1, 2), 1);
        let tags: Tags = [(
            "restriction:conditional".into(),
            "no_left_turn @ (Mo-Fr)".into(),
        )]
        .into_iter()
        .collect();
        assert_eq!(restriction(&tags, 2), Some("unsupported-conditional"));
        assert_eq!(restriction(&tags, 1), Some("unsupported-conditional"));
        assert_eq!(restriction(&tags, 0), None);
    }
    #[test]
    fn builds_rcl4_and_mld1_overlay_blocks_from_graph() {
        use atlas_routing::{mld::MldCell, RoadClass};
        // Span > 1.5 degrees so chain crosses multiple z11 and z8 macro-cells.
        let mut nodes = Vec::new();
        let mut segments = Vec::new();
        let mut costs = Vec::new();
        for i in 0..32 {
            nodes.push(Node {
                id: (i + 1) as i64,
                position: [15.0 + i as f64 * 0.06, 48.0],
            });
            if i > 0 {
                let d = distance(nodes[i - 1].position, nodes[i].position);
                let t = d / (50.0 / 3.6);
                segments.push(Segment {
                    a: (i - 1) as u32,
                    b: i as u32,
                    way: (100 + i) as i64,
                    directions: 3,
                });
                costs.push([t, t]);
            }
        }
        let mut graph = Graph::new(nodes, segments)
            .unwrap()
            .with_costs(2, costs, vec![])
            .unwrap();
        graph.way_meta.insert(
            101,
            WayMeta {
                name: Some("Ringstrasse".into()),
                road_class: RoadClass::Primary,
                roundabout: false,
            },
        );
        let blocks = build_rcl4_and_mld_blocks(&graph, "driving").unwrap();
        let rcl4: Vec<_> = blocks
            .iter()
            .filter(|(k, _)| k.starts_with("routing/driving/cells/14/"))
            .collect();
        let mld11: Vec<_> = blocks
            .iter()
            .filter(|(k, _)| k.starts_with("routing/driving/cells/11/"))
            .collect();
        let mld8: Vec<_> = blocks
            .iter()
            .filter(|(k, _)| k.starts_with("routing/driving/cells/8/"))
            .collect();
        assert!(!rcl4.is_empty());
        assert!(!mld11.is_empty());
        assert!(!mld8.is_empty());
        for (_, bytes) in &rcl4 {
            assert_eq!(&bytes[0..4], b"RCL4");
            let decoded = Cell::decode(bytes).unwrap();
            assert_eq!(decoded.version, 4);
        }
        assert!(rcl4.iter().any(|(_, bytes)| {
            Cell::decode(bytes)
                .unwrap()
                .way_meta
                .get(&101)
                .and_then(|m| m.name.as_deref())
                == Some("Ringstrasse")
        }));
        for (_, bytes) in mld11.iter().chain(mld8.iter()) {
            assert_eq!(&bytes[0..4], b"MLD1");
            let decoded = MldCell::decode(bytes).unwrap();
            assert_eq!(decoded.profile, 2);
        }
    }
}
pub fn import(source: &str, output: &str) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::create_dir_all(output)?;
    let mut reader = OsmPbfReader::new(File::open(source)?);
    let mut nodes = crate::node_store::NodeWriter::new()?;
    let mut relations = Vec::new();
    for o in reader.iter() {
        match o? {
            OsmObj::Node(n) => {
                nodes.push(
                    n.id,
                    [n.decimicro_lon, n.decimicro_lat],
                    [
                        transport::blocked(&n.tags, 0),
                        transport::blocked(&n.tags, 1),
                        transport::blocked(&n.tags, 2),
                    ],
                )?;
            }
            OsmObj::Relation(r) if tag(&r.tags, "type") == "restriction" => relations.push(r),
            _ => {}
        }
    }
    let nodes = nodes.finish()?;
    let mut metadata = serde_json::Map::new();
    for mode in 0..3 {
        let mut turns = Vec::new();
        let mut excluded = HashSet::new();
        let mut unsupported = 0;
        for r in &relations {
            let Some(value) = restriction(&r.tags, mode) else {
                continue;
            };
            let from: Vec<_> = r
                .refs
                .iter()
                .filter(|m| m.role == "from")
                .filter_map(|m| {
                    if let OsmId::Way(id) = m.member {
                        Some(id.0)
                    } else {
                        None
                    }
                })
                .collect();
            let to: Vec<_> = r
                .refs
                .iter()
                .filter(|m| m.role == "to")
                .filter_map(|m| {
                    if let OsmId::Way(id) = m.member {
                        Some(id.0)
                    } else {
                        None
                    }
                })
                .collect();
            let via: Vec<_> = r.refs.iter().filter(|m| m.role == "via").collect();
            let conditional = r
                .tags
                .keys()
                .any(|k| k.starts_with("restriction") && k.ends_with(":conditional"));
            let node = if via.len() == 1 {
                if let OsmId::Node(n) = via[0].member {
                    Some(n.0)
                } else {
                    None
                }
            } else {
                None
            };
            let known = [
                "no_left_turn",
                "no_right_turn",
                "no_straight_on",
                "no_u_turn",
                "no_entry",
                "no_exit",
                "only_left_turn",
                "only_right_turn",
                "only_straight_on",
                "only_u_turn",
            ]
            .contains(&value);
            if conditional || !known || node.is_none() || from.len() != 1 || to.len() != 1 {
                unsupported += 1;
                excluded.extend(from);
                continue;
            }
            let kind = turn_kind(value, from[0], to[0]);
            turns.push(Turn {
                via: node.unwrap(),
                from: from[0],
                to: to[0],
                kind,
            });
        }
        reader.rewind()?;
        let mut used = BTreeMap::new();
        let mut segments = Vec::new();
        let mut times = Vec::new();
        let mut way_meta: FastMap<i64, WayMeta> = FastMap::default();
        let mut skipped = 0;
        for object in reader.iter() {
            if let OsmObj::Way(w) = object? {
                let directions = transport::directions(&w.tags, mode);
                if directions == 0 || excluded.contains(&w.id.0) {
                    continue;
                }
                if w.nodes.iter().any(|id| !nodes.contains_key(id)) {
                    skipped += 1;
                    continue;
                }
                let speed = transport::speeds(&w.tags, mode);
                let mut added_way = false;
                for pair in w.nodes.windows(2) {
                    let (a, b) = (pair[0], pair[1]);
                    let (na, nb) = (nodes.get(&a).unwrap(), nodes.get(&b).unwrap());
                    if a == b || na.1[mode] || nb.1[mode] {
                        continue;
                    }
                    added_way = true;
                    used.insert(a.0, na.0);
                    used.insert(b.0, nb.0);
                    let meters = distance(na.0, nb.0);
                    segments.push((a.0, b.0, w.id.0, directions));
                    times.push([meters / speed[0], meters / speed[1]]);
                }
                if added_way {
                    let meta = transport::way_meta(&w.tags);
                    if meta.name.is_some()
                        || meta.road_class != atlas_routing::RoadClass::Unknown
                        || meta.roundabout
                    {
                        way_meta.insert(w.id.0, meta);
                    }
                }
            }
        }
        turns.retain(|t| used.contains_key(&t.via));
        turns.sort_by_key(|t| (t.via, t.from, t.to, t.kind));
        turns.dedup_by_key(|t| (t.via, t.from, t.to, t.kind));
        let lookup: HashMap<_, _> = used
            .keys()
            .enumerate()
            .map(|(i, id)| (*id, i as u32))
            .collect();
        let mut graph = Graph::new(
            used.into_iter()
                .map(|(id, position)| Node { id, position })
                .collect(),
            segments
                .into_iter()
                .map(|(a, b, way, directions)| Segment {
                    a: lookup[&a],
                    b: lookup[&b],
                    way,
                    directions,
                })
                .collect(),
        )?
        .with_costs(mode as u32, times, turns)?;
        graph.way_meta = way_meta;
        let bytes = graph.encode();
        let name = transport::MODES[mode];
        std::fs::write(format!("{}/{name}.rte", output), &bytes)?;
        metadata.insert(name.into(),json!({"nodes":graph.nodes.len(),"segments":graph.segments.len(),"turns":graph.turns.len(),"skippedWays":skipped,"unsupportedRestrictions":unsupported,"excludedRestrictionWays":excluded.len(),"bytes":bytes.len()}));
        eprintln!("{name}: {} nodes, {} segments, {} turn rules; {} unsupported relations conservatively excluded",graph.nodes.len(),graph.segments.len(),graph.turns.len(),unsupported);
    }
    std::fs::write(
        format!("{}/metadata.json", output),
        serde_json::to_vec_pretty(&metadata)?,
    )?;
    Ok(())
}
