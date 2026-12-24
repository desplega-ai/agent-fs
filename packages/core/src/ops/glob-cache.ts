import type { S3Object } from "../storage/adapter.js";
import { waitForSearch } from "../search/cancellation.js";

const TTL_MS = 3_000;
const MAX_ENTRIES = 100;

interface DriveListing {
  objects: S3Object[];
  prefixes: string[];
}

interface CachedListing {
  orgId: string;
  driveId: string;
  listing: DriveListing;
  expiresAt: number;
}

interface PendingListing {
  orgId: string;
  driveId: string;
  invalidated: boolean;
  promise: Promise<DriveListing>;
  controller: AbortController;
  /** Callers that still wait for it. */
  readers: number;
}

const cache = new Map<string, CachedListing>();
const pending = new Map<string, PendingListing>();

function listingKey(orgId: string, driveId: string, prefix: string): string {
  return JSON.stringify([orgId, driveId, prefix]);
}

/** Callers share one listing. It stops when the last of them gives up through its `signal`. */
export function getCachedDriveListing(
  orgId: string,
  driveId: string,
  prefix: string,
  load: (abortSignal: AbortSignal) => Promise<DriveListing>,
  signal?: AbortSignal,
): Promise<DriveListing> {
  const key = listingKey(orgId, driveId, prefix);
  const cached = cache.get(key);

  if (cached && cached.expiresAt > Date.now()) {
    // Refresh insertion order so eviction keeps the least recently used entry.
    cache.delete(key);
    cache.set(key, cached);
    return Promise.resolve(cached.listing);
  }
  if (cached) cache.delete(key);

  const request = pending.get(key) ?? startListing(orgId, driveId, key, load);
  request.readers++;
  return waitForSearch(request.promise, signal, () => {
    if (--request.readers > 0) return;
    // It can still finish. No write reaches it from here on, so it must not enter the cache.
    request.invalidated = true;
    if (pending.get(key) === request) pending.delete(key);
    request.controller.abort();
  });
}

function startListing(
  orgId: string,
  driveId: string,
  key: string,
  load: (abortSignal: AbortSignal) => Promise<DriveListing>,
): PendingListing {
  const controller = new AbortController();
  let request: PendingListing;
  const promise = Promise.resolve()
    .then(() => load(controller.signal))
    .then((listing) => {
      if (!request.invalidated) {
        cache.delete(key);
        cache.set(key, {
          orgId,
          driveId,
          listing,
          expiresAt: Date.now() + TTL_MS,
        });
        while (cache.size > MAX_ENTRIES) {
          cache.delete(cache.keys().next().value!);
        }
      }
      return listing;
    })
    .finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });

  request = { orgId, driveId, invalidated: false, promise, controller, readers: 0 };
  pending.set(key, request);
  return request;
}

/** Invalidate cached and in-flight listings after a versioned drive write. */
export function invalidateDriveGlobListings(orgId: string, driveId: string): void {
  for (const [key, entry] of cache) {
    if (entry.orgId === orgId && entry.driveId === driveId) {
      cache.delete(key);
    }
  }

  for (const [key, request] of pending) {
    if (request.orgId === orgId && request.driveId === driveId) {
      request.invalidated = true;
      pending.delete(key);
    }
  }
}
