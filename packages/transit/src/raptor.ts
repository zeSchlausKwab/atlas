import type { AtlasReader } from "../../format/src/reader";
import {
  dayOfWeekMon0,
  decodeTransitIndex,
  decodeTransitRoutes,
  decodeTransitScheduleBucket,
  decodeTransitStopsCell,
  isServiceActiveOnDate,
  isoDateToInt,
  transitIndexKey,
  transitRoutesKey,
  transitScheduleBucketKey,
  transitStopTile,
  transitStopsCellKey,
  validateFeedId,
  type TransitFeedIndex,
  type TransitFootpath,
  type TransitManifestMetadata,
  type TransitPatternSchedule,
  type TransitRoutesTable,
  type TransitScheduleBucket,
  type TransitStop,
} from "./codec";

const EARTH_RADIUS_M = 6371008.8;
const DEG_TO_RAD = Math.PI / 180;

export interface TransitRouteQuery {
  /** Feed ID under `transit/<feed>/`. Defaults to the archive's first transit feed when omitted. */
  feed?: string;
  /** Origin [lon, lat] WGS84. */
  from: [number, number];
  /** Destination [lon, lat] WGS84. */
  to: [number, number];
  /** Service date in ISO format "YYYY-MM-DD". */
  date: string;
  /** Departure time in seconds since service-day midnight (e.g. 28800 for 08:00:00). */
  departureSeconds: number;
  /** Maximum number of transfers (default: 4; 0 = direct transit only). */
  maxTransfers?: number;
  /** Maximum walking distance in meters for access, egress, and inter-stop footpaths (default: 800). */
  maxWalkMeters?: number;
  /** Walking speed in meters per second (default: 1.35). */
  walkSpeedMps?: number;
  /** Minimum slack when transferring between vehicles in seconds (default: 60). */
  minTransferSeconds?: number;
  /** Maximum total itinerary duration in seconds (default: 43200 = 12h). */
  maxDurationSeconds?: number;
  /** Allow a walk-only itinerary when destination is within maxWalkMeters (default: true). */
  allowWalkOnly?: boolean;
}

export interface TransitStopVisit {
  stopIdx: number;
  stopId: string;
  name: string;
  coordinates: [number, number];
  arrivalSeconds: number;
  departureSeconds: number;
}

export interface WalkLeg {
  mode: "walk";
  fromName: string;
  toName: string;
  fromCoordinates: [number, number];
  toCoordinates: [number, number];
  fromStopId?: string;
  toStopId?: string;
  departureSeconds: number;
  arrivalSeconds: number;
  durationSeconds: number;
  distanceMeters: number;
}

export interface TransitRideLeg {
  mode: "transit";
  routeId: string;
  routeShortName: string;
  routeLongName: string;
  routeType: number;
  routeColor: string;
  agencyName: string;
  tripId: string;
  headsign: string;
  fromStop: TransitStopVisit;
  toStop: TransitStopVisit;
  intermediateStops: TransitStopVisit[];
  departureSeconds: number;
  arrivalSeconds: number;
  durationSeconds: number;
}

export type TransitLeg = WalkLeg | TransitRideLeg;

export interface TransitItinerary {
  departureSeconds: number;
  arrivalSeconds: number;
  durationSeconds: number;
  transfers: number;
  transitLegs: number;
  walkSeconds: number;
  walkDistanceMeters: number;
  legs: TransitLeg[];
}

export interface TransitRouteResult {
  feed: string;
  feedName: string;
  date: string;
  validFrom: string;
  validUntil: string;
  feedExpired: boolean;
  itineraries: TransitItinerary[];
}

function haversineMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

