import {
  includesAdminLevel,
  boundarySelectionNote,
} from "../../boundaries/src/selection";
import { writeSceneExcerpt } from "../../scene/src/select";
import { ObjectWriter } from "../../objects/src/build";
import {
  objectRecords,
  objectGeometry,
  objectTopology,
} from "../../objects/src/index";
import { BoundaryWriter } from "../../boundaries/src/build";
import {
  boundaryRecords,
  boundaryFeature,
  BOUNDARY_ROOT,
} from "../../boundaries/src/index";
import { readSearchCell } from "../../geocoding/src/cell-pages";
import { selectedPeaks } from "../../format/src/peaks";
import { rm } from "node:fs/promises";
import { PagedSearchBuilder } from "../../geocoding/src/paged-build";
import { STREET_ZOOM } from "../../geocoding/src/paging";
import { locations, streets } from "../../geocoding/src/index";
import type { Polygon as GeoPolygon } from "geojson";
import { geomIntersects } from "../../spatial/src/geom";
import { StreamWriter } from "../../cli/src/stream-writer";
import { zstdDecompress } from "../../format/src/zstd";
import {
  HEADER_SIZE,
  project,
  sha256,
  spatialAddress,
  type Manifest,
  type Peak,
  type RoutingCellZoom,
  type TransportMetadata,
  type TransportMode,
} from "../../format/src/index";
import { AtlasReader } from "../../format/src/reader";
import { splitTile, tileRecords } from "../../format/src/tiles";
import { type MapFeature } from "../../features/src/index";
import { readFeatureCell } from "../../features/src/pages";
import { PagedFeatureWriter } from "../../features/src/paged-build";
import { decodeLabels } from "../../labels/src/index";
import { decodePlaces, encodePlaces } from "../../labels/src/places";
import type { Position } from "../../geocoding/src/model";
import {
  bounds,
  inside,
  clipSegment,
  interpolate,
  type Polygon,
} from "../../offline/src/geometry";
import {
  planPreparation,
  type PackageSelection,
  type PreparationProgress,
} from "./selection";
export function clipLine(line: Position[], polygon: Polygon): Position[][] {
  const parts: Position[][] = [];
  let part: Position[] | undefined;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!,
      b = line[i]!,
      intervals = clipSegment(a, b, polygon);
    if (!intervals.length) part = undefined;
    for (const [lo, hi] of intervals) {
      const start = interpolate(a, b, lo),
        end = interpolate(a, b, hi),
        last = part?.at(-1);
      if (
        part &&
        last &&
        Math.hypot(last[0] - start[0], last[1] - start[1]) < 1e-12
      )
        part.push(end);
      else {
        part = [start, end];
        parts.push(part);
      }
      if (hi < 1) part = undefined;
    }
  }
  return parts;
}
export async function preparePackage(
  reader: AtlasReader,
  s: PackageSelection,
  output: string,
  signal: AbortSignal,
  report: (p: PreparationProgress) => void,
) {
  if (s.compactWorld)
    throw new Error(
      "Compact world preparation applies to a planet PBF; Atlas excerpts retain their source geometry and precision metadata",
    );
  const p: PreparationProgress = {
    phase: "planning",
    message: "Reading directory pages…",
    completed: 0,
    total: 0,
    readBytes: 0,
    writtenBytes: 0,
  };
  let rawReadBytes = 0;
  const emit = (message: string) => {
    p.message = message;
    p.readBytes = reader.bytesRead + rawReadBytes;
    report({ ...p });
  };
  const plan = await planPreparation(reader, s, signal, emit),
    m = reader.index.manifest;
  p.total = plan.blocks.length;
  p.phase = "packing";
  const writer = await new StreamWriter(output, s.maxBytes).open(),
    encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  const featureWriter = new PagedFeatureWriter(writer);
  const region: GeoPolygon = {
    type: "Polygon",
    coordinates: [[...s.polygon, s.polygon[0]!]],
  };
  const profiles: TransportMetadata["profiles"] = {},
    profileZooms: Partial<Record<TransportMode, Set<RoutingCellZoom>>> = {},
    heights = { tagged: 0, estimated: 0, missing: 0, maxMeters: 0 };
  for (const mode of s.profiles) {
    profiles[mode] = {
      ...m.transport!.profiles[mode]!,
      count: 0,
      nodes: 0,
      segments: 0,
      turns: 0,
    };
    profileZooms[mode] = new Set();
  }
  const decoder = new TextDecoder();
  const accountRoutingCell = (key: string, decoded: Uint8Array) => {
    const mode = s.profiles.find((mode) =>
      key.startsWith(profiles[mode]!.prefix + "/"),
    )!;
    const profile = profiles[mode]!,
      v = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength),
      magic = decoder.decode(decoded.subarray(0, 4)),
      addr = spatialAddress(key);
    if (addr && (addr.z === 11 || addr.z === 8)) {
      if (
        decoded.length < 44 ||
        magic !== "MLD1" ||
        v.getUint32(4, true) !== addr.z ||
        !(
          profile.overlayCodec === "mld1" ||
          profile.codec === "mld1" ||
          profile.codec === "rcl4"
        )
      )
        throw new Error(`Expected MLD1 routing overlay cell for ${key}`);
      profile.count++;
      profileZooms[mode]!.add(addr.z as RoutingCellZoom);
      return;
    }
    if (decoded.length < 36 || magic !== profile.codec.toUpperCase())
      throw new Error("Expected RCL2/RCL3/RCL4 transport cells");
    profile.count++;
    profile.nodes += v.getUint32(20, true);
    profile.segments += v.getUint32(24, true);
    profile.turns += v.getUint32(28, true);
    profileZooms[mode]!.add(profile.zoom);
  };
  let peakCount = 0;
  let search: PagedSearchBuilder | undefined;
  const searchPath = output + ".search.sqlite";
  const rebuildSearch = async (
    kind: "locations" | "streets",
    rootBytes: Uint8Array,
  ) => {
    if (!search) {
      await rm(searchPath, { force: true });
      await rm(searchPath + "-journal", { force: true });
      search = new PagedSearchBuilder(searchPath);
    }
    const root = JSON.parse(new TextDecoder().decode(rootBytes));
    const box = bounds(s.polygon),
      n = 2 ** STREET_ZOOM;
    const nw = project(box[0], box[3]),
      se = project(box[2], box[1]);
    const pages =
      root.schema === `${kind}-paged-v1`
        ? await reader.spatial(
            `search/${kind}-data`,
            STREET_ZOOM,
            Math.max(0, Math.floor(nw[0] * n)),
            Math.min(n - 1, Math.floor(se[0] * n)),
            Math.max(0, Math.floor(nw[1] * n)),
            Math.min(n - 1, Math.floor(se[1] * n)),
          )
        : [{ key: `search/${kind}` }];
    for (const page of pages) {
      signal.throwIfAborted();
      for await (const bytes of readSearchCell(
        reader,
        page.key,
        kind,
        box,
        signal,
      )) {
        if (kind === "locations") {
          for (const { record } of locations(bytes))
            if (inside(record.coordinates, s.polygon))
              search.addLocation(record);
        } else {
          // The disk-backed primary key deduplicates streets repeated in adjacent cells.
          for (const { street } of streets(bytes))
            for (const coordinates of clipLine(street.coordinates, s.polygon))
              search.addStreet({ ...street, coordinates });
        }
      }
      reader.cache.delete(page.key);
      emit(`Selecting ${page.key}`);
    }
  };
  try {
    if (s.featureKinds.includes("objects")) {
      const ow = new ObjectWriter(writer, output + ".objects-index.sqlite");
      ow.report.profile = "selected-objects";
      try {
        for await (const row of objectRecords(
          reader,
          {
            bounds: bounds(s.polygon),
            includeDependencies: true,
            includeUnlocated: true,
          },
          signal,
          emit,
        )) {
          const geometry = await objectGeometry(reader, row, signal);
          if (geometry && !geomIntersects(geometry, region)) continue;
          await ow.add({
            id: row.id,
            tags: row.tags,
            geometry: geometry ?? null,
            geometryStatus: row.geometryStatus,
            dependencyOnly: row.dependencyOnly,
            ...(await objectTopology(reader, row, signal)),
          });
        }
        await ow.finish(emit);
      } finally {
        ow.close();
      }
    }
    if (s.featureKinds.includes("boundaries")) {
      const boundaries = new BoundaryWriter(writer, s.boundaryMaxAdminLevel);
      for await (const row of boundaryRecords(
        reader,
        bounds(s.polygon),
        signal,
        emit,
      )) {
        if (!includesAdminLevel(row.tags, s.boundaryMaxAdminLevel)) continue;
        const f = await boundaryFeature(reader, row);
        if (geomIntersects(f, region))
          await boundaries.add({
            ...f,
            properties: { ...f.properties, boundaryRefs: row.relatedIds },
          });
      }
      await boundaries.finish();
    }
    if (s.aiScene) await writeSceneExcerpt(reader, s.polygon, signal, writer);
    for (const b of plan.blocks) {
      if (b.key.startsWith("ai-scene/")) continue;
      // Included in the acquisition plan as dependencies, consumed by their root builder.
      if (
        (b.key.startsWith("search/") &&
          !["search/locations", "search/streets"].includes(b.key)) ||
        b.key.startsWith("labels/settlements/") ||
        b.key.startsWith("query/peaks-data/")
      ) {
        p.completed++;
        continue;
      }
      if (
        b.key.startsWith("boundaries/") ||
        b.key.startsWith("boundary-display/") ||
        b.key.startsWith("objects/")
      ) {
        p.completed++;
        continue;
      }
      signal.throwIfAborted();
      if (/^features\/(attributes|geometry)\//.test(b.key)) {
        p.completed++;
        continue;
      }
      emit(`Packing ${b.key}`);
      const isUnmodifiedSplitTile = b.key.startsWith("tile/") && !!m.tileLayers;
      const isRasterTile = b.key.startsWith("raster/");
      const isRoutingBlock = b.key.startsWith("routing/");
      if (
        !reader.offline &&
        (isUnmodifiedSplitTile || isRasterTile || isRoutingBlock)
      ) {
        const start = HEADER_SIZE + b.offset;
        const stored = await reader.source.read(
          start,
          start + b.length,
          signal,
        );
        rawReadBytes += stored.length;
        signal.throwIfAborted();
        if (b.key.startsWith("tile/buildings/") || isRoutingBlock) {
          if ((await sha256(stored)) !== b.hash)
            throw new Error(`Integrity check failed: ${b.key}`);
          const decoded =
            b.codec === "zstd"
              ? zstdDecompress(
                  stored,
                  b.rawLength ?? 768 * 1024 * 1024,
                  b.rawLength !== undefined,
                )
              : b.codec === "gzip"
                ? Bun.gunzipSync(stored as Uint8Array<ArrayBuffer>)
                : stored;
          if (
            (b.codec === "gzip" || b.codec === "zstd") &&
            b.rawLength !== undefined &&
            decoded.length !== b.rawLength
          )
            throw new Error("Decoded block size mismatch");
          if (b.key.startsWith("tile/buildings/")) {
            for (const record of tileRecords(decoded))
              if (record.class === 2) {
                const h = record.height;
                heights[
                  h && (h.source & 3) === 1
                    ? "tagged"
                    : h && (h.source & 3) === 2
                      ? "estimated"
                      : "missing"
                ]++;
                heights.maxMeters = Math.max(
                  heights.maxMeters,
                  h?.height ?? 0,
                  h?.minHeight ?? 0,
                );
              }
          } else {
            accountRoutingCell(b.key, decoded);
          }
        }
        // Copy verified raw compressed bytes directly without re-gzipping.
        await writer.add(
          {
            key: b.key,
            bytes: stored,
            features: b.features,
            codec: b.codec,
            rawLength: b.rawLength,
            ...(b.z === undefined ? {} : { z: b.z, x: b.x, y: b.y }),
          },
          { compress: false, expectedHash: b.hash },
        );
        p.completed++;
        p.writtenBytes = writer.bytesWritten;
        continue;
      }
      const bytes = await reader.block(b.key);
      signal.throwIfAborted();
      let outputBytes = bytes,
        features = b.features,
        keep = true;
      if (b.key.startsWith("tile/")) {
        for (const record of tileRecords(bytes))
          if (record.class === 2) {
            const h = record.height;
            heights[
              h && (h.source & 3) === 1
                ? "tagged"
                : h && (h.source & 3) === 2
                  ? "estimated"
                  : "missing"
            ]++;
            heights.maxMeters = Math.max(
              heights.maxMeters,
              h?.height ?? 0,
              h?.minHeight ?? 0,
            );
          }
        if (!m.tileLayers) {
          for (const part of splitTile(bytes))
            if (s.layers.includes(part.layer))
              await writer.add({
                key: `tile/${part.layer}/${b.z}/${b.x}/${b.y}`,
                bytes: part.bytes,
                z: b.z,
                x: b.x,
                y: b.y,
                features: part.features,
              });
          keep = false;
        }
      } else if (b.key === "labels/places") {
        const root = JSON.parse(new TextDecoder().decode(bytes));
        if (root.schema === "places-paged-v1") {
          if (root.zoom !== 8) throw Error("Invalid settlement page grid");
          const overview = decodePlaces(encodePlaces(root.overview)).filter(
            (v) => inside(v.coordinates, s.polygon),
          );
          features = 0;
          for (const page of plan.blocks.filter((b) =>
            b.key.startsWith("labels/settlements/"),
          )) {
            signal.throwIfAborted();
            const values = decodePlaces(await reader.block(page.key)).filter(
              (v) => inside(v.coordinates, s.polygon),
            );
            if (values.length)
              await writer.add({
                key: page.key,
                bytes: encodePlaces(values),
                features: values.length,
              });
            features += values.length;
            reader.cache.delete(page.key);
            emit(`Selecting ${page.key}`);
          }
          outputBytes = encode({
            schema: "places-paged-v1",
            zoom: 8,
            overview,
          });
          keep = features > 0 || overview.length > 0;
        } else {
          const values = decodePlaces(bytes).filter((v) =>
            inside(v.coordinates, s.polygon),
          );
          outputBytes = encodePlaces(values);
          features = values.length;
          keep = !!features;
        }
      } else if (b.key.startsWith("labels/")) {
        const data = decodeLabels(bytes);
        data.pois = s.pois
          ? data.pois.filter((v) => inside(v.coordinates, s.polygon))
          : [];
        data.roads = s.streetNames
          ? data.roads.flatMap((v) =>
              clipLine(v.coordinates, s.polygon).map((coordinates) => ({
                ...v,
                coordinates,
              })),
            )
          : [];
        features = data.pois.length + data.roads.length;
        outputBytes = encode(data);
        keep = !!features;
      } else if (b.key.startsWith("features/")) {
        if (!/^features\/(attributes|geometry)\//.test(b.key)) {
          async function* selectedFeatures() {
            for await (const f of readFeatureCell(
              reader,
              b.key,
              bounds(s.polygon),
              true,
              signal,
            ))
              if (geomIntersects(f.geometry!, region)) yield f as MapFeature;
          }
          await featureWriter.cell(b.key, selectedFeatures(), signal);
        }
        keep = false;
      } else if (b.key === "search/locations" || b.key === "search/streets") {
        await rebuildSearch(
          b.key === "search/locations" ? "locations" : "streets",
          bytes,
        );
        keep = false;
      } else if (b.key === "query/peaks") {
        const values = await selectedPeaks(reader, s.polygon);
        peakCount = features = values.length;
        outputBytes = encode(values);
      } else if (b.key.startsWith("routing/")) {
        accountRoutingCell(b.key, bytes);
      }
      if (keep)
        await writer.add({
          key: b.key,
          bytes: outputBytes,
          features,
          ...(b.z === undefined ? {} : { z: b.z, x: b.x, y: b.y }),
        });
      reader.cache.delete(b.key);
      p.completed++;
      p.writtenBytes = writer.bytesWritten;
    }
    signal.throwIfAborted();
    if (search)
      await search.finish(
        writer,
        { search: s.search, reverse: s.reverse },
        signal,
        emit,
      );
    const caps: string[] = [],
      layers = s.layers.filter((l) => writer.hasPrefix(`tile/${l}/`)),
      featureKinds = s.featureKinds.filter((k) =>
        k === "objects"
          ? writer.has("objects/index")
          : k === "boundaries"
            ? writer.has(BOUNDARY_ROOT)
            : writer.hasPrefix(`features/${k}/`),
      );
    if (layers.length) caps.push("vector-rendering");
    if (layers.includes("buildings") && m.buildingHeights)
      caps.push("building-heights");
    if (writer.hasPrefix("labels/")) caps.push("map-labels");
    if (writer.has("search/locations")) {
      caps.push("location-search");
      if (m.semantics) caps.push("semantic-locations");
      if (m.semantics?.addresses === "osm-explicit")
        caps.push("address-search");
    }
    if (writer.has("search/streets")) caps.push("reverse-street");
    if (writer.has("ai-scene/index")) caps.push("ai-scene");
    if (writer.has("query/peaks")) caps.push("peak-query");
    if (featureKinds.length) caps.push("feature-extraction");
    if (featureKinds.includes("objects")) {
      caps.push("source-objects");
      if (m.capabilities.includes("land-sea-surfaces"))
        caps.push("land-sea-surfaces");
    }
    if (featureKinds.includes("boundaries"))
      caps.push("administrative-boundaries", "boundary-rendering");
    for (const mode of s.profiles) {
      const profile = profiles[mode]!;
      if (!profile.count && !m.transport?.federation) {
        delete profiles[mode];
        continue;
      }
      const seenZooms = [...(profileZooms[mode] ?? [])].sort((a, b) => b - a);
      const hasMld = seenZooms.some((z) => z === 11 || z === 8);
      if (profile.zooms) {
        profile.zooms = seenZooms.length ? seenZooms : [profile.zoom];
      }
      if (!hasMld && profile.overlayCodec === "mld1") {
        delete profile.overlayCodec;
      }
    }
    if (Object.keys(profiles).length) caps.push("transport-routing");
    const rasters = (m.rasters ?? []).filter((r) =>
      writer.hasPrefix(`raster/${r.id}/`),
    );
    if (rasters.length) caps.push("raster-rendering");
    const manifest: Omit<Manifest, "snapshot"> = {
      ...m,
      // Pixel tiles retain their native extent; the selection clips display coverage.
      rasters: rasters.length ? rasters : undefined,
      families: m.families || s.aiScene ? [] : undefined,
      name: s.name.trim(),
      bounds: bounds(s.polygon),
      minZoom: s.minZoom,
      maxZoom: s.maxZoom,
      features: writer.featureCount("tile/"),
      featureCountKind: "tile-records",
      peaks: peakCount,
      places: s.placeNames
        ? m.places.filter((v) => inside(v.coordinates, s.polygon))
        : [],
      tileLayers: layers,
      featureKinds,
      featureZoom: featureKinds.length ? m.featureZoom : undefined,
      featureSchema: featureKinds.length ? 2 : undefined,
      labelZoom: caps.includes("map-labels") ? m.labelZoom : undefined,
      buildingHeights: caps.includes("building-heights") ? heights : undefined,
      transport: caps.includes("transport-routing")
        ? {
            version: 1,
            federation: m.transport!.federation,
            profiles,
            statistics: "cell-records",
            graphSnapshot: m.transport!.graphSnapshot ?? m.snapshot,
          }
        : undefined,
      capabilities: caps,
      semantics: s.search ? m.semantics : undefined,
      selection: {
        polygon: s.polygon,
        parentSnapshot: m.snapshot,
        boundaryPolicy:
          "intersecting-display-and-raster-tiles; intersecting-source-objects; clipped-labels-and-search; padded-whole-routing-cells",
        ...(caps.includes("transport-routing")
          ? { routingPaddingCells: s.paddingCells }
          : {}),
      },
      limitations: [
        ...boundarySelectionNote(s.boundaryMaxAdminLevel),
        ...m.limitations,
        "Host excerpt: display tiles and whole source objects may extend outside the polygon. Routing uses whole cells with padding; a search leaving included coverage reports missing data. Transport counts sum cell records, including duplicates.",
      ],
    };
    delete (manifest as Partial<Manifest>).snapshot;
    if (!writer.blockCount && caps.includes("transport-routing"))
      await writer.add({
        key: "acquisition/coverage",
        bytes: encode({ version: 1, empty: true }),
      });
    if (!writer.blockCount)
      throw new Error("No objects remain inside this selection.");
    p.phase = "indexing";
    emit("Writing the package directory and publishing the file…");
    const size = await writer.finish(manifest);
    signal.throwIfAborted();
    p.writtenBytes = size;
    return { size, manifest };
  } catch (e) {
    await writer.abort();
    throw e;
  } finally {
    await search?.dispose();
  }
}
