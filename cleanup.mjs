// Pure helpers for disk_usage and the cleanup: what takes the space, what may go
// (never an image a container uses, never a volume), and one-time codes that tie
// a cleanup to the exact list that was shown before.
import { randomBytes } from 'node:crypto';

const HOUR = 3_600_000;
/** How long a shown plan can be carried out. */
export const PLAN_TTL_MS = 15 * 60_000;
export const MAX_IMAGES = 100;

/** Docker leaves out the tags (or says <none>) when an image has no name. */
const tagsOf = (i) => (i.RepoTags ?? []).filter((t) => t && !t.includes('<none>'));
/** Pulled by digest (name@sha256:…): it has no tag, but somebody asked for exactly this one. */
const byDigest = (i) => (i.RepoDigests ?? []).some((d) => d && !d.startsWith('<none>') && !d.startsWith('moby-dangling'));
const sum = (list, f) => list.reduce((n, x) => n + Math.max(0, f(x) ?? 0), 0);
/** What only this image holds: layers it shares with others stay on the disk. */
const own = (i) => Math.max(0, (i.Size ?? 0) - Math.max(0, i.SharedSize ?? 0));
const iso = (seconds) => (seconds ? new Date(seconds * 1000).toISOString() : null);

/** Image ids and names any container uses, stopped and hidden ones too. */
export function usedImages(containers) {
  const used = new Set();
  for (const c of containers) {
    if (c.ImageID) used.add(c.ImageID);
    if (c.Image) used.add(c.Image);
  }
  return used;
}
const inUse = (i, used) => used.has(i.Id) || (i.Containers ?? 0) > 0 || tagsOf(i).some((t) => used.has(t) || (t.endsWith(':latest') && used.has(t.slice(0, -7))));

/** Build cache not used for `days` days. Shared entries are layers of an image: they go from the cache, not from the disk. */
function staleCache(cache, days, now) {
  const before = now - days * 24 * HOUR;
  const list = cache.filter((c) => !c.InUse && Date.parse(c.LastUsedAt || c.CreatedAt || 0) <= before);
  return { entries: list.length, bytes: sum(list.filter((c) => !c.Shared), (c) => c.Size) };
}

/** disk_usage: totals always; image names only when the agent is not limited to some containers. */
export function summarizeDisk({ df, containers, stopped, volumes, disk, names, now = Date.now() }) {
  const images = df.Images ?? [];
  const cache = df.BuildCache ?? [];
  const used = usedImages(containers);
  const unused = images.filter((i) => !inUse(i, used));
  const unnamed = unused.filter((i) => !tagsOf(i).length && !byDigest(i));
  const named = unused.filter((i) => tagsOf(i).length).sort((a, b) => own(b) - own(a));
  return {
    disk,
    images: {
      count: images.length,
      totalBytes: df.LayersSize ?? null,
      unusedCount: unused.length,
      unnamed: { count: unnamed.length, atLeastBytes: sum(unnamed, own) },
      ...(names ? { unusedNamed: named.slice(0, MAX_IMAGES).map((i) => ({ names: tagsOf(i), created: iso(i.Created), sizeBytes: i.Size, ownBytes: own(i) })), unusedNamedNotShown: Math.max(0, named.length - MAX_IMAGES) } : {}),
      note: 'Unused = no container uses it now, not even a stopped one. It may still be needed: for a rollback, a scheduled job, or a service that creates its container on demand. ownBytes: without layers shared with other images.',
    },
    buildCache: { entries: cache.length, totalBytes: sum(cache, (c) => c.Size), notUsedFor7Days: staleCache(cache, 7, now), notUsedFor1Day: staleCache(cache, 1, now) },
    stoppedContainers: stopped,
    volumes,
  };
}

/** What a cleanup would remove; names that cannot go are listed as refused, with the reason. */
export function makePlan({ cacheDays, unnamedImages, images: wanted }, { df, containers, now = Date.now() }) {
  const used = usedImages(containers);
  const all = df.Images ?? [];
  const steps = [];
  const refused = [];
  if (cacheDays !== undefined) steps.push({ kind: 'build_cache', days: cacheDays, ...staleCache(df.BuildCache ?? [], cacheDays, now) });
  if (unnamedImages) for (const i of all) if (!tagsOf(i).length && !byDigest(i) && !inUse(i, used)) steps.push({ kind: 'image', ref: i.Id, id: i.Id, name: null, created: iso(i.Created), bytes: own(i) });
  const names = [...new Set((wanted ?? []).map((n) => n.trim()))];
  for (const name of names) {
    // Exact names only, as disk_usage shows them: no wildcards, no guessed tag.
    const image = all.find((i) => tagsOf(i).includes(name));
    if (!image) refused.push(`${name}: no image with exactly this name and tag`);
    else if (inUse(image, used)) refused.push(`${name}: a container uses it`);
    else {
      // The space is free only when the image's last name goes; with another name left Docker just takes this one away.
      const last = tagsOf(image).every((t) => names.includes(t)) && tagsOf(image).filter((t) => names.includes(t)).at(-1) === name;
      steps.push({ kind: 'image', ref: name, id: image.Id, name, created: iso(image.Created), bytes: last ? own(image) : 0 });
    }
  }
  return { steps, refused };
}

/** Is this step still what was shown: the same image under the name, still unused? Null when fine. */
export function changed(step, images, containers) {
  const now = images.find((i) => (step.name ? tagsOf(i).includes(step.name) : i.Id === step.id));
  if (!now) return 'already gone';
  if (now.Id !== step.id) return 'the name now belongs to another image';
  if (!step.name && tagsOf(now).length) return 'it has a name now';
  if (inUse(now, usedImages(containers))) return 'a container uses it now';
  return null;
}

/** Plans that were shown and may be carried out once, for a short time. */
export function planStore(ttl = PLAN_TTL_MS) {
  const plans = new Map();
  return {
    add(plan, now = Date.now()) {
      for (const [code, p] of plans) if (p.until <= now) plans.delete(code);
      while (plans.size >= 20) plans.delete(plans.keys().next().value);
      const code = randomBytes(4).toString('hex');
      plans.set(code, { plan, until: now + ttl });
      return code;
    },
    take(code, now = Date.now()) {
      const hit = plans.get(code);
      plans.delete(code);
      return hit && hit.until > now ? hit.plan : null;
    },
  };
}