function resolveFeedId(reader: AtlasReader, requested?: string): string {
  if (requested) {
    validateFeedId(requested);
    return requested;
  }
  const meta = reader.index.manifest.transit as
    | TransitManifestMetadata
    | undefined;
  if (meta?.feeds?.length) {
    return meta.feeds[0]!.id;
  }
  const idxBlock = reader.index.blocks.find((b) =>
    /^transit\/[a-z0-9][a-z0-9_-]{0,63}\/index$/.test(b.key),
  );
  if (idxBlock) return idxBlock.key.split("/")[1]!;
  throw new Error("Archive contains no GTF1 transit feeds");
}

function validateCoord(coord: [number, number], label: string) {
  if (
    !Array.isArray(coord) ||
    coord.length !== 2 ||
    !Number.isFinite(coord[0]) ||
    !Number.isFinite(coord[1]) ||
    coord[0] < -180 ||
    coord[0] > 180 ||
    coord[1] < -85.05112878 ||
    coord[1] > 85.05112878
  ) {
    throw new Error(`Invalid ${label} coordinates`);
  }
}

type RoundParent =
  | {
      kind: "walk-origin";
      walkSeconds: number;
      distanceMeters: number;
    }
  | {
      kind: "transit";
      pattern: TransitPatternSchedule;
      tripIndex: number;
      boardPos: number;
      alightPos: number;
      boardStopIdx: number;
      boardRound: number;
      departSeconds: number;
      arriveSeconds: number;
    }
  | {
      kind: "transfer";
      fromStopIdx: number;
      walkSeconds: number;
      distanceMeters: number;
    };

/**
 * Find the earliest active trip in a pattern departing at `stopPos` at or after `minDep`.
 * Handles both FIFO patterns and rare overtaking trips cleanly.
 */
function findEarliestActiveTrip(
  pattern: TransitPatternSchedule,
  stopPos: number,
  minDep: number,
  activeServices: Uint8Array,
  currentTripIdx: number,
): number {
  const m = pattern.stopIndices.length;
  const tCount = pattern.trips.length;
  const ceilingDep =
    currentTripIdx >= 0
      ? pattern.departureTimes[currentTripIdx * m + stopPos]!
      : Infinity;

  let bestTrip = -1;
  let bestDep = ceilingDep;
  for (let t = 0; t < tCount; t++) {
    const svc = pattern.trips[t]!.serviceIdx;
    if (!activeServices[svc]) continue;
    const dep = pattern.departureTimes[t * m + stopPos]!;
    if (dep >= minDep && dep < bestDep) {
      bestDep = dep;
      bestTrip = t;
    }
  }
  return bestTrip;
}

/**
 * Offline multi-round RAPTOR multimodal timetable router operating directly on
 * `GTF1` blocks inside an ATLAS v4 archive via `AtlasReader`.
 */
