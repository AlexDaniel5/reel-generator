/**
 * Build a replayable dataset from a Kick VOD: chat replay + audio/motion
 * features, in the same format the live monitor logs. Lets the detector be
 * tuned against a real past broadcast (e.g. xQc's last stream).
 *
 *   npx tsx --env-file=.env scripts/kick-vod-dataset.ts <channelSlug> <vodUuid> <fromSec> <durSec>
 *
 * Output: storage/live-logs/vod-<uuid8>-<from>/{chat,audio}.jsonl + meta.json
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { config } from "@/lib/config";
import { run } from "@/lib/video/ffmpeg";
import { getChannelInfo, getChatReplay, KICK_UA } from "@/lib/live/kick";
import { parseEmotes } from "@/lib/live/chat";
import { parseMasterPlaylist, parseMediaPlaylist } from "@/lib/live/hls";
import { decodeSegment, framesFromPcm, motionFromGray } from "@/lib/live/audio";

const [slug, uuid, fromArg, durArg] = process.argv.slice(2);
if (!slug || !uuid) throw new Error("usage: kick-vod-dataset <slug> <vodUuid> <fromSec> <durSec>");
const fromSec = Number(fromArg ?? 0);
const durSec = Number(durArg ?? 3600);

async function getText(url: string): Promise<string> {
  const r = await fetch(url, { headers: { "User-Agent": KICK_UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 80)}`);
  return r.text();
}

async function main() {
  const info = await getChannelInfo(slug!);
  const { stdout } = await run(config.videoSource.ytdlpPath, ["-g", "-f", "160p/360p/worst", "--no-warnings", `https://kick.com/${slug}/videos/${uuid}`], { timeoutMs: 120_000 });
  let mediaUrl = stdout.trim().split(/\r?\n/).pop()!;
  let text = await getText(mediaUrl);
  if (text.includes("#EXT-X-STREAM-INF")) {
    const v = parseMasterPlaylist(text, mediaUrl).sort((a, b) => a.height - b.height)[0]!;
    mediaUrl = v.url;
    text = await getText(mediaUrl);
  }
  const { segments } = parseMediaPlaylist(text, mediaUrl);
  // VOD content clock: PDT if the playlist has it, else stream start + offset.
  const vods = (await (await fetch(`https://kick.com/api/v2/channels/${slug}/videos`, { headers: { "User-Agent": KICK_UA } })).json()) as Array<{ start_time: string; video?: { uuid?: string } }>;
  const vod = vods.find((v) => v.video?.uuid === uuid);
  const streamStart = vod ? Date.parse(vod.start_time.replace(" ", "T") + "Z") : Date.now();
  let off = 0;
  const timed = segments.map((s) => {
    const t = s.pdt ?? streamStart + off;
    off += s.durationMs;
    return { ...s, t, off: off - s.durationMs };
  });
  const sel = timed.filter((s) => s.off >= fromSec * 1000 && s.off < (fromSec + durSec) * 1000);
  if (!sel.length) throw new Error("no segments in range");
  const t0 = sel[0]!.t;
  const t1 = sel[sel.length - 1]!.t + sel[sel.length - 1]!.durationMs;
  console.log(`VOD segments ${sel.length}, content ${new Date(t0).toISOString()} → ${new Date(t1).toISOString()} (pdt in playlist: ${segments[0]?.pdt != null})`);

  const dir = path.join(config.storage.path, "live-logs", `vod-${uuid!.slice(0, 8)}-${fromSec}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify({ slug, uuid, fromSec, durSec, t0, t1, streamStart, mediaUrl }, null, 2));
  const tmp = path.join(config.storage.path, ".work", `vod-${uuid!.slice(0, 8)}`);
  await fs.mkdir(tmp, { recursive: true });

  // --- audio / motion ---
  const audioOut = await fs.open(path.join(dir, "audio.jsonl"), "w");
  let prevGray: Buffer | null = null;
  let done = 0;
  const queue = [...sel];
  const results = new Map<number, { line: string; last: Buffer | null }>();
  const fetchSeg = async (s: (typeof sel)[number]) => {
    for (let a = 0; a < 3; a++) {
      try {
        const r = await fetch(s.url, { headers: { "User-Agent": KICK_UA } });
        if (!r.ok) throw new Error(String(r.status));
        const file = path.join(tmp, `${s.seq}.ts`);
        await fs.writeFile(file, Buffer.from(await r.arrayBuffer()));
        return file;
      } catch {
        await new Promise((res) => setTimeout(res, 1000));
      }
    }
    return null;
  };
  // Download/decode 6 at a time, write in order.
  let nextWrite = 0;
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const s = queue.shift()!;
      const idx = sel.indexOf(s);
      const file = await fetchSeg(s);
      let line = "";
      if (file) {
        try {
          const { pcm, gray } = await decodeSegment(file);
          const frames = framesFromPcm(pcm, s.t);
          results.set(idx, { line: JSON.stringify({ s: s.t, f: frames.map((f) => [Math.round(f.db * 10) / 10, Math.round(f.zcr * 1000) / 1000]), gray: gray.toString("base64") }), last: null });
        } catch {
          results.set(idx, { line: "", last: null });
        }
        await fs.rm(file, { force: true });
      } else results.set(idx, { line, last: null });
      while (results.has(nextWrite)) {
        const r = results.get(nextWrite)!;
        results.delete(nextWrite);
        if (r.line) {
          const o = JSON.parse(r.line) as { s: number; f: unknown; gray: string };
          const m = motionFromGray(Buffer.from(o.gray, "base64"), o.s, prevGray);
          prevGray = m.last;
          await audioOut.write(JSON.stringify({ s: o.s, f: o.f, v: m.stats.map((x) => [x.t - o.s, Math.round(x.motion * 10) / 10, x.cut ? 1 : 0]) }) + "\n");
        } else prevGray = null;
        nextWrite++;
        done++;
        if (done % 100 === 0) console.log(`audio ${done}/${sel.length}`);
      }
    }
  });
  // --- chat replay (runs alongside) ---
  const chatTask = (async () => {
    const out = await fs.open(path.join(dir, "chat.jsonl"), "w");
    const seen = new Set<string>();
    let cursor = t0;
    let pages = 0;
    let n = 0;
    while (cursor < t1) {
      let msgs;
      try {
        msgs = await getChatReplay(info.channelId, new Date(cursor).toISOString());
      } catch (e) {
        console.log("chat page failed, retrying:", (e as Error).message.slice(0, 80));
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      pages++;
      let maxT = cursor;
      let fresh = 0;
      for (const m of msgs) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        fresh++;
        const t = Date.parse(m.created_at);
        if (!Number.isFinite(t) || t >= t1) continue;
        maxT = Math.max(maxT, t);
        if (m.type && m.type !== "message" && m.type !== "reply") continue;
        const { text, emotes } = parseEmotes(m.content);
        // created_at has 1s resolution; spread within the second.
        await out.write(JSON.stringify({ t: t + 500, u: m.sender.id, n: m.sender.username, c: text, e: emotes }) + "\n");
        n++;
      }
      // Re-request from the last second seen (ids de-dupe) so messages in a
      // partially returned second aren't skipped; step on when nothing's new.
      cursor = fresh ? Math.max(maxT, cursor) : cursor + (msgs.length ? 1000 : 3000);
      if (pages % 200 === 0) console.log(`chat pages ${pages}, msgs ${n}, at ${new Date(cursor).toISOString()}`);
      await new Promise((r) => setTimeout(r, 120));
    }
    await out.close();
    console.log(`chat done: ${n} msgs over ${pages} pages`);
  })();
  await Promise.all([...workers, chatTask]);
  await audioOut.close();
  await fs.rm(tmp, { recursive: true, force: true });
  console.log(`dataset written: ${dir}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
