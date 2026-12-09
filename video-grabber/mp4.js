// Minimal fragmented-MP4 (fMP4) muxer: reads ISO Base Media File Format boxes and merges
// a separate video stream and audio stream (each = 1 init segment + media segments) into one
// playable MP4 file without re-encoding.
const MP4 = {
  type(u8, p) {
    return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
  },
  dv(u8) {
    return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  },
  r32(u8, p) {
    return this.dv(u8).getUint32(p);
  },
  w32(u8, p, v) {
    this.dv(u8).setUint32(p, v);
  },

  // Read top-level boxes inside u8[start, end). Supports 32-bit sizes, 64-bit extended sizes
  // (size === 1), and "to end of buffer" boxes (size === 0).
  boxes(u8, start = 0, end = u8.length) {
    const dv = this.dv(u8);
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      let hdr = 8;
      if (size === 1) {
        if (p + 16 > end) break;
        size = Number(dv.getBigUint64(p + 8));
        hdr = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < hdr) break;
      const boxEnd = Math.min(p + size, end);
      out.push({ type: this.type(u8, p + 4), start: p, end: boxEnd, hdr });
      p = boxEnd;
    }
    return out;
  },

  // Find the first box matching a nested path, e.g. ["moov", "trak", "tkhd"].
  find(u8, path) {
    let range = { start: 0, end: u8.length, hdr: 0 };
    for (const t of path) {
      const b = this.boxes(u8, range.start + range.hdr, range.end).find((x) => x.type === t);
      if (!b) return null;
      range = b;
    }
    return range;
  },

  // Require a box to exist or throw a descriptive error instead of failing with a null TypeError.
  mustFind(u8, path, label) {
    const b = this.find(u8, path);
    if (!b) throw new Error(`Invalid MP4 init segment (${label}): missing ${path.join(".")}`);
    return b;
  },

  copy(u8, b) {
    return u8.slice(b.start, b.end);
  },

  box(type, parts) {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    this.w32(out, 0, size);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let p = 8;
    for (const part of parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  },

  // Find the track box matching a handler type ("vide" or "soun"). If an init segment happens to
  // contain multiple tracks (e.g. video + metadata), this picks the exact media track we want.
  findTrack(init, expectedHandler) {
    const moov = this.find(init, ["moov"]);
    if (!moov) return null;
    const traks = this.boxes(init, moov.start + moov.hdr, moov.end).filter((b) => b.type === "trak");
    if (!traks.length) return null;
    if (expectedHandler) {
      for (const trak of traks) {
        const mdia = this.boxes(init, trak.start + trak.hdr, trak.end).find((b) => b.type === "mdia");
        const hdlr = mdia && this.boxes(init, mdia.start + mdia.hdr, mdia.end).find((b) => b.type === "hdlr");
        if (hdlr && hdlr.start + 20 <= hdlr.end && this.type(init, hdlr.start + 16) === expectedHandler) {
          return trak;
        }
      }
    }
    return traks[0];
  },

  // Read original track_ID from a trak's tkhd box so we can match its corresponding trex box.
  getTrakId(trak) {
    const t = this.find(trak, ["trak", "tkhd"]);
    if (!t) return null;
    return this.r32(trak, t.start + (trak[t.start + 8] ? 28 : 20));
  },

  // Return "vide", "soun", ... for the first track of an init segment.
  handler(init) {
    const h = this.find(init, ["moov", "trak", "mdia", "hdlr"]);
    return h && h.start + 20 <= h.end ? this.type(init, h.start + 16) : "";
  },

  // Read media timescale (ticks per second) from mdhd; guard against 0 to prevent NaN sort keys.
  timescale(init, expectedHandler = null) {
    const trak = this.findTrack(init, expectedHandler);
    if (!trak) return 1;
    const mdia = this.boxes(init, trak.start + trak.hdr, trak.end).find((b) => b.type === "mdia");
    const m = mdia && this.boxes(init, mdia.start + mdia.hdr, mdia.end).find((b) => b.type === "mdhd");
    if (!m) return 1;
    return this.r32(init, m.start + (init[m.start + 8] ? 28 : 20)) || 1;
  },

  setTrakId(trak, id) {
    const t = this.mustFind(trak, ["trak", "tkhd"], "trak");
    this.w32(trak, t.start + (trak[t.start + 8] ? 28 : 20), id);
  },

  // Pick the trex box inside mvex that belongs to origTrackId (or fall back to the first trex).
  findTrex(init, origTrackId, label) {
    const mvex = this.mustFind(init, ["moov", "mvex"], label);
    const trexes = this.boxes(init, mvex.start + mvex.hdr, mvex.end).filter((b) => b.type === "trex");
    if (!trexes.length) throw new Error(`Invalid MP4 init segment (${label}): missing moov.mvex.trex`);
    if (origTrackId != null) {
      const match = trexes.find((b) => b.start + 16 <= b.end && this.r32(init, b.start + 12) === origTrackId);
      if (match) return match;
    }
    return trexes[0];
  },

  // Split media segments into { t (seconds), moof, mdat } fragments and rewrite tfhd track_ID.
  fragments(segs, trackId, timescale) {
    const safeScale = timescale || 1;
    const out = [];
    for (const seg of segs) {
      const top = this.boxes(seg);
      for (let i = 0; i < top.length; i++) {
        if (top[i].type !== "moof") continue;
        const mdat = top.slice(i + 1).find((b) => b.type === "mdat");
        if (!mdat) continue;
        const moof = this.copy(seg, top[i]);
        let t = 0;
        for (const traf of this.boxes(moof, 8).filter((b) => b.type === "traf")) {
          for (const b of this.boxes(moof, traf.start + traf.hdr, traf.end)) {
            if (b.type === "tfhd" && b.start + 16 <= b.end) this.w32(moof, b.start + 12, trackId);
            if (b.type === "tfdt" && b.start + 16 <= b.end) {
              t = moof[b.start + 8]
                ? Number(this.dv(moof).getBigUint64(b.start + 12))
                : this.r32(moof, b.start + 12);
            }
          }
        }
        out.push({ t: t / safeScale, moof, mdat: seg.subarray(mdat.start, mdat.end) });
      }
    }
    return out;
  },

  // vParts / aParts: [init, ...segments] as Uint8Arrays. Returns Uint8Array chunks ready for Blob.
  mux(vParts, aParts) {
    const [vInit, ...vSegs] = vParts;
    const [aInit, ...aSegs] = aParts;
    if (!vInit || !aInit) throw new Error("Missing video or audio init segment for MP4 muxing.");

    const ftypBox = this.mustFind(vInit, ["ftyp"], "video");
    const ftyp = this.copy(vInit, ftypBox);

    const mvhdBox = this.mustFind(vInit, ["moov", "mvhd"], "video");
    const mvhd = this.copy(vInit, mvhdBox);
    this.w32(mvhd, mvhd[8] ? 116 : 104, 3); // next_track_ID = 3 (tracks 1 and 2 are used)

    const vTrakBox = this.findTrack(vInit, "vide");
    const aTrakBox = this.findTrack(aInit, "soun");
    if (!vTrakBox) throw new Error("Invalid MP4 init segment (video): missing moov.trak");
    if (!aTrakBox) throw new Error("Invalid MP4 init segment (audio): missing moov.trak");

    const vTrak = this.copy(vInit, vTrakBox);
    const aTrak = this.copy(aInit, aTrakBox);
    const origVId = this.getTrakId(vTrak);
    const origAId = this.getTrakId(aTrak);
    this.setTrakId(vTrak, 1);
    this.setTrakId(aTrak, 2);

    const vTrex = this.copy(vInit, this.findTrex(vInit, origVId, "video"));
    const aTrex = this.copy(aInit, this.findTrex(aInit, origAId, "audio"));
    this.w32(vTrex, 12, 1);
    this.w32(aTrex, 12, 2);

    const moov = this.box("moov", [mvhd, vTrak, aTrak, this.box("mvex", [vTrex, aTrex])]);

    // Interleave fragments by decode time so media players do not have to seek across the file.
    const frags = [
      ...this.fragments(vSegs, 1, this.timescale(vInit, "vide")),
      ...this.fragments(aSegs, 2, this.timescale(aInit, "soun")),
    ].sort((a, b) => a.t - b.t);

    const parts = [ftyp, moov];
    frags.forEach((f, i) => {
      const mfhd = this.find(f.moof, ["moof", "mfhd"]);
      if (mfhd && mfhd.start + 16 <= mfhd.end) this.w32(f.moof, mfhd.start + 12, i + 1);
      parts.push(f.moof, f.mdat);
    });
    return parts;
  },
};
if (typeof module !== "undefined") module.exports = MP4;
