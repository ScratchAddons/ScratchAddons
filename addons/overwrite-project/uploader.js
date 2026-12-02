/* Based on https://github.com/InsanityStudio/s3uploader */
const MAX_JSON = 5 * 1024 * 1024;
const MAX_ASSET = 10 * 1024 * 1024;
const SCRATCH_EXTENSIONS = [
  "pen",
  "wedo2",
  "music",
  "microbit",
  "text2speech",
  "translate",
  "videoSensing",
  "ev3",
  "makeymakey",
  "boost",
  "gdxfor",
];

/* ---------- zip reading (stored + deflate) ---------- */
export function unzip(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let e = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      e = i;
      break;
    }
  }
  if (e < 0) throw new Error("That file isn't a valid .sb3 (not a zip)");
  const count = dv.getUint16(e + 10, true);
  const td = new TextDecoder();
  const files = {};
  let p = dv.getUint32(e + 16, true);
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("The .sb3 file is damaged");
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true);
    const xl = dv.getUint16(p + 30, true);
    const cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nl)).split("/").pop();
    p += 46 + nl + xl + cl;
    const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    if (name) files[name] = { method, data: u8.subarray(start, start + size) };
  }
  return files;
}

export async function inflate(f) {
  if (f.method === 0) return f.data;
  if (f.method !== 8) throw new Error("Unsupported compression in .sb3");
  const s = new Blob([f.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/* ---------- md5 ---------- */
export function md5(d) {
  const K = [];
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const n = d.length;
  const L = (((n + 8) >> 6) + 1) * 16;
  const w = new Uint32Array(L);
  for (let i = 0; i < n; i++) w[i >> 2] |= d[i] << ((i % 4) * 8);
  w[n >> 2] |= 0x80 << ((n % 4) * 8);
  w[L - 2] = (n * 8) >>> 0;
  w[L - 1] = Math.floor(n / 0x20000000);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  for (let o = 0; o < L; o += 16) {
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + w[o + g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const s = S[(i >> 4) * 4 + (i % 4)];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((x) => {
      let h = "";
      for (let i = 0; i < 4; i++) h += ((x >>> (i * 8)) & 255).toString(16).padStart(2, "0");
      return h;
    })
    .join("");
}

/* ---------- prepare project ---------- */
export async function prepareProject(project, getData) {
  if (!project || !Array.isArray(project.targets)) {
    throw new Error("This looks like a Scratch 2 project. Open and re-save it in Scratch 3 first");
  }
  const foreign = (project.extensions || []).filter((x) => !SCRATCH_EXTENSIONS.includes(x));
  if (foreign.length) {
    throw new Error(`Uses extensions Scratch doesn't have (${foreign.join(", ")}). Remove them first`);
  }
  const refs = [];
  for (const t of project.targets) {
    for (const a of [...(t.costumes || []), ...(t.sounds || [])]) refs.push([t, a]);
  }
  /* Read and hash every asset at once; the same file is only processed once. */
  const cache = new Map();
  const load = (fname) => {
    if (!cache.has(fname)) {
      cache.set(
        fname,
        (async () => {
          const data = await getData(fname);
          return data && { data, id: md5(data) };
        })()
      );
    }
    return cache.get(fname);
  };
  const assets = new Map();
  await Promise.all(
    refs.map(async ([t, a]) => {
      const fname = a.md5ext || `${a.assetId}.${a.dataFormat}`;
      const got = await load(fname);
      if (!got) throw new Error(`Missing asset file "${fname}" for "${a.name}" in ${t.name}`);
      if (got.data.length > MAX_ASSET) {
        throw new Error(
          `Asset "${a.name}" is ${(got.data.length / 1e6).toFixed(1)} MB. Scratch rejects assets over about 10 MB`
        );
      }
      const ext = (a.dataFormat || fname.split(".").pop()).toLowerCase();
      a.assetId = got.id;
      a.dataFormat = ext;
      a.md5ext = `${got.id}.${ext}`;
      assets.set(a.md5ext, got.data);
    })
  );
  const json = new TextEncoder().encode(JSON.stringify(project));
  if (json.length > MAX_JSON) {
    throw new Error(`project.json is ${(json.length / 1e6).toFixed(1)} MB. Scratch rejects anything over 5 MB`);
  }
  return { json, assets };
}

export async function prepare(buf) {
  const files = unzip(buf);
  if (!files["project.json"]) throw new Error("No project.json inside the .sb3");
  let project;
  try {
    project = JSON.parse(new TextDecoder().decode(await inflate(files["project.json"])));
  } catch (e) {
    throw new Error("project.json is not valid JSON");
  }
  return prepareProject(project, async (fname) => (files[fname] ? inflate(files[fname]) : null));
}

function prepareSource(src) {
  if (src && src.project) return prepareProject(src.project, async (f) => src.assets.get(f) || null);
  return src.arrayBuffer().then(prepare);
}

/* ---------- Scratch requests ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tokenMode = null; /* learned once: does Scratch want X-Token on writes? */

async function send(url, opts, token) {
  const attempt = async (withToken) => {
    try {
      return await fetch(url, {
        credentials: "include",
        ...opts,
        headers: { ...(opts.headers || {}), ...(withToken ? { "X-Token": token } : {}) },
      });
    } catch (e) {
      return null;
    }
  };
  for (let tries = 0; ; tries++) {
    let r = await attempt(tokenMode === true);
    if (tokenMode === null) {
      if (r && r.ok) tokenMode = false;
      else if (!r || r.status === 401 || r.status === 403) {
        const r2 = await attempt(true);
        if (r2 && r2.ok) tokenMode = true;
        if (r2) r = r2;
      }
    }
    if (r && r.status !== 429 && r.status < 500) return r;
    if (tries >= 3) {
      if (!r) throw new Error("Scratch blocked the request (" + url.split("/")[2] + ")");
      return r;
    }
    await sleep(400 * 2 ** tries);
  }
}

export async function projectInfo(pid, user) {
  const r = await fetch("https://api.scratch.mit.edu/projects/" + pid, { headers: { "X-Token": user.token } });
  if (r.status === 404) throw new Error(`Project ${pid} not found (or not visible to ${user.username})`);
  if (!r.ok) throw new Error(`Couldn't look up project ${pid} (HTTP ${r.status})`);
  return r.json();
}

export async function savedAssets(pid, projectToken) {
  const names = new Set();
  try {
    const r = await fetch(
      "https://projects.scratch.mit.edu/" + pid + (projectToken ? "?token=" + encodeURIComponent(projectToken) : "")
    );
    if (!r.ok) return names;
    const pj = await r.json();
    for (const t of pj.targets || []) {
      for (const a of [...(t.costumes || []), ...(t.sounds || [])]) {
        names.add(a.md5ext || `${a.assetId}.${a.dataFormat}`);
      }
    }
  } catch (e) {
    /* fall back to uploading everything */
  }
  return names;
}

/* Look up a project and its saved assets together; reused if already started. */
export function lookup(pid, user) {
  const info = projectInfo(pid, user);
  const saved = info.then(
    (i) => savedAssets(pid, i.project_token),
    () => new Set()
  );
  return { pid, info, saved };
}

export async function upload({ file, projectId, user, log, progress, known }) {
  if (!file) throw new Error("Choose an .sb3 file first");
  const m = String(projectId).match(/projects\/(\d+)/);
  const pid = (m ? m[1] : String(projectId)).trim();
  if (!/^\d+$/.test(pid)) throw new Error("Project ID must be a number (or a project link)");

  /* Read the file and talk to Scratch at the same time. */
  log("Preparing…");
  const look = known && known.pid === pid ? known : lookup(pid, user);
  const prepared = prepareSource(file);
  prepared.catch(() => {});
  const info = await look.info;
  if ((info.author?.username || "").toLowerCase() !== user.username.toLowerCase()) {
    throw new Error(`Project ${pid} belongs to ${info.author?.username}, not ${user.username}`);
  }
  const [{ json, assets }, saved] = await Promise.all([prepared, look.saved]);
  progress(0.1);

  /* Assets are named by content hash, so any already in the saved project are on the server. */
  const todo = [...assets].filter(([name]) => !saved.has(name));
  let done = 0;
  const label = () => `Uploading ${todo.length} changed asset${todo.length === 1 ? "" : "s"}… ${done}/${todo.length}`;
  if (todo.length) log(label());
  const queue = todo.slice();
  await Promise.all(
    Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const [name, data] = queue.shift();
        const a = await send("https://assets.scratch.mit.edu/" + name, { method: "POST", body: data }, user.token);
        if (!a.ok) throw new Error(`Asset upload failed (HTTP ${a.status})`);
        done++;
        log(label());
        progress(0.1 + (0.8 * done) / todo.length);
      }
    })
  );

  log("Saving project…");
  const s = await send(
    "https://projects.scratch.mit.edu/" + pid,
    { method: "PUT", body: json, headers: { "Content-Type": "application/json" } },
    user.token
  );
  const res = await s.json().catch(() => ({}));
  if (!s.ok || res.status !== "ok") throw new Error(`Saving failed (HTTP ${s.status})`);
  progress(1);
  return pid;
}

export const errText = (e) => String(e?.message || e).replace(/\.?$/, ".");
