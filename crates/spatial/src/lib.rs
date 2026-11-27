//! Pure Rust spatial geometry kernel shared across native and WebAssembly runtimes.

pub use geo;

pub mod buffer;
pub mod checks;
pub mod fields;
pub mod geojson_io;
pub mod grid;
pub mod index;
pub mod measure;
pub mod overlay;

#[cfg(test)]
mod tests {
    use geo::{
        BooleanOps, BoundingRect, Contains, Coord, Geometry, Intersects, LineString, MultiPolygon,
        Point, Polygon,
    };

    use crate::buffer::{bounded_quadrant_steps, buffer_and_dissolve, buffer_geometry, MAX_QUADRANT_STEPS};
    use crate::checks::{check_polygons, validate_authored_polygon};
    use crate::fields::{
        compute_density_field, compute_distance_field, extract_contour_bands, extract_contour_lines,
    };
    use crate::geojson_io::{multipolygon_to_geojson, rect_polygon, GeoJsonGeometry};
    use crate::grid::{build_grid, GridShape};
    use crate::index::{SpatialIndex, SpatialPredicate};
    use crate::measure::{
        closest_point_on_geometry, convex_hull_geometries, haversine_distance_m, measure_geometry,
        representative_point, spherical_area_m2, vertex_centroid,
    };
    use crate::overlay::{
        balanced_union, clip_geometry_by_mask, covers_bounds, overlay_dissolved,
        overlay_preserve_attributes, OverlayMode,
    };

    fn lake_with_hole() -> Polygon<f64> {
        let outer = LineString::from(vec![
            (0.0, 0.0),
            (0.02, 0.0),
            (0.02, 0.02),
            (0.0, 0.02),
            (0.0, 0.0),
        ]);
        let hole = LineString::from(vec![
            (0.005, 0.005),
            (0.005, 0.015),
            (0.015, 0.015),
            (0.015, 0.005),
            (0.005, 0.005),
        ]);
        Polygon::new(outer, vec![hole])
    }

    #[test]
    fn test_measure_and_points_on_polygon_with_hole() {
        let lake = Geometry::Polygon(lake_with_hole());
        let m = measure_geometry(&lake);
        let area = m.area_m2.unwrap();
        assert!(area > 3_700_000.0 && area < 3_720_000.0, "area={area}");
        assert!(m.perimeter_m.unwrap() > 13_300.0);
        assert!(m.length_m.is_none());

        let ls = Geometry::LineString(LineString::from(vec![(0.0, 0.0), (0.01, 0.0)]));
        let lm = measure_geometry(&ls);
        assert!((lm.length_m.unwrap() - 1111.9508).abs() < 0.01);

        let rep = representative_point(&lake).unwrap();
        assert!(lake.intersects(&Point::new(rep[0], rep[1])));
        let c = vertex_centroid(&lake).unwrap();
        // Centroid of symmetric donut falls in the hole
        assert!(!lake.intersects(&Point::new(c[0], c[1])));
    }

    #[test]
    fn test_balanced_union_many_polygons() {
        // 100 overlapping 100m point buffers around Vienna
        let mut polys = Vec::new();
        for i in 0..100 {
            let lon = 16.37 + (i % 10) as f64 * 0.0005;
            let lat = 48.20 + (i / 10) as f64 * 0.0005;
            let buf = buffer_geometry(&Geometry::Point(Point::new(lon, lat)), 100.0, 16).unwrap();
            polys.push(buf);
        }
        let u = balanced_union(polys.clone());
        let single_area = spherical_area_m2(&Geometry::MultiPolygon(polys[0].clone()));
        let union_area = spherical_area_m2(&Geometry::MultiPolygon(u.clone()));
        assert!(!u.0.is_empty());
        assert!(union_area > single_area && union_area < single_area * 50.0);
    }

    #[test]
    fn test_buffer_radial_accuracy_and_capped_steps() {
        let (steps, clamped) = bounded_quadrant_steps(100_000.0, 0.0001).unwrap();
        assert_eq!(steps, MAX_QUADRANT_STEPS);
        assert!(clamped);

        let (steps2, clamped2) = bounded_quadrant_steps(500.0, 0.1).unwrap();
        assert!(!clamped2);
        assert!(steps2 >= 8 && steps2 <= MAX_QUADRANT_STEPS);

        let origin = Geometry::Point(Point::new(16.38, 48.22));
        let buf = buffer_geometry(&origin, 500.0, steps2).unwrap();
        let area = spherical_area_m2(&Geometry::MultiPolygon(buf.clone()));
        let analytic = std::f64::consts::PI * 500.0 * 500.0;
        assert!((area / analytic - 1.0).abs() < 0.01, "area={area} analytic={analytic}");
        for c in &buf.0[0].exterior().0 {
            let d = haversine_distance_m(16.38, 48.22, c.x, c.y);
            assert!((d - 500.0).abs() < 0.2, "vertex dist={d}");
        }
    }

