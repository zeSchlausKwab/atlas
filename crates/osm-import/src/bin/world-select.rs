fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() != 4 {
        return Err("Usage: world-select source.osm.pbf scratch-directory profile-json".into());
    }
    atlas_osm_import::select_world(&args[1], &args[2], &args[3])
}
