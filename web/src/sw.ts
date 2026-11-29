/// <reference lib="webworker" />
import { cleanupOutdatedCaches, getCacheKeyForURL, matchPrecache, precache } from "workbox-precaching";
import { clientsClaim } from "workbox-core";

declare const self: ServiceWorkerGlobalScope;

const NAV_TIMEOUT_MS = 3000;
const SHELL_URL = "/index.html";

self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();
precache(self.__WB_MANIFEST);

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/cdn-cgi/")) return;
  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(request));
    return;
  }
  if (getCacheKeyForURL(url.href)) event.respondWith(handleAsset(request));
});

async function handleNavigation(request: Request): Promise<Response> {
  try {
    return await Promise.race([fetch(request), rejectAfter(NAV_TIMEOUT_MS)]);
  } catch {
    return (await matchPrecache(SHELL_URL)) ?? Response.error();
  }
}

async function handleAsset(request: Request): Promise<Response> {
  return (await matchPrecache(request.url)) ?? fetch(request);
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}