    #[test]
    fn test_buffer_polygon_with_courtyard_hole() {
        let outer = rect_polygon([16.37, 48.21, 16.39, 48.23]);
        let hole = rect_polygon([16.378, 48.218, 16.382, 48.222]);
        let poly = Polygon::new(outer.exterior().clone(), vec![hole.exterior().clone()]);
        let (outer_buf, _) = buffer_and_dissolve(&[Geometry::Polygon(poly.clone())], 50.0, 2.0).unwrap();
        let orig_mp = MultiPolygon::new(vec![poly]);
        let band = outer_buf.difference(&orig_mp);
        assert!(!band.intersects(&Point::new(16.371, 48.22))); // original interior excluded
        assert!(band.intersects(&Point::new(16.38, 48.2181))); // near courtyard bank included
        assert!(!band.intersects(&Point::new(16.38, 48.22))); // center of courtyard excluded
    }

    #[test]
    fn test_arbitrary_polygon_clip_with_hole() {
        let mask = MultiPolygon::new(vec![lake_with_hole()]);
        // Line crossing straight across the hole: y = 0.01, x = -0.01 .. 0.03
        let line = Geometry::LineString(LineString::from(vec![(-0.01, 0.01), (0.03, 0.01)]));
        let clipped = clip_geometry_by_mask(&line, &mask).unwrap();
        // Should split into 2 segments: [0, 0.005] and [0.015, 0.02]
        match &clipped {
            Geometry::MultiLineString(mls) => assert_eq!(mls.0.len(), 2),
            other => panic!("Expected MultiLineString split around hole, got {:?}", other),
        }
        // Point inside hole should be clipped out
        assert!(clip_geometry_by_mask(&Geometry::Point(Point::new(0.01, 0.01)), &mask).is_none());
        // Point in ring should stay
        assert!(clip_geometry_by_mask(&Geometry::Point(Point::new(0.002, 0.002)), &mask).is_some());
    }

    #[test]
    fn test_overlay_preserve_attributes() {
        let s1 = MultiPolygon::new(vec![rect_polygon([0.0, 0.0, 0.02, 0.02])]);
        let s2 = MultiPolygon::new(vec![rect_polygon([0.05, 0.05, 0.07, 0.07])]);
        let t1 = MultiPolygon::new(vec![rect_polygon([0.01, 0.01, 0.03, 0.03])]);
        let inter = overlay_preserve_attributes(&[s1.clone(), s2.clone()], &[t1.clone()], OverlayMode::Intersection).unwrap();
        assert_eq!(inter.len(), 1);
        assert_eq!(inter[0].source_index, 0);
        assert_eq!(inter[0].target_index, Some(0));

        let diff = overlay_preserve_attributes(&[s1, s2], &[t1], OverlayMode::Difference).unwrap();
        assert_eq!(diff.len(), 2);
        assert!(diff[0].area_m2 < diff[1].area_m2);
    }

