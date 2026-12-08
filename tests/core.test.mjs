// SPDX-License-Identifier: GPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { isUrlAllowedForMedia, detectDrmInManifest } from '../utils/compliance-filter.js';
import { parseHlsManifest, parseDashManifest } from '../utils/muxer.js';
import { parseMagnetUri, decodeBencode, parseTorrentFile } from '../background/torrent-manager.js';
import { DEFAULT_SETTINGS, normalizeSpeedLimit, normalizeConnectionsMode, enqueueStorageOp } from '../utils/storage.js';
import { resolveFilename, computeAutoConnections } from '../background/download-engine.js';
import { getMediaDedupeKey, choosePreferredMedia } from '../background/media-sniffer.js';

test('DEFAULT_SETTINGS enforces privacy-by-default & ToS gate', () => {
  assert.equal(DEFAULT_SETTINGS.isMediaSnifferEnabled, false);
  assert.equal(DEFAULT_SETTINGS.tosAccepted, false);
  assert.equal(DEFAULT_SETTINGS.isInterceptionEnabled, true);
  assert.equal(DEFAULT_SETTINGS.torrentStopSeedingOnComplete, true);
  assert.equal(DEFAULT_SETTINGS.connectionsMode, 'auto');
  assert.equal(DEFAULT_SETTINGS.downloadLimitKbps, 0);
  assert.equal(DEFAULT_SETTINGS.torrentMaxUploadKbps, 0);
});

test('compliance-filter blocks YouTube on chrome build and allows on firefox build', () => {
  const ytChrome = isUrlAllowedForMedia('https://www.youtube.com/watch?v=123', 'chrome');
  assert.equal(ytChrome.allowed, false);
  assert.equal(ytChrome.reason, 'youtube_chrome_policy');

  const gvChrome = isUrlAllowedForMedia('https://rr1---sn.googlevideo.com/videoplayback', 'chrome');
  assert.equal(gvChrome.allowed, false);

  const ytFirefox = isUrlAllowedForMedia('https://www.youtube.com/watch?v=123', 'firefox');
  assert.equal(ytFirefox.allowed, true);

  const ccChrome = isUrlAllowedForMedia('https://archive.org/download/sample/video.mp4', 'chrome');
  assert.equal(ccChrome.allowed, true);
});

test('compliance-filter detects DRM in HLS and DASH manifests', () => {
  const hlsDrm = `#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://example"\n#EXTINF:6.0,\nseg0.ts`;
  const hlsRes = detectDrmInManifest(hlsDrm, 'hls');
  assert.equal(hlsRes.hasDrm, true);

  const dashDrm = `<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></Period></MPD>`;
  const dashRes = detectDrmInManifest(dashDrm, 'dash');
  assert.equal(dashRes.hasDrm, true);
  assert.equal(dashRes.system, 'Widevine');

  const hlsClear = `#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n#EXTINF:6.0,\nseg1.ts`;
  assert.equal(detectDrmInManifest(hlsClear, 'hls').hasDrm, false);
});

test('muxer parses HLS master, media, and rejects DRM manifests', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low/prog.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080
high/prog.m3u8`;
  const parsedMaster = parseHlsManifest(master, 'https://cdn.example.org/video/master.m3u8');
  assert.equal(parsedMaster.type, 'master');
  assert.equal(parsedMaster.variants.length, 2);
  assert.equal(parsedMaster.variants[0].url, 'https://cdn.example.org/video/high/prog.m3u8');

  const media = `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg1.m4s
#EXTINF:4.0,
seg2.m4s`;
  const parsedMedia = parseHlsManifest(media, 'https://cdn.example.org/video/high/prog.m3u8');
  assert.equal(parsedMedia.type, 'media');
  assert.equal(parsedMedia.initSegment, 'https://cdn.example.org/video/high/init.mp4');
  assert.deepEqual(parsedMedia.segments, [
    'https://cdn.example.org/video/high/seg1.m4s',
    'https://cdn.example.org/video/high/seg2.m4s'
  ]);

  const drmMedia = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.org/key"\n#EXTINF:4.0,\nseg1.ts`;
  const rejected = parseHlsManifest(drmMedia, 'https://cdn.example.org/drm.m3u8');
  assert.equal(rejected.drm.hasDrm, true);
  assert.equal(rejected.segments.length, 0);
});

test('muxer parses non-DRM DASH MPD and rejects DRM MPD', () => {
  const clearMpd = `<MPD>
    <BaseURL>https://cdn.example.org/dash/</BaseURL>
    <Period><AdaptationSet><Representation id="1">
      <SegmentList>
        <Initialization sourceURL="init.mp4"/>
        <SegmentURL media="seg1.m4s"/>
        <SegmentURL media="seg2.m4s"/>
      </SegmentList>
    </Representation></AdaptationSet></Period>
  </MPD>`;
  const parsed = parseDashManifest(clearMpd, 'https://cdn.example.org/manifest.mpd');
  assert.equal(parsed.drm.hasDrm, false);
  assert.equal(parsed.initSegment, 'https://cdn.example.org/dash/init.mp4');
  assert.deepEqual(parsed.segments, [
    'https://cdn.example.org/dash/seg1.m4s',
    'https://cdn.example.org/dash/seg2.m4s'
  ]);
});

