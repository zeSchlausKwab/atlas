import { describe, expect, test } from "bun:test";
import { generateSecretKey } from "nostr-tools/pure";
import { nip19 } from "nostr-tools";
import { signOfferWithV4Families } from "../apps/server/discovery";
import {
  formatAdvertisedFipsAddr,
  isPublicUnicastSocketAddr,
} from "../apps/server/native-fips";
import { parseAnnouncement } from "../packages/hashtree/src/announcement";
import type { MapOffer } from "../packages/format/src/catalog";

function sampleOffer(): MapOffer {
  const hash = "a".repeat(64);
  return {
    id: "melbourne-shard-test",
    url: `htree://${hash}`,
    bytes: 723_140_567,
    manifest: {
      format: "atlas",
      version: 1,
      name: "z5/28/19 · Southeast Australia",
      source: {
        url: "https://planet.openstreetmap.org/",
        sha256: "c".repeat(64),
        attribution: "© OpenStreetMap contributors",
      },
      bounds: [135, -40.979898, 146.25, -31.952162],
      minZoom: 5,
      maxZoom: 16,
      features: 1_000,
      peaks: 0,
      places: [],
      capabilities: ["vector-rendering", "map-labels"],
      limitations: [],
      snapshot: "b".repeat(64),
      shard: "z5/28/19",
      tileLayers: ["land", "water", "roads", "buildings"],
    },
    hashtree: {
      version: 1,
      root: hash,
      bytes: 723_140_567,
      chunkBytes: 65536,
      providers: ["https://atlas.earthly.city/hashtree/blobs"],
    },
  };
}

describe("public FIPS underlay address guard", () => {
  test("accepts numeric public IPv4 and IPv6 unicast addresses", () => {
    expect(isPublicUnicastSocketAddr("159.198.47.154:42132")).toBe(true);
    expect(isPublicUnicastSocketAddr("65.109.48.91:51820")).toBe(true);
    expect(isPublicUnicastSocketAddr("[2001:db8::1]:42132")).toBe(true);
    expect(formatAdvertisedFipsAddr("udp", "159.198.47.154:42132")).toBe(
      "udp://159.198.47.154:42132",
    );
    expect(formatAdvertisedFipsAddr("udp", "udp://159.198.47.154:42132")).toBe(
      "udp://159.198.47.154:42132",
    );
  });

  test("rejects private LAN, loopback, unspecified, CGNAT, link-local, multicast, and DNS hostnames", () => {
    for (const bad of [
      "0.0.0.0:42132",
      "127.0.0.1:42132",
      "10.0.0.5:42132",
      "172.16.0.1:42132",
      "172.31.255.254:42132",
      "192.168.0.179:42132",
      "100.64.0.1:42132",
      "169.254.1.1:42132",
      "224.0.0.1:42132",
      "[::]:42132",
      "[::1]:42132",
      "[fd12:3456::1]:42132",
      "[fe80::1]:42132",
      "[ff02::1]:42132",
      "atlas.earthly.city:42132",
      "159.198.47.154:0",
      "159.198.47.154:70000",
    ]) {
      expect(isPublicUnicastSocketAddr(bad)).toBe(false);
      expect(formatAdvertisedFipsAddr("udp", bad)).toBeUndefined();
    }
  });
});

describe("kind:30064 native-peer & fips-addr Nostr relay tags", () => {
  test("signs and parses native-peer and fips-addr tags on public announcements", () => {
    const secret = generateSecretKey();
    const peerNpub = nip19.npubEncode("60f65c2324b82550bfbc51d346d4499318e02bde1109e9451446f3dbfa696aaa");
    const now = Math.floor(Date.now() / 1000);

    const event = signOfferWithV4Families(
      sampleOffer(),
      secret,
      now,
      undefined,
      { name: "Earthly Atlas Node", description: "", region: "eu-central", image: "" },
      { npub: peerNpub, fipsAddr: "udp://159.198.47.154:42132" },
    );

    expect(event.tags).toContainEqual(["native-peer", peerNpub]);
    expect(event.tags).toContainEqual([
      "fips-addr",
      "udp://159.198.47.154:42132",
    ]);

    const parsed = parseAnnouncement(event, now);
    expect(parsed.meta.nativePeer).toBe(peerNpub);
    expect(parsed.meta.fipsAddr).toBe("udp://159.198.47.154:42132");
  });

  test("omits invalid native-peer or DNS fips-addr values cleanly", () => {
    const secret = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const event = signOfferWithV4Families(
      sampleOffer(),
      secret,
      now,
      undefined,
      undefined,
      { npub: "not-a-valid-npub", fipsAddr: "udp://atlas.earthly.city:42132" },
    );
    expect(event.tags.some((t) => t[0] === "native-peer")).toBe(false);
    expect(event.tags.some((t) => t[0] === "fips-addr")).toBe(false);
    const parsed = parseAnnouncement(event, now);
    expect(parsed.meta.nativePeer).toBeUndefined();
    expect(parsed.meta.fipsAddr).toBeUndefined();
  });
});