    #[test]
    fn test_spatial_index_predicates_and_best_first_knn() {
        let poly_a = Geometry::Polygon(rect_polygon([0.0, 0.0, 0.01, 0.01]));
        let poly_touch = Geometry::Polygon(rect_polygon([0.01, 0.0, 0.02, 0.01]));
        let poly_inner = Geometry::Polygon(rect_polygon([0.002, 0.002, 0.008, 0.008]));
        let pt_far = Geometry::Point(Point::new(0.03, 0.005));

        let targets = vec![poly_a.clone(), poly_touch.clone(), poly_inner.clone(), pt_far.clone()];
        let tids = vec!["a".into(), "touch".into(), "inner".into(), "far".into()];
        let idx = SpatialIndex::build(targets, tids);

        let touches = idx
            .spatial_join(&[poly_a.clone()], &["a".into()], SpatialPredicate::Touches, 0.0, true)
            .unwrap();
        assert_eq!(touches.matches[0], vec![1]);

        let contains = idx
            .spatial_join(&[poly_a.clone()], &["a".into()], SpatialPredicate::Contains, 0.0, true)
            .unwrap();
        assert_eq!(contains.matches[0], vec![2]);

        let within = idx
            .spatial_join(&[poly_inner.clone()], &["inner".into()], SpatialPredicate::Within, 0.0, true)
            .unwrap();
        assert_eq!(within.matches[0], vec![0]);

        let dwithin = idx
            .spatial_filter(&[pt_far.clone()], &["far".into()], SpatialPredicate::DWithin, 1200.0, true, false)
            .unwrap();
        assert_eq!(dwithin.matched_indices, vec![0]);

        // High-latitude DWithin envelope regression: NW corner (10, 60) vs (9.92, 60) is ~4448 m <= 5000 m,
        // and Southern Hemisphere SE corner (12, -60) vs (12.08, -60) is ~4448 m <= 5000 m.
        let north_src = Geometry::Polygon(rect_polygon([10.0, 40.0, 12.0, 60.0]));
        let north_pt = Geometry::Point(Point::new(9.92, 60.0));
        let north_idx = SpatialIndex::build(vec![north_pt], vec!["nw".into()]);
        let north_hit = north_idx
            .spatial_filter(&[north_src], &["rect-n".into()], SpatialPredicate::DWithin, 5000.0, false, false)
            .unwrap();
        assert_eq!(north_hit.matched_indices, vec![0]);

        let south_src = Geometry::Polygon(rect_polygon([10.0, -60.0, 12.0, -40.0]));
        let south_pt = Geometry::Point(Point::new(12.08, -60.0));
        let south_idx = SpatialIndex::build(vec![south_pt], vec!["se".into()]);
        let south_hit = south_idx
            .spatial_filter(&[south_src], &["rect-s".into()], SpatialPredicate::DWithin, 5000.0, false, false)
            .unwrap();
        assert_eq!(south_hit.matched_indices, vec![0]);

        // True best-first kNN (k = 3)
        let (hits, _checks) = idx.knn_point([0.005, 0.005], 3, 5000.0, None);
        assert_eq!(hits.len(), 3);
        assert!(hits[0].distance_m <= hits[1].distance_m);
        assert!(hits[1].distance_m <= hits[2].distance_m);
        assert_eq!(hits[0].distance_m, 0.0);
    }

    #[test]
    fn test_sparse_rect_and_hex_grids() {
        let pts = vec![
            Geometry::Point(Point::new(0.001, 0.001)),
            Geometry::Point(Point::new(0.009, 0.009)),
        ];
        let dense = build_grid(&pts, [0.0, 0.0, 0.01, 0.01], 500.0, GridShape::Rect, false).unwrap();
        assert_eq!(dense.cells.len(), 9);
        let sparse = build_grid(&pts, [0.0, 0.0, 0.01, 0.01], 500.0, GridShape::Rect, true).unwrap();
        assert_eq!(sparse.cells.len(), 2);
        assert_eq!(sparse.assigned, 2);

        let hex = build_grid(&pts, [0.0, 0.0, 0.01, 0.01], 500.0, GridShape::Hex, true).unwrap();
        assert_eq!(hex.cells.len(), 2);
        assert_eq!(hex.assigned, 2);
        assert_eq!(hex.shape, "hex");
    }

    #[test]
    fn test_distance_density_fields_and_marching_squares() {
        let bounds = [-0.01, -0.01, 0.01, 0.01];
        let pt = Geometry::Point(Point::new(0.0, 0.0));
        let nx = 91;
        let ny = 91;
        let dist = compute_distance_field(&[pt], bounds, nx, ny);
        let bands = extract_contour_bands(&dist, nx, ny, bounds, &[0.0, 100.0, 250.0, 500.0]);
        assert_eq!(bands.len(), 3);
        let mut prev_r = 0.0;
        for b in &bands {
            let expected = std::f64::consts::PI * (b.upper * b.upper - prev_r * prev_r);
            assert!(
                (b.area_m2 / expected - 1.0).abs() < 0.04,
                "band {}-{}: got {} vs expected {}",
                b.lower,
                b.upper,
                b.area_m2,
                expected
            );
            prev_r = b.upper;
        }

        // Gaussian splatted density integral ~ 1.0
        let dens = compute_density_field(&[0.0, 0.0, 1.0], bounds, 151, 151, 100.0);
        let rad = std::f64::consts::PI / 180.0;
        let my = crate::measure::EARTH_RADIUS_M * rad;
        let step_x = (0.02 * my) / 150.0;
        let step_y = (0.02 * my) / 150.0;
        let mass: f64 = dens.iter().sum::<f64>() * step_x * step_y / 1e6;
        assert!((mass - 1.0).abs() < 0.002, "mass={mass}");

        // Analytical linear ramp isolines & band area (including exact grid-line nx=13 where v==25 and v==75!)
        for rnx in [12usize, 13usize] {
            let rny = rnx;
            let mut ramp = vec![0.0; rnx * rny];
            for y in 0..rny {
                for x in 0..rnx {
                    ramp[y * rnx + x] = 100.0 * (x as f64) / ((rnx - 1) as f64);
                }
            }
            let lines = extract_contour_lines(&ramp, rnx, rny, bounds, &[25.0, 50.0, 75.0]);
            assert_eq!(lines.len(), 3);
            for l in &lines {
                assert_eq!(l.coordinates.len(), 1);
                let expected_lon = -0.01 + 0.02 * l.value / 100.0;
                for p in &l.coordinates[0] {
                    assert!((p[0] - expected_lon).abs() < 1e-9);
                }
            }
            let rb = extract_contour_bands(&ramp, rnx, rny, bounds, &[25.0, 75.0]);
            let rect_area = spherical_area_m2(&Geometry::Polygon(rect_polygon(bounds)));
            assert!((rb[0].area_m2 / rect_area - 0.5).abs() < 1e-6);
        }
    }