test('torrent-manager parses magnet URIs and bencoded .torrent files', async () => {
  const magnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=ubuntu.iso&tr=wss%3A%2F%2Ftracker.example.org&ws=https%3A%2F%2Fmirror.example.org%2Fubuntu.iso';
  const m = parseMagnetUri(magnet);
  assert.equal(m.infoHash, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(m.name, 'ubuntu.iso');
  assert.deepEqual(m.wssTrackers, ['wss://tracker.example.org']);
  assert.deepEqual(m.webSeeds, ['https://mirror.example.org/ubuntu.iso']);

  const announceUrl = 'wss://tracker.openweb.org';
  const bencodeStr = `d8:announce${announceUrl.length}:${announceUrl}4:infod6:lengthi1024e4:name8:test.bin12:piece lengthi16384e6:pieces20:12345678901234567890ee`;
  const bytes = new TextEncoder().encode(bencodeStr);
  const decoded = decodeBencode(bytes);
  assert.ok(decoded.infoSlice instanceof Uint8Array);

  const meta = await parseTorrentFile(bytes);
  assert.equal(meta.name, 'test.bin');
  assert.equal(meta.totalLength, 1024);
  assert.equal(meta.infoHash.length, 40);
  assert.deepEqual(meta.wssTrackers, ['wss://tracker.openweb.org']);
});

test('download-engine resolves sanitized filenames from Content-Disposition and URL', () => {
  assert.equal(
    resolveFilename('https://example.org/files/dl?id=1', 'attachment; filename="debian-12.iso"'),
    'debian-12.iso'
  );
  assert.equal(
    resolveFilename('https://example.org/path/archive.tar.gz?token=abc'),
    'archive.tar.gz'
  );
});

test('media-sniffer deduplicates same-ID DASH/MP4 and query-variant streams', () => {
  const dashUrl = 'https://cdn.example.org/media/01ff7da1-9b1f-4402-a3ab.mpd?token=1';
  const mp4Url = 'https://cdn.example.org/media/01ff7da1-9b1f-4402-a3ab.mp4?token=2';
  assert.equal(getMediaDedupeKey(dashUrl), getMediaDedupeKey(mp4Url));

  const dashItem = { url: dashUrl, kind: 'dash', sizeBytes: 4096 };
  const mp4Item = { url: mp4Url, kind: 'mp4', sizeBytes: 10485760 };
  assert.equal(choosePreferredMedia(dashItem, mp4Item).kind, 'mp4');
  assert.equal(choosePreferredMedia(mp4Item, dashItem).kind, 'mp4');

  const largerMp4 = { url: mp4Url, kind: 'mp4', sizeBytes: 20971520 };
  assert.equal(choosePreferredMedia(mp4Item, largerMp4).sizeBytes, 20971520);
});

test('computeAutoConnections scales dynamically from 1 to 16 and normalizeSpeedLimit handles Auto', () => {
  assert.equal(computeAutoConnections(0), 1);
  assert.equal(computeAutoConnections(100 * 1024), 1);
  assert.equal(computeAutoConnections(512 * 1024), 2);
  assert.equal(computeAutoConnections(5 * 1024 * 1024), 4);
  assert.equal(computeAutoConnections(25 * 1024 * 1024), 8);
  assert.equal(computeAutoConnections(100 * 1024 * 1024), 12);
  assert.equal(computeAutoConnections(500 * 1024 * 1024), 16);

  assert.equal(normalizeSpeedLimit(-50), 0);
  assert.equal(normalizeSpeedLimit(0), 0);
  assert.equal(normalizeSpeedLimit('auto'), 0);
  assert.equal(normalizeSpeedLimit(250), 250);

  assert.equal(normalizeConnectionsMode('auto'), 'auto');
  assert.equal(normalizeConnectionsMode(4), 4);
  assert.equal(normalizeConnectionsMode(8), 8);
  assert.equal(normalizeConnectionsMode(12), 12);
  assert.equal(normalizeConnectionsMode(99), 'auto');
});

test('enqueueStorageOp serializes concurrent async operations in order', async () => {
  const order = [];
  await Promise.all([
    enqueueStorageOp(async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push(1);
    }),
    enqueueStorageOp(async () => {
      order.push(2);
    }),
    enqueueStorageOp(async () => {
      order.push(3);
    })
  ]);
  assert.deepEqual(order, [1, 2, 3]);
});

test('Chrome and Firefox manifests validate cleanly and reference existing files', () => {
  const chromeManifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const firefoxManifest = JSON.parse(fs.readFileSync(new URL('../manifest.firefox.json', import.meta.url), 'utf8'));

  assert.equal(chromeManifest.manifest_version, 3);
  assert.equal(chromeManifest.version, '1.0.1');
  assert.ok(chromeManifest.permissions.includes('downloads.ui'));
  assert.ok(chromeManifest.permissions.includes('offscreen'));
  assert.equal(chromeManifest.chrome_url_overrides.downloads, 'ui/dashboard/dashboard.html');
  assert.ok(fs.existsSync(new URL(`../${chromeManifest.background.service_worker}`, import.meta.url)));

  assert.equal(firefoxManifest.manifest_version, 3);
  assert.equal(firefoxManifest.version, '1.0.1');
  assert.ok(!firefoxManifest.permissions.includes('offscreen'));
  assert.ok(!firefoxManifest.permissions.includes('downloads.ui'));
  assert.deepEqual(firefoxManifest.browser_specific_settings.gecko.data_collection_permissions.required, ['none']);
  assert.ok(fs.existsSync(new URL(`../${firefoxManifest.background.scripts[0]}`, import.meta.url)));
});