export async function planTransitRoute(
  reader: AtlasReader,
  query: TransitRouteQuery,
): Promise<TransitRouteResult> {
  validateCoord(query.from, "origin");
  validateCoord(query.to, "destination");
  const yyyymmdd = isoDateToInt(query.date);
  const dowMon0 = dayOfWeekMon0(query.date);
  if (!Number.isFinite(query.departureSeconds) || query.departureSeconds < 0)
    throw new Error("Invalid departureSeconds");

  const departureSeconds = Math.floor(query.departureSeconds);
  const maxTransfers = Math.max(0, Math.floor(query.maxTransfers ?? 4));
  const maxWalkMeters = Math.max(0, query.maxWalkMeters ?? 800);
  const walkSpeedMps = query.walkSpeedMps ?? 1.35;
  if (!Number.isFinite(walkSpeedMps) || walkSpeedMps <= 0)
    throw new Error("walkSpeedMps must be positive");
  const minTransferSeconds = Math.max(
    0,
    Math.floor(query.minTransferSeconds ?? 60),
  );
  const maxDurationSeconds = Math.max(
    60,
    Math.floor(query.maxDurationSeconds ?? 12 * 3600),
  );
  const allowWalkOnly = query.allowWalkOnly !== false;

  const feed = resolveFeedId(reader, query.feed);
  const index: TransitFeedIndex = decodeTransitIndex(
    await reader.block(transitIndexKey(feed)),
  );
  const feedExpired =
    query.date < index.validFrom || query.date > index.validUntil;

  // Evaluate active services on the requested date (including calendar_dates exceptions).
  const activeServices = new Uint8Array(index.services.length);
  let activeServiceCount = 0;
  for (let i = 0; i < index.services.length; i++) {
    if (isServiceActiveOnDate(index.services[i]!, yyyymmdd, dowMon0)) {
      activeServices[i] = 1;
      activeServiceCount++;
    }
  }

  // Direct walk-only candidate (0 transit legs).
  const itineraries: TransitItinerary[] = [];
  let minDestArrival = Infinity;
  const directDistM = haversineMeters(
    query.from[0],
    query.from[1],
    query.to[0],
    query.to[1],
  );
  if (allowWalkOnly && directDistM <= maxWalkMeters) {
    const walkSec = Math.ceil(directDistM / walkSpeedMps);
    const arrSec = departureSeconds + walkSec;
    if (walkSec <= maxDurationSeconds) {
      minDestArrival = arrSec;
      itineraries.push({
        departureSeconds,
        arrivalSeconds: arrSec,
        durationSeconds: walkSec,
        transfers: 0,
        transitLegs: 0,
        walkSeconds: walkSec,
        walkDistanceMeters: Math.round(directDistM),
        legs: [
          {
            mode: "walk",
            fromName: "Origin",
            toName: "Destination",
            fromCoordinates: [...query.from],
            toCoordinates: [...query.to],
            departureSeconds,
            arrivalSeconds: arrSec,
            durationSeconds: walkSec,
            distanceMeters: Math.round(directDistM),
          },
        ],
      });
    }
  }

  if (activeServiceCount === 0 || index.counts.stops === 0) {
    return {
      feed,
      feedName: index.feedName,
      date: query.date,
      validFrom: index.validFrom,
      validUntil: index.validUntil,
      feedExpired,
      itineraries,
    };
  }

  // Lazily loaded stop cache keyed by z12 cell index in index.stopCells[].
  const loadedCells = new Set<number>();
  const stopByIdx = new Map<number, TransitStop>();
  const cellIndexByCoord = new Map<string, number>();
  for (let i = 0; i < index.stopCells.length; i++) {
    const c = index.stopCells[i]!;
    cellIndexByCoord.set(`${c.x}/${c.y}`, i);
  }

  const loadStopCell = async (cellIdx: number) => {
    if (loadedCells.has(cellIdx)) return;
    loadedCells.add(cellIdx);
    const cellRef = index.stopCells[cellIdx];
    if (!cellRef) return;
    const cell = decodeTransitStopsCell(
      await reader.block(
        transitStopsCellKey(feed, cellRef.x, cellRef.y, index.stopCellZoom),
      ),
    );
    for (const s of cell.stops) stopByIdx.set(s.stopIdx, s);
  };

  const ensureStop = async (stopIdx: number): Promise<TransitStop> => {
    const existing = stopByIdx.get(stopIdx);
    if (existing) return existing;
    const cellIdx = index.stopToCellIdx[stopIdx];
    if (cellIdx !== undefined) await loadStopCell(cellIdx);
    const loaded = stopByIdx.get(stopIdx);
    if (!loaded) throw new Error(`Transit stop ${stopIdx} not found in cells`);
    return loaded;
  };

  const findNearbyStops = async (
    point: [number, number],
  ): Promise<Array<{ stop: TransitStop; distanceMeters: number }>> => {
    const latPad = maxWalkMeters / 111_000 + 0.001;
    const lonPad =
      maxWalkMeters /
        (111_000 * Math.max(0.1, Math.cos(point[1] * DEG_TO_RAD))) +
      0.001;
    const [x0, y0] = transitStopTile(
      Math.max(-180, point[0] - lonPad),
      Math.min(85.05112878, point[1] + latPad),
      index.stopCellZoom,
    );
    const [x1, y1] = transitStopTile(
      Math.min(180, point[0] + lonPad),
      Math.max(-85.05112878, point[1] - latPad),
      index.stopCellZoom,
    );
    const candidateCells: number[] = [];
    for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) {
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) {
        const ci = cellIndexByCoord.get(`${x}/${y}`);
        if (ci !== undefined) candidateCells.push(ci);
      }
    }
    for (const ci of candidateCells) await loadStopCell(ci);

    const nearby: Array<{ stop: TransitStop; distanceMeters: number }> = [];
    for (const s of stopByIdx.values()) {
      const dist = haversineMeters(point[0], point[1], s.lon, s.lat);
      if (dist <= maxWalkMeters) {
        nearby.push({ stop: s, distanceMeters: dist });
      }
    }
    nearby.sort((a, b) => a.distanceMeters - b.distanceMeters);
    return nearby;
  };

  const originStops = await findNearbyStops(query.from);
  const destStops = await findNearbyStops(query.to);
  if (!originStops.length || !destStops.length) {
    return {
      feed,
      feedName: index.feedName,
      date: query.date,
      validFrom: index.validFrom,
      validUntil: index.validUntil,
      feedExpired,
      itineraries,
    };
  }

  // Index outgoing footpaths (excluding transfer_type === 3 "not possible").
  const footpathsFrom = new Map<number, TransitFootpath[]>();
  for (const tf of index.transfers) {
    if (tf.transferType === 3) continue;
    let list = footpathsFrom.get(tf.fromStopIdx);
    if (!list) {
      list = [];
      footpathsFrom.set(tf.fromStopIdx, list);
    }
    list.push(tf);
  }

  // Index stopIdx -> bucket indices that contain patterns visiting stopIdx.
  const bucketsForStop = new Map<number, number[]>();
  for (let bIdx = 0; bIdx < index.buckets.length; bIdx++) {
    const b = index.buckets[bIdx]!;
    for (const sIdx of b.stopIndices) {
      let list = bucketsForStop.get(sIdx);
      if (!list) {
        list = [];
        bucketsForStop.set(sIdx, list);
      }
      list.push(bIdx);
    }
  }

  // Lazily loaded schedule buckets + per-stop pattern index for loaded buckets.
  const loadedBuckets = new Map<number, TransitScheduleBucket>();
  const patternsServingStop = new Map<
    number,
    Array<{ pattern: TransitPatternSchedule; pos: number }>
  >();

  const ensureBucketLoaded = async (bucketIdx: number) => {
    if (loadedBuckets.has(bucketIdx)) return;
    const ref = index.buckets[bucketIdx]!;
    const bucket = decodeTransitScheduleBucket(
      await reader.block(transitScheduleBucketKey(feed, ref.bucketId)),
    );
    loadedBuckets.set(bucketIdx, bucket);
    for (const p of bucket.patterns) {
      for (let pos = 0; pos < p.stopIndices.length; pos++) {
        const sIdx = p.stopIndices[pos]!;
        let list = patternsServingStop.get(sIdx);
        if (!list) {
          list = [];
          patternsServingStop.set(sIdx, list);
        }
        list.push({ pattern: p, pos });
      }
    }
  };

  const stopCount = index.counts.stops;
  const maxRounds = maxTransfers + 1;

  // RAPTOR round tables:
  // roundBest[k][s]: earliest arrival at stop s with <= k transit legs (including footpaths).
  // roundAchieved[k][s]: exact round j <= k where roundBest[k][s] was achieved.
  // roundParent[k][s]: backpointer for arrival achieved in round k (transit or footpath).
  // transitTau[k][s] / transitParent[k][s]: arrival achieved DIRECTLY by transit in round k
  //   (kept separate from footpaths so footpath reconstruction never chains or cycles,
  //   and egress walks only start from transit alighting stops!).
  const roundBest: Float64Array[] = [];
  const roundAchieved: Int16Array[] = [];
  const roundParent: Array<Array<RoundParent | undefined>> = [];
  const transitTau: Float64Array[] = [];
  const transitParent: Array<Array<RoundParent | undefined>> = [];

  const tauStar = new Float64Array(stopCount);
  tauStar.fill(Infinity);

  // Round 0: walk from origin to nearby stops.
  const best0 = new Float64Array(stopCount);
  best0.fill(Infinity);
  const ach0 = new Int16Array(stopCount);
  ach0.fill(-1);
  const par0 = new Array<RoundParent | undefined>(stopCount);
  const tTau0 = new Float64Array(stopCount);
  tTau0.fill(Infinity);
  const tPar0 = new Array<RoundParent | undefined>(stopCount);

  let markedStops = new Set<number>();
  for (const { stop, distanceMeters } of originStops) {
    const walkSec = Math.ceil(distanceMeters / walkSpeedMps);
    const arr = departureSeconds + walkSec;
    if (arr < best0[stop.stopIdx]!) {
      best0[stop.stopIdx] = arr;
      ach0[stop.stopIdx] = 0;
      par0[stop.stopIdx] = {
        kind: "walk-origin",
        walkSeconds: walkSec,
        distanceMeters: Math.round(distanceMeters),
      };
      tauStar[stop.stopIdx] = arr;
      markedStops.add(stop.stopIdx);
    }
  }
  roundBest.push(best0);
  roundAchieved.push(ach0);
  roundParent.push(par0);
  transitTau.push(tTau0);
  transitParent.push(tPar0);

  const winningRounds: Array<{
    round: number;
    destStopIdx: number;
    destDistanceMeters: number;
    egressWalkSeconds: number;
    arrivalSeconds: number;
  }> = [];

  for (let k = 1; k <= maxRounds; k++) {
    if (markedStops.size === 0) break;

    const prevBest = roundBest[k - 1]!;
    const prevAch = roundAchieved[k - 1]!;
    const curBest = prevBest.slice();
    const curAch = prevAch.slice();
    const curPar = new Array<RoundParent | undefined>(stopCount);
    const curTransitTau = new Float64Array(stopCount);
    curTransitTau.fill(Infinity);
    const curTransitPar = new Array<RoundParent | undefined>(stopCount);

    // Step 1: Load only schedule buckets touching markedStops and accumulate Q(pattern -> earliestPos).
    const neededBuckets = new Set<number>();
    for (const sIdx of markedStops) {
      for (const bIdx of bucketsForStop.get(sIdx) ?? []) {
        if (!loadedBuckets.has(bIdx)) neededBuckets.add(bIdx);
      }
    }
    for (const bIdx of neededBuckets) await ensureBucketLoaded(bIdx);

    const queue = new Map<TransitPatternSchedule, number>();
    for (const sIdx of markedStops) {
      for (const entry of patternsServingStop.get(sIdx) ?? []) {
        const existingPos = queue.get(entry.pattern);
        if (existingPos === undefined || entry.pos < existingPos) {
          queue.set(entry.pattern, entry.pos);
        }
      }
    }

    // Step 2: Scan each marked pattern from earliest marked stop position.
    const transitMarked = new Set<number>();
    for (const [pattern, startPos] of queue) {
      const m = pattern.stopIndices.length;
      let currentTrip = -1;
      let boardPos = -1;
      let boardStopIdx = -1;
      let boardRound = -1;

      for (let pos = startPos; pos < m; pos++) {
        const sIdx = pattern.stopIndices[pos]!;

        // 2a. Can we alight from currentTrip at sIdx to improve arrival?
        if (currentTrip >= 0) {
          const arr = pattern.arrivalTimes[currentTrip * m + pos]!;
          if (
            arr < tauStar[sIdx]! &&
            arr < minDestArrival &&
            arr - departureSeconds <= maxDurationSeconds
          ) {
            const pRec: RoundParent = {
              kind: "transit",
              pattern,
              tripIndex: currentTrip,
              boardPos,
              alightPos: pos,
              boardStopIdx,
              boardRound,
              departSeconds: pattern.departureTimes[currentTrip * m + boardPos]!,
              arriveSeconds: arr,
            };
            curTransitTau[sIdx] = arr;
            curTransitPar[sIdx] = pRec;
            curBest[sIdx] = arr;
            curAch[sIdx] = k;
            curPar[sIdx] = pRec;
            tauStar[sIdx] = arr;
            transitMarked.add(sIdx);
          }
        }

        // 2b. Can we board an earlier active trip at sIdx from round <= k - 1?
        const prevArr = prevBest[sIdx]!;
        if (prevArr < Infinity) {
          const prevR = prevAch[sIdx]!;
          const prevParent = roundParent[prevR]![sIdx];
          const slack = prevParent?.kind === "transit" ? minTransferSeconds : 0;
          const minDep = prevArr + slack;
          const curDep =
            currentTrip >= 0
              ? pattern.departureTimes[currentTrip * m + pos]!
              : Infinity;
          if (minDep < curDep) {
            const earlierTrip = findEarliestActiveTrip(
              pattern,
              pos,
              minDep,
              activeServices,
              currentTrip,
            );
            if (earlierTrip >= 0) {
              currentTrip = earlierTrip;
              boardPos = pos;
              boardStopIdx = sIdx;
              boardRound = prevR;
            }
          }
        }
      }
    }

    // Step 3: Relax walking footpaths from stops newly improved by transit in round k.
    const nextMarked = new Set<number>(transitMarked);
    for (const sIdx of transitMarked) {
      const tArr = curTransitTau[sIdx]!;
      for (const tf of footpathsFrom.get(sIdx) ?? []) {
        if (tf.transferType === 4 && tf.distanceMeters > maxWalkMeters)
          continue;
        let walkSec: number;
        if (tf.transferType === 4) {
          walkSec = Math.max(
            minTransferSeconds,
            Math.ceil(tf.distanceMeters / walkSpeedMps),
          );
        } else if (tf.transferType === 2) {
          walkSec = Math.max(tf.walkSeconds, minTransferSeconds);
        } else if (tf.transferType === 1) {
          walkSec = tf.walkSeconds;
        } else {
          walkSec = Math.max(
            tf.walkSeconds,
            Math.ceil(tf.distanceMeters / walkSpeedMps),
          );
        }
        const arr = tArr + walkSec;
        if (
          arr < tauStar[tf.toStopIdx]! &&
          arr < minDestArrival &&
          arr - departureSeconds <= maxDurationSeconds
        ) {
          curBest[tf.toStopIdx] = arr;
          curAch[tf.toStopIdx] = k;
          curPar[tf.toStopIdx] = {
            kind: "transfer",
            fromStopIdx: sIdx,
            walkSeconds: walkSec,
            distanceMeters: tf.distanceMeters,
          };
          tauStar[tf.toStopIdx] = arr;
          nextMarked.add(tf.toStopIdx);
        }
      }
    }

    roundBest.push(curBest);
    roundAchieved.push(curAch);
    roundParent.push(curPar);
    transitTau.push(curTransitTau);
    transitParent.push(curTransitPar);

    // Step 4: Evaluate arrivals at destination from stops alighted directly by transit in round k.
    let bestRoundArrival = minDestArrival;
    let bestDest:
      | {
          destStopIdx: number;
          destDistanceMeters: number;
          egressWalkSeconds: number;
          arrivalSeconds: number;
        }
      | undefined;

    for (const { stop, distanceMeters } of destStops) {
      const tArr = curTransitTau[stop.stopIdx]!;
      if (tArr === Infinity) continue;
      const egressWalkSec = Math.ceil(distanceMeters / walkSpeedMps);
      const totalArr = tArr + egressWalkSec;
      if (
        totalArr < bestRoundArrival &&
        totalArr - departureSeconds <= maxDurationSeconds
      ) {
        bestRoundArrival = totalArr;
        bestDest = {
          destStopIdx: stop.stopIdx,
          destDistanceMeters: Math.round(distanceMeters),
          egressWalkSeconds: egressWalkSec,
          arrivalSeconds: totalArr,
        };
      }
    }

    if (bestDest) {
      minDestArrival = bestDest.arrivalSeconds;
      winningRounds.push({ round: k, ...bestDest });
    }

    markedStops = nextMarked;
  }

  // Step 5: Reconstruct exact Pareto-optimal itineraries with full route, headsign, and intermediate stop details.
  if (winningRounds.length > 0) {
    const routesTable: TransitRoutesTable = decodeTransitRoutes(
      await reader.block(transitRoutesKey(feed)),
    );

    for (const win of winningRounds) {
      const reversedLegs: TransitLeg[] = [];
      let totalWalkSec = 0;
      let totalWalkDist = 0;
      let transitLegs = 0;

      const lastStop = await ensureStop(win.destStopIdx);
      const lastAlightArr = transitTau[win.round]![win.destStopIdx]!;
      if (win.destDistanceMeters >= 1 || win.egressWalkSeconds > 0) {
        reversedLegs.push({
          mode: "walk",
          fromName: lastStop.name,
          toName: "Destination",
          fromCoordinates: [lastStop.lon, lastStop.lat],
          toCoordinates: [...query.to],
          fromStopId: lastStop.stopId,
          departureSeconds: lastAlightArr,
          arrivalSeconds: win.arrivalSeconds,
          durationSeconds: win.egressWalkSeconds,
          distanceMeters: win.destDistanceMeters,
        });
        totalWalkSec += win.egressWalkSeconds;
        totalWalkDist += win.destDistanceMeters;
      }

      let curStopIdx = win.destStopIdx;
      let curRound = win.round;
      let firstLegDepartSec = lastAlightArr;
      let useDirectTransit = true;

      while (curRound > 0) {
        let p = useDirectTransit
          ? transitParent[curRound]![curStopIdx]
          : roundParent[curRound]![curStopIdx];
        useDirectTransit = false;
        if (!p)
          throw new Error(
            `RAPTOR backpointer missing at round ${curRound} stop ${curStopIdx}`,
          );

        if (p.kind === "transfer") {
          const fromStop = await ensureStop(p.fromStopIdx);
          const toStop = await ensureStop(curStopIdx);
          const departTransfer = transitTau[curRound]![p.fromStopIdx]!;
          reversedLegs.push({
            mode: "walk",
            fromName: fromStop.name,
            toName: toStop.name,
            fromCoordinates: [fromStop.lon, fromStop.lat],
            toCoordinates: [toStop.lon, toStop.lat],
            fromStopId: fromStop.stopId,
            toStopId: toStop.stopId,
            departureSeconds: departTransfer,
            arrivalSeconds: departTransfer + p.walkSeconds,
            durationSeconds: p.walkSeconds,
            distanceMeters: p.distanceMeters,
          });
          totalWalkSec += p.walkSeconds;
          totalWalkDist += p.distanceMeters;
          curStopIdx = p.fromStopIdx;
          p = transitParent[curRound]![curStopIdx];
          if (!p || p.kind !== "transit") {
            throw new Error(
              `RAPTOR footpath source missing transit leg at round ${curRound} stop ${curStopIdx}`,
            );
          }
        }

        if (p.kind !== "transit")
          throw new Error("Expected transit backpointer in RAPTOR");

        const pat = p.pattern;
        const m = pat.stopIndices.length;
        const trip = pat.trips[p.tripIndex]!;
        const route = routesTable.routes[pat.routeIdx];
        const agency =
          route && route.agencyIdx >= 0
            ? routesTable.agencies[route.agencyIdx]
            : undefined;

        const visitAt = async (pos: number): Promise<TransitStopVisit> => {
          const s = await ensureStop(pat.stopIndices[pos]!);
          return {
            stopIdx: s.stopIdx,
            stopId: s.stopId,
            name: s.name,
            coordinates: [s.lon, s.lat],
            arrivalSeconds: pat.arrivalTimes[p.tripIndex * m + pos]!,
            departureSeconds: pat.departureTimes[p.tripIndex * m + pos]!,
          };
        };

        const fromVisit = await visitAt(p.boardPos);
        const toVisit = await visitAt(p.alightPos);
        const intermediateStops: TransitStopVisit[] = [];
        for (let pos = p.boardPos + 1; pos < p.alightPos; pos++) {
          intermediateStops.push(await visitAt(pos));
        }

        reversedLegs.push({
          mode: "transit",
          routeId: route?.routeId ?? String(pat.routeIdx),
          routeShortName: route?.shortName ?? String(pat.routeIdx),
          routeLongName: route?.longName ?? "",
          routeType: route?.routeType ?? 3,
          routeColor: route?.color ?? "",
          agencyName: agency?.name ?? "",
          tripId: trip.tripId,
          headsign: trip.headsign || pat.headsign,
          fromStop: fromVisit,
          toStop: toVisit,
          intermediateStops,
          departureSeconds: p.departSeconds,
          arrivalSeconds: p.arriveSeconds,
          durationSeconds: p.arriveSeconds - p.departSeconds,
        });
        transitLegs++;
        firstLegDepartSec = p.departSeconds;
        curStopIdx = p.boardStopIdx;
        curRound = p.boardRound;
      }

      // Origin access walk leg (round 0).
      const originP = roundParent[0]![curStopIdx];
      if (!originP || originP.kind !== "walk-origin")
        throw new Error(`RAPTOR missing round-0 origin walk at stop ${curStopIdx}`);
      const firstStop = await ensureStop(curStopIdx);
      let itinDep = firstLegDepartSec;
      if (originP.distanceMeters >= 1 || originP.walkSeconds > 0) {
        const walkDep = Math.max(
          departureSeconds,
          firstLegDepartSec - originP.walkSeconds,
        );
        const walkArr = walkDep + originP.walkSeconds;
        reversedLegs.push({
          mode: "walk",
          fromName: "Origin",
          toName: firstStop.name,
          fromCoordinates: [...query.from],
          toCoordinates: [firstStop.lon, firstStop.lat],
          toStopId: firstStop.stopId,
          departureSeconds: walkDep,
          arrivalSeconds: walkArr,
          durationSeconds: originP.walkSeconds,
          distanceMeters: originP.distanceMeters,
        });
        totalWalkSec += originP.walkSeconds;
        totalWalkDist += originP.distanceMeters;
        itinDep = walkDep;
      }

      const legs = reversedLegs.reverse();
      itineraries.push({
        departureSeconds: itinDep,
        arrivalSeconds: win.arrivalSeconds,
        durationSeconds: win.arrivalSeconds - itinDep,
        transfers: Math.max(0, transitLegs - 1),
        transitLegs,
        walkSeconds: totalWalkSec,
        walkDistanceMeters: totalWalkDist,
        legs,
      });
    }
  }

  // Sort Pareto-optimal itineraries by earliest arrival first, tie-break by fewest transfers.
  itineraries.sort(
    (a, b) => a.arrivalSeconds - b.arrivalSeconds || a.transfers - b.transfers,
  );

  return {
    feed,
    feedName: index.feedName,
    date: query.date,
    validFrom: index.validFrom,
    validUntil: index.validUntil,
    feedExpired,
    itineraries,
  };
}