    #[test]
    fn test_checks_and_covers_and_hull() {
        assert!(validate_authored_polygon(&[vec![
            [0.0, 0.0],
            [0.01, 0.0],
            [0.01, 0.01],
            [0.0, 0.01],
        ]])
        .is_ok());
        // Self-intersecting bowtie must fail
        assert!(validate_authored_polygon(&[vec![
            [0.0, 0.0],
            [1.0, 1.0],
            [0.0, 1.0],
            [1.0, 0.0],
        ]])
        .is_err());

        let r1 = MultiPolygon::new(vec![rect_polygon([0.0, 0.0, 0.012, 0.02])]);
        let r2 = MultiPolygon::new(vec![rect_polygon([0.008, 0.0, 0.02, 0.02])]);
        assert!(covers_bounds(vec![r1.clone(), r2.clone()], [0.0, 0.0, 0.02, 0.02]));
        assert!(!covers_bounds(vec![r1.clone()], [0.0, 0.0, 0.02, 0.02]));

        let rep = check_polygons(&[r1, r2], true, None, None, 0.1).unwrap();
        assert!(!rep.passed);
        assert!(rep.overlaps_m2.unwrap() > 900_000.0);

        let hull = convex_hull_geometries(&[
            Geometry::Point(Point::new(0.0, 0.0)),
            Geometry::Point(Point::new(0.01, 0.0)),
            Geometry::Point(Point::new(0.0, 0.01)),
        ]);
        assert!(hull.is_some());
        assert!(convex_hull_geometries(&[
            Geometry::Point(Point::new(0.0, 0.0)),
            Geometry::Point(Point::new(0.01, 0.0)),
        ])
        .is_none());

        let g = multipolygon_to_geojson(&overlay_dissolved(
            vec![MultiPolygon::new(vec![lake_with_hole()])],
            vec![],
            OverlayMode::Union,
        ))
        .unwrap();
        assert!(matches!(g, GeoJsonGeometry::Polygon { .. }));
        let _ = (closest_point_on_geometry, Coord { x: 0.0, y: 0.0 });
    }

