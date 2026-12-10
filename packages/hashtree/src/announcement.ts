import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools/pure';
import { parseCatalog, type MapOffer } from '../../format/src/catalog';
import { HASH } from './offer';
import {
  GEOHASH_PATTERN,
  GLOBAL_TAG,
  Z5_TILE_PATTERN,
  offerSpatialTags,
  type SpatialTagMetadata,
} from './spatial-tags';
export const MAP_KIND = 30064;
export type AnnouncementMeta = SpatialTagMetadata;
export function relayUrl(value: string) {
  const u = new URL(value);
  if (!['ws:', 'wss:'].includes(u.protocol) || u.username || u.password || u.hash)
    throw new Error('Invalid relay URL');
  return u.href;
}
export function mapAnnouncement(
  offer: MapOffer,
  secret: Uint8Array,
  time = Math.floor(Date.now() / 1000),
): Event {
  if (!offer.hashtree) throw new Error('Index this map with Hashtree first');
  const event = finalizeEvent(
    {
      kind: MAP_KIND,
      created_at: time,
      tags: [
        ['d', `atlas/${offer.id}`],
        ['l', 'hashtree'],
        ['t', 'atlas-map'],
        ['hash', offer.hashtree.root],
        ['expiration', String(time + 7 * 86400)],
        ...offerSpatialTags(offer),
      ],
      content: JSON.stringify({
        version: 1,
        map: { ...offer, manifest: { ...offer.manifest, places: [] } },
      }),
    },
    secret,
  );
  parseAnnouncement(event, time);
  return event;
}
export function parseAnnouncement(
  event: unknown,
  now = Math.floor(Date.now() / 1000),
): { event: Event; offer: MapOffer; meta: AnnouncementMeta } {
  if (JSON.stringify(event).length > 256 * 1024) throw new Error('Oversized map announcement');
  // Caller-owned nostr-tools objects may carry a cached verification symbol.
  const e = JSON.parse(JSON.stringify(event)) as Event;
  if (
    !e ||
    e.kind !== MAP_KIND ||
    !verifyEvent(e) ||
    e.created_at > now + 300 ||
    !e.tags.some((t) => t[0] === 'l' && t[1] === 'hashtree') ||
    !e.tags.some((t) => t[0] === 't' && t[1] === 'atlas-map')
  )
    throw new Error('Invalid signed map announcement');
  const tag = (key: string) => {
    const ts = e.tags.filter((t) => t[0] === key);
    if (ts.length !== 1) throw new Error(`Invalid ${key} tag`);
    return ts[0]![1]!;
  };
  const expiration = Number(tag('expiration'));
  if (
    !Number.isSafeInteger(expiration) ||
    expiration <= now ||
    expiration > e.created_at + 7 * 86400
  )
    throw new Error('Expired map announcement');
  if (e.tags.some((t) => ['key', 'encryptedKey', 'selfEncryptedKey'].includes(t[0]!)))
    throw new Error('Encrypted map offers are not supported yet');
  const content = JSON.parse(e.content);
  if (content.version !== 1) throw new Error('Unsupported map announcement');
  const offer = parseCatalog({ maps: [content.map] }, content.map.url)[0]!;
  if (!offer.hashtree || offer.hashtree.root !== tag('hash') || tag('d') !== `atlas/${offer.id}`)
    throw new Error('Map root or identity mismatch');

  const epochTags = e.tags.filter((t) => t[0] === 'epoch');
  if (epochTags.length > 1) throw new Error('Invalid epoch tag');
  let epoch: string | undefined;
  if (epochTags.length === 1) {
    const value = epochTags[0]![1];
    if (typeof value !== 'string' || !HASH.test(value))
      throw new Error('Invalid epoch tag');
    if (offer.manifest.source?.sha256 && offer.manifest.source.sha256 !== value)
      throw new Error('Map epoch mismatch');
    epoch = value;
  }

  const sourceDateTags = e.tags.filter((t) => t[0] === 'source-date');
  if (sourceDateTags.length > 1) throw new Error('Invalid source-date tag');
  let sourceDate: string | undefined;
  if (sourceDateTags.length === 1) {
    const value = sourceDateTags[0]![1];
    if (typeof value !== 'string' || !value.trim() || value.length > 64)
      throw new Error('Invalid source-date tag');
    const manifestDate = offer.manifest.source?.extraction?.sourceDate?.trim();
    if (manifestDate && manifestDate !== value)
      throw new Error('Map source-date mismatch');
    sourceDate = value;
  }

  const bytesTags = e.tags.filter((t) => t[0] === 'bytes');
  if (
    bytesTags.length > 1 ||
    (bytesTags.length === 1 && bytesTags[0]![1] !== String(offer.bytes))
  )
    throw new Error('Map bytes tag mismatch');

  const bboxTags = e.tags.filter((t) => t[0] === 'bbox');
  if (bboxTags.length > 1) throw new Error('Invalid bbox tag');
  if (bboxTags.length === 1) {
    const parts = (bboxTags[0]![1] ?? '').split(',');
    if (
      parts.length !== 4 ||
      !parts.every((p) => p.length > 0 && Number.isFinite(Number(p)))
    )
      throw new Error('Invalid bbox tag');
  }

  const geohashes = [
    ...new Set(
      e.tags
        .filter(
          (t) =>
            t[0] === 'g' &&
            typeof t[1] === 'string' &&
            GEOHASH_PATTERN.test(t[1]),
        )
        .map((t) => t[1]!),
    ),
  ];
  const z5Tiles = [
    ...new Set(
      e.tags
        .filter(
          (t) =>
            t[0] === 't' &&
            typeof t[1] === 'string' &&
            Z5_TILE_PATTERN.test(t[1]),
        )
        .map((t) => t[1]!),
    ),
  ];
  const global = e.tags.some((t) => t[0] === 't' && t[1] === GLOBAL_TAG);
  const capabilities = [
    ...new Set(
      e.tags
        .filter(
          (t) =>
            t[0] === 'cap' &&
            typeof t[1] === 'string' &&
            t[1].length > 0 &&
            t[1].length <= 64,
        )
        .map((t) => t[1]!),
    ),
  ];

  const nativePeerRaw = e.tags.find(
    (t) =>
      t[0] === 'native-peer' &&
      typeof t[1] === 'string' &&
      /^npub1[02-9ac-hj-np-z]{58}$/i.test(t[1].trim()),
  )?.[1];
  const nativePeer = nativePeerRaw ? nativePeerRaw.trim().toLowerCase() : undefined;

  const fipsAddrRaw = e.tags.find(
    (t) =>
      t[0] === 'fips-addr' &&
      typeof t[1] === 'string' &&
      /^(udp|tcp):\/\/(\[[0-9a-fA-F:]+\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3}):[0-9]{1,5}$/i.test(
        t[1].trim(),
      ),
  )?.[1];
  const fipsAddr = fipsAddrRaw ? fipsAddrRaw.trim().toLowerCase() : undefined;

  const meta: AnnouncementMeta = {
    geohashes,
    z5Tiles,
    global,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(sourceDate !== undefined ? { sourceDate } : {}),
    capabilities,
    ...(nativePeer !== undefined ? { nativePeer } : {}),
    ...(fipsAddr !== undefined ? { fipsAddr } : {}),
  };
  return { event: e, offer, meta };
}
