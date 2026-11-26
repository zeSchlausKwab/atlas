fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() != 3 {
        return Err("Usage: display-tiles source.sqlite config.json".into());
    }
    atlas_osm_import::tile_display(&args[1], &args[2])
}