    #[test]
    fn test_strict_point_in_polygon_and_mercator_unit_square_overlay_and_world_clip() {
        // Strict interior vs inclusive boundary (with hole)
        let mp = MultiPolygon::new(vec![lake_with_hole()]);
        // Interior
        assert!(mp.intersects(&Point::new(0.002, 0.002)));
        assert!(mp.contains(&Point::new(0.002, 0.002)));
        // Exterior edge & vertex
        assert!(mp.intersects(&Point::new(0.0, 0.01)));
        assert!(!mp.contains(&Point::new(0.0, 0.01)));
        assert!(mp.intersects(&Point::new(0.0, 0.0)));
        assert!(!mp.contains(&Point::new(0.0, 0.0)));
        // Hole boundary
        assert!(mp.intersects(&Point::new(0.005, 0.01)));
        assert!(!mp.contains(&Point::new(0.005, 0.01)));
        // Strict interior of hole
        assert!(!mp.intersects(&Point::new(0.01, 0.01)));
        assert!(!mp.contains(&Point::new(0.01, 0.01)));
        // Outside
        assert!(!mp.intersects(&Point::new(0.03, 0.03)));
        assert!(!mp.contains(&Point::new(0.03, 0.03)));

        // Tiny [0..1] Web Mercator unit-square polygons (Vienna chunk scale)
        let vienna_outer = MultiPolygon::new(vec![rect_polygon([0.544, 0.346, 0.547, 0.348])]);
        let vienna_inner = MultiPolygon::new(vec![rect_polygon([0.545, 0.3465, 0.546, 0.3475])]);
        let diff = overlay_dissolved(
            vec![vienna_outer.clone()],
            vec![vienna_inner.clone()],
            OverlayMode::Difference,
        );
        assert_eq!(diff.0.len(), 1);
        assert_eq!(diff.0[0].interiors().len(), 1);
        assert!(diff.contains(&Point::new(0.5445, 0.347)));
        assert!(!diff.intersects(&Point::new(0.5455, 0.347)));
        let rect = diff.bounding_rect().unwrap();
        assert!(
            (rect.min().x - 0.544).abs() < 1e-8,
            "min_x={} err={}",
            rect.min().x,
            (rect.min().x - 0.544).abs()
        );
        assert!(
            (rect.max().x - 0.547).abs() < 1e-8,
            "max_x={} err={}",
            rect.max().x,
            (rect.max().x - 0.547).abs()
        );
        assert!(
            (rect.min().y - 0.346).abs() < 1e-8,
            "min_y={} err={}",
            rect.min().y,
            (rect.min().y - 0.346).abs()
        );
        assert!(
            (rect.max().y - 0.348).abs() < 1e-8,
            "max_y={} err={}",
            rect.max().y,
            (rect.max().y - 0.348).abs()
        );

        // Exact self-difference on Web Mercator unit-square polygon yields empty
        let empty = overlay_dissolved(
            vec![vienna_outer.clone()],
            vec![vienna_outer],
            OverlayMode::Difference,
        );
        assert!(empty.0.is_empty());

        // z14 single-cell scale (~6.1e-5 span) difference
        let n = 16384.0;
        let cell_a = MultiPolygon::new(vec![rect_polygon([
            8900.0 / n,
            5700.0 / n,
            8902.0 / n,
            5702.0 / n,
        ])]);
        let cell_b = MultiPolygon::new(vec![rect_polygon([
            8901.0 / n,
            5700.0 / n,
            8902.0 / n,
            5702.0 / n,
        ])]);
        let half = overlay_dissolved(vec![cell_a], vec![cell_b], OverlayMode::Difference);
        assert_eq!(half.0.len(), 1);
        let hb = half.bounding_rect().unwrap();
        assert!(
            (hb.min().x - 8900.0 / n).abs() < 1e-8,
            "hb_min_x={} err={}",
            hb.min().x,
            (hb.min().x - 8900.0 / n).abs()
        );
        assert!(
            (hb.max().x - 8901.0 / n).abs() < 1e-8,
            "hb_max_x={} err={}",
            hb.max().x,
            (hb.max().x - 8901.0 / n).abs()
        );

        // World overview bbox clip at ±85° latitude
        let world_mask = MultiPolygon::new(vec![rect_polygon([-180.0, -85.0, 180.0, 85.0])]);
        let antarctica = Geometry::Polygon(rect_polygon([0.0, -90.0, 20.0, -80.0]));
        let clipped = clip_geometry_by_mask(&antarctica, &world_mask).unwrap();
        let cb = clipped.bounding_rect().unwrap();
        assert!((cb.min().y - (-85.0)).abs() < 1e-12);
        assert!((cb.max().y - (-80.0)).abs() < 1e-12);
        let deep_south = Geometry::Polygon(rect_polygon([0.0, -90.0, 20.0, -86.0]));
        assert!(clip_geometry_by_mask(&deep_south, &world_mask).is_none());

        // Strict bounding-box invariant: non-binary-exact coords (9.2, 47.2) never drift outside bounds
        let box_a = MultiPolygon::new(vec![rect_polygon([9.0, 47.0, 9.2, 47.2])]);
        let box_b = MultiPolygon::new(vec![rect_polygon([8.9, 46.9, 9.2, 47.2])]);
        let inter = overlay_dissolved(vec![box_a], vec![box_b], OverlayMode::Intersection);
        let ib = inter.bounding_rect().unwrap();
        assert!(ib.min().x >= 9.0 && ib.max().x <= 9.2);
        assert!(ib.min().y >= 47.0 && ib.max().y <= 47.2);
    }
}
